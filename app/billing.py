"""Server-side Anlas and V5 Opus allowance estimator matching web/js/nai.js pricing rules."""
import base64
import binascii
import math
import struct

AREA_COEFF = 2.951823174884865e-6
STEP_AREA_COEFF = 5.753298233447344e-7
MAX_PER_SAMPLE_COST = 140
FREE_PIXELS = 1024 * 1024
UPSCALE_OPUS_FREE_PIXELS = 640 * 640
UPSCALE_TIERS = ((1048576, 1), (1747627, 2), (2446678, 3), (3145728, 4))

BILLABLE_PATHS = {
    "/ai/generate-image",
    "/ai/generate-image-stream",
    "/ai/encode-vibe",
    "/ai/upscale",
    "/ai/augment-image",
}


def _to_int(value, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _to_float(value, default: float = 0.0) -> float:
    if isinstance(value, bool):
        return default
    try:
        v = float(value)
        return v if math.isfinite(v) else default
    except (TypeError, ValueError):
        return default


def parse_image_dims_b64(b64_str: str) -> tuple[int, int]:
    """Inspect PNG or WebP header from a base64 image string to recover (width, height)."""
    if not isinstance(b64_str, str) or not b64_str:
        return 0, 0
    s = b64_str.strip()
    if s.startswith("data:") and "," in s:
        s = s.split(",", 1)[1]
    prefix = s[:256]
    prefix = prefix[: len(prefix) - (len(prefix) % 4)]
    if not prefix:
        return 0, 0
    try:
        raw = base64.b64decode(prefix)
    except (binascii.Error, ValueError):
        return 0, 0

    if len(raw) >= 24 and raw[:8] == b"\x89PNG\r\n\x1a\n" and raw[12:16] == b"IHDR":
        w, h = struct.unpack(">II", raw[16:24])
        return (w, h) if w > 0 and h > 0 else (0, 0)

    if len(raw) >= 30 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        chunk = raw[12:16]
        if chunk == b"VP8X" and len(raw) >= 30:
            w = 1 + int.from_bytes(raw[24:27], "little")
            h = 1 + int.from_bytes(raw[27:30], "little")
            return (w, h) if w > 0 and h > 0 else (0, 0)
        if chunk == b"VP8 " and len(raw) >= 30 and raw[23:26] == b"\x9d\x01\x2a":
            w, h = struct.unpack("<HH", raw[26:30])
            return (w & 0x3FFF, h & 0x3FFF)
        if chunk == b"VP8L" and len(raw) >= 25 and raw[20] == 0x2F:
            bits = int.from_bytes(raw[21:25], "little")
            w = (bits & 0x3FFF) + 1
            h = ((bits >> 14) & 0x3FFF) + 1
            return w, h

    return 0, 0


def sub_flags(subscription: dict | None) -> tuple[bool, bool]:
    """Return (opus_active, v5_allowance_exhausted) from cached NAI subscription payload."""
    if not isinstance(subscription, dict):
        return False, False
    opus_active = (_to_int(subscription.get("tier"), 0) >= 3) and bool(subscription.get("active"))
    usage = subscription.get("usage")
    v5_allowance_out = bool(isinstance(usage, dict) and usage.get("isNegative"))
    return opus_active, v5_allowance_out


def _step_cost(area: int, steps: int) -> int:
    return math.ceil(AREA_COEFF * area + STEP_AREA_COEFF * area * steps)


def estimate_request_cost(path: str, data: dict | None, subscription: dict | None = None) -> dict:
    """Estimate generated image count, Anlas consumption, and V5 allowance usage for a request."""
    if not isinstance(data, dict):
        data = {}
    opus_active, v5_allowance_out = sub_flags(subscription)

    if path in ("/ai/generate-image", "/ai/generate-image-stream"):
        params = data.get("parameters")
        if not isinstance(params, dict):
            params = {}
        model = str(data.get("model") or "")
        is_v5 = model.startswith("nai-diffusion-5") or _to_int(params.get("params_version"), 0) == 4
        width = max(64, _to_int(params.get("width", data.get("width")), 832))
        height = max(64, _to_int(params.get("height", data.get("height")), 1216))
        steps = max(1, _to_int(params.get("steps", data.get("steps")), 23))
        n = max(1, min(16, _to_int(params.get("n_samples", data.get("n_samples")), 1)))
        action = str(
            data.get("action")
            or ("infill" if params.get("mask") else "img2img" if params.get("image") else "generate")
        )
        strength = max(0.01, _to_float(params.get("strength", data.get("strength")), 1.0)) if action != "generate" else 1.0
        area = width * height
        multiplier = 1.5 if is_v5 else 1.0
        per = max(math.ceil(_step_cost(area, steps) * multiplier * strength), 2)

        raw_refs = params.get("director_reference_images")
        refs = len(raw_refs) if isinstance(raw_refs, list) else max(0, _to_int(data.get("char_refs"), 0))
        raw_vibes = params.get("reference_image_multiple")
        vibe_count = len(raw_vibes) if isinstance(raw_vibes, list) else max(0, _to_int(data.get("vibes"), 0))
        vibes = vibe_count if (not is_v5 and action != "infill" and refs == 0) else 0

        extra = refs * 5 * n + max(0, vibes - 4) * 2
        discount = opus_active and area <= FREE_PIXELS and steps <= 28 and not (is_v5 and v5_allowance_out)
        paid = max(n - 1, 0) if discount else n
        base = 0 if per > MAX_PER_SAMPLE_COST else per * paid
        return {
            "images": n,
            "anlas": base + extra,
            "v5_quota": 1 if (is_v5 and discount and n >= 1) else 0,
            "v5_images": n if is_v5 else 0,
            "is_v5": is_v5,
        }

    if path == "/ai/encode-vibe":
        return {"images": 0, "anlas": 2, "v5_quota": 0, "v5_images": 0, "is_v5": False}

    if path == "/ai/upscale":
        w = max(0, _to_int(data.get("width"), 0))
        h = max(0, _to_int(data.get("height"), 0))
        if w <= 0 or h <= 0:
            w, h = parse_image_dims_b64(data.get("image") or "")
        area = w * h
        if area <= 0:
            anlas = 1
        elif opus_active and area <= UPSCALE_OPUS_FREE_PIXELS:
            anlas = 0
        else:
            anlas = 4
            for limit, price in UPSCALE_TIERS:
                if area <= limit:
                    anlas = price
                    break
        return {"images": 0, "anlas": anlas, "v5_quota": 0, "v5_images": 0, "is_v5": False}

    if path == "/ai/augment-image":
        tool = str(data.get("req_type") or "")
        w = max(0, _to_int(data.get("width"), 0))
        h = max(0, _to_int(data.get("height"), 0))
        area = max(65536, w * h)
        per = max(_step_cost(area, 28), 2)
        if tool == "bg-removal":
            anlas = per * 3 + 5
        elif opus_active and area <= FREE_PIXELS:
            anlas = 0
        else:
            anlas = per
        return {"images": 0, "anlas": anlas, "v5_quota": 0, "v5_images": 0, "is_v5": False}

    return {"images": 0, "anlas": 0, "v5_quota": 0, "v5_images": 0, "is_v5": False}


def estimate_from_log_event(ev: dict, subscription: dict | None = None) -> dict:
    """Reconstruct billing cost from a logged event dictionary (supports legacy log entries)."""
    path = ev.get("path") or ""
    if path not in BILLABLE_PATHS:
        return {"images": 0, "anlas": 0, "v5_quota": 0, "v5_images": 0, "is_v5": False}
    payload = {
        "model": ev.get("model"),
        "action": ev.get("action"),
        "req_type": ev.get("req_type"),
        "width": ev.get("width"),
        "height": ev.get("height"),
        "steps": ev.get("steps"),
        "n_samples": ev.get("n_samples"),
        "strength": ev.get("strength"),
        "char_refs": ev.get("char_refs"),
        "vibes": ev.get("vibes"),
    }
    return estimate_request_cost(path, payload, subscription)
