"""Persistent per-user quota ledger and real-time enforcement for images, Anlas, and V5 allowance."""
import copy
import json
import os
import re
import tempfile
import threading
from datetime import datetime
from pathlib import Path

from . import billing

_LOG_LINE = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\s+(\{.*\})$")

PERIOD_LABELS = {"daily": "今日", "monthly": "本月", "total": "累计"}
METRIC_SPECS = (
    ("images", "生图张数", "张"),
    ("anlas", "Anlas 点数", "点"),
    ("v5_quota", "V5 额度", "张"),
)


def _empty_counters() -> dict:
    return {"images": 0, "anlas": 0, "v5_quota": 0, "v5_images": 0}


def _empty_user_record(name: str, today: str, month: str) -> dict:
    return {
        "name": name,
        "daily": {"date": today, **_empty_counters()},
        "monthly": {"month": month, **_empty_counters()},
        "total": {**_empty_counters(), "reset_at": None},
    }


def _rollover_record(rec: dict, today: str, month: str) -> dict:
    daily = rec.get("daily")
    if not isinstance(daily, dict) or daily.get("date") != today:
        rec["daily"] = {"date": today, **_empty_counters()}
    monthly = rec.get("monthly")
    if not isinstance(monthly, dict) or monthly.get("month") != month:
        rec["monthly"] = {"month": month, **_empty_counters()}
    total = rec.get("total")
    if not isinstance(total, dict):
        rec["total"] = {**_empty_counters(), "reset_at": None}
    for bucket in (rec["daily"], rec["monthly"], rec["total"]):
        for k in ("images", "anlas", "v5_quota", "v5_images"):
            if not isinstance(bucket.get(k), int) or bucket[k] < 0:
                bucket[k] = 0
    return rec


def _add_cost(bucket: dict, cost: dict) -> None:
    bucket["images"] += int(cost.get("images") or 0)
    bucket["anlas"] += int(cost.get("anlas") or 0)
    bucket["v5_quota"] += int(cost.get("v5_quota") or 0)
    bucket["v5_images"] += int(cost.get("v5_images") or 0)


class UsageTracker:
    """Tracks per-user daily, monthly, and total usage with atomic JSON persistence."""

    def __init__(self, path: str | Path):
        self.path = Path(path)
        self._lock = threading.RLock()
        self._data: dict | None = None
        self._inflight: dict[str, dict[str, int]] = {}

    def _load(self) -> dict:
        if self._data is None:
            if self.path.is_file():
                try:
                    data = json.loads(self.path.read_text(encoding="utf-8"))
                    if isinstance(data, dict) and isinstance(data.get("users"), dict):
                        self._data = data
                        return self._data
                except (OSError, ValueError):
                    pass
            self._data = {"version": 1, "seeded": False, "users": {}}
        return self._data

    def _commit(self, data: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd, name = tempfile.mkstemp(dir=self.path.parent, prefix=".usage-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                try:
                    os.chmod(name, 0o600)
                except OSError:
                    pass
                json.dump(data, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, self.path)
            self._data = data
        finally:
            if os.path.exists(name):
                os.unlink(name)

    def load_or_seed(self, log_dir: str | Path | None = None, control=None, now_dt: datetime | None = None) -> None:
        """Load existing usage.json or seed once from existing proxy.log* files."""
        with self._lock:
            self._inflight.clear()
            if self.path.is_file():
                self._data = None
                self._load()
                try:
                    self.path.chmod(0o600)
                except OSError:
                    pass
                return

            now_dt = now_dt or datetime.now()
            today = now_dt.strftime("%Y-%m-%d")
            month = now_dt.strftime("%Y-%m")
            data = {"version": 1, "seeded": True, "users": {}}

            name_to_id: dict[str, str] = {}
            valid_ids: set[str] = set()
            sub = None
            if control is not None:
                try:
                    summary = control.summary()
                    sub = summary.get("subscription")
                    for k in summary.get("keys", []):
                        name_to_id[k["name"]] = k["id"]
                        valid_ids.add(k["id"])
                except Exception:
                    pass

            if log_dir:
                root = Path(log_dir)
                if root.is_dir():
                    files = sorted(
                        [
                            p
                            for p in root.iterdir()
                            if p.is_file() and (p.name == "proxy.log" or p.name.startswith("proxy.log."))
                        ],
                        key=lambda p: p.stat().st_mtime,
                    )
                    for path in files:
                        try:
                            with path.open("r", encoding="utf-8", errors="replace") as fh:
                                for raw in fh:
                                    m = _LOG_LINE.match(raw.strip())
                                    if not m:
                                        continue
                                    ts, payload = m.group(1), m.group(2)
                                    try:
                                        ev = json.loads(payload)
                                    except ValueError:
                                        continue
                                    if ev.get("evt") != "request" or ev.get("method") != "POST":
                                        continue
                                    if ev.get("status") != 200 or ev.get("aborted") or ev.get("error"):
                                        continue
                                    p = ev.get("path") or ""
                                    if p not in billing.BILLABLE_PATHS:
                                        continue
                                    uid = ev.get("uid") if ev.get("uid") in valid_ids else name_to_id.get(ev.get("user") or "")
                                    if not uid:
                                        continue
                                    uname = ev.get("user") or uid
                                    rec = data["users"].setdefault(uid, _empty_user_record(uname, today, month))
                                    rec["name"] = uname
                                    if ev.get("anlas") is not None:
                                        cost = {
                                            "images": int(ev.get("n_samples") or 1) if p in ("/ai/generate-image", "/ai/generate-image-stream") else 0,
                                            "anlas": int(ev.get("anlas") or 0),
                                            "v5_quota": int(ev.get("v5_quota") or 0),
                                            "v5_images": int(ev.get("v5_images") or 0),
                                        }
                                    else:
                                        cost = billing.estimate_from_log_event(ev, sub)
                                    _add_cost(rec["total"], cost)
                                    if ts[:7] == month:
                                        _add_cost(rec["monthly"], cost)
                                    if ts[:10] == today:
                                        _add_cost(rec["daily"], cost)
                        except OSError:
                            continue

            self._commit(data)

    def _view_user(self, rec: dict | None, uid: str, today: str, month: str) -> dict:
        base = copy.deepcopy(rec) if isinstance(rec, dict) else _empty_user_record(uid, today, month)
        _rollover_record(base, today, month)
        return {
            "daily": {k: base["daily"][k] for k in ("date", "images", "anlas", "v5_quota", "v5_images")},
            "monthly": {k: base["monthly"][k] for k in ("month", "images", "anlas", "v5_quota", "v5_images")},
            "total": {k: base["total"][k] for k in ("images", "anlas", "v5_quota", "v5_images", "reset_at")},
        }

    def snapshot(self, uid: str, now_dt: datetime | None = None) -> dict:
        now_dt = now_dt or datetime.now()
        today = now_dt.strftime("%Y-%m-%d")
        month = now_dt.strftime("%Y-%m")
        with self._lock:
            rec = self._load()["users"].get(uid)
            return self._view_user(rec, uid, today, month)

    def all_snapshots(self, now_dt: datetime | None = None) -> dict[str, dict]:
        now_dt = now_dt or datetime.now()
        today = now_dt.strftime("%Y-%m-%d")
        month = now_dt.strftime("%Y-%m")
        with self._lock:
            users = self._load()["users"]
            return {uid: self._view_user(rec, uid, today, month) for uid, rec in users.items()}

    def reserve(
        self,
        uid: str,
        name: str,
        limits: dict | None,
        cost: dict,
        *,
        is_owner: bool = False,
        now_dt: datetime | None = None,
    ):
        """Check limits atomically and reserve in-flight cost until request finishes."""
        now_dt = now_dt or datetime.now()
        today = now_dt.strftime("%Y-%m-%d")
        month = now_dt.strftime("%Y-%m")
        need = {
            "images": max(0, int(cost.get("images") or 0)),
            "anlas": max(0, int(cost.get("anlas") or 0)),
            "v5_quota": max(0, int(cost.get("v5_quota") or 0)),
            "v5_images": max(0, int(cost.get("v5_images") or 0)),
        }

        with self._lock:
            data = self._load()
            rec = data["users"].get(uid)
            view = self._view_user(rec, uid, today, month)
            inflight = self._inflight.get(uid) or {"images": 0, "anlas": 0, "v5_quota": 0}

            if not is_owner and isinstance(limits, dict):
                for period in ("daily", "monthly", "total"):
                    plim = limits.get(period)
                    if not isinstance(plim, dict):
                        continue
                    for metric, metric_label, unit in METRIC_SPECS:
                        limit_val = int(plim.get(metric) or 0)
                        if limit_val <= 0 or need[metric] <= 0:
                            continue
                        used_val = view[period][metric]
                        in_val = inflight.get(metric, 0)
                        if used_val + in_val + need[metric] > limit_val:
                            return (
                                False,
                                {
                                    "period": period,
                                    "period_label": PERIOD_LABELS[period],
                                    "metric": metric,
                                    "metric_label": metric_label,
                                    "unit": unit,
                                    "used": used_val + in_val,
                                    "need": need[metric],
                                    "limit": limit_val,
                                },
                                lambda _ok: None,
                            )

            cur_in = self._inflight.setdefault(uid, {"images": 0, "anlas": 0, "v5_quota": 0})
            for k in ("images", "anlas", "v5_quota"):
                cur_in[k] += need[k]

        finished = False

        def finish(succeeded: bool) -> None:
            nonlocal finished
            with self._lock:
                if finished:
                    return
                finished = True
                cur_in = self._inflight.get(uid)
                if cur_in is not None:
                    for k in ("images", "anlas", "v5_quota"):
                        cur_in[k] = max(0, cur_in[k] - need[k])
                if not succeeded:
                    return
                commit_dt = datetime.now() if now_dt is None else now_dt
                c_today = commit_dt.strftime("%Y-%m-%d")
                c_month = commit_dt.strftime("%Y-%m")
                data = copy.deepcopy(self._load())
                rec = data["users"].setdefault(uid, _empty_user_record(name, c_today, c_month))
                rec["name"] = name
                _rollover_record(rec, c_today, c_month)
                _add_cost(rec["daily"], need)
                _add_cost(rec["monthly"], need)
                _add_cost(rec["total"], need)
                self._commit(data)

        return True, None, finish

    def reset_user(self, uid: str, periods=("daily", "monthly", "total"), now_dt: datetime | None = None) -> dict:
        now_dt = now_dt or datetime.now()
        today = now_dt.strftime("%Y-%m-%d")
        month = now_dt.strftime("%Y-%m")
        valid_periods = {p for p in (periods or ("daily", "monthly", "total")) if p in ("daily", "monthly", "total")}
        if not valid_periods:
            valid_periods = {"daily", "monthly", "total"}
        with self._lock:
            data = copy.deepcopy(self._load())
            rec = data["users"].setdefault(uid, _empty_user_record(uid, today, month))
            _rollover_record(rec, today, month)
            if "daily" in valid_periods:
                rec["daily"] = {"date": today, **_empty_counters()}
            if "monthly" in valid_periods:
                rec["monthly"] = {"month": month, **_empty_counters()}
            if "total" in valid_periods:
                rec["total"] = {**_empty_counters(), "reset_at": now_dt.strftime("%Y-%m-%d %H:%M:%S")}
            self._commit(data)
            return self._view_user(rec, uid, today, month)
