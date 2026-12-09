import json
import logging
import os
import sys
from logging.handlers import TimedRotatingFileHandler

from . import config

_logger = logging.getLogger("nai-proxy")


def _chmod_private(path: str) -> None:
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


class _PrivateTimedRotatingFileHandler(TimedRotatingFileHandler):
    """Ensure active and rotated log files are restricted to owner read/write (0600)."""

    def _open(self):
        stream = super()._open()
        _chmod_private(self.baseFilename)
        return stream

    def doRollover(self):
        super().doRollover()
        _chmod_private(self.baseFilename)
        log_dir = os.path.dirname(self.baseFilename)
        prefix = os.path.basename(self.baseFilename) + "."
        try:
            for name in os.listdir(log_dir):
                if name.startswith(prefix):
                    _chmod_private(os.path.join(log_dir, name))
        except OSError:
            pass


def close() -> None:
    for h in list(_logger.handlers):
        _logger.removeHandler(h)
        try:
            h.close()
        except Exception:
            pass


def setup() -> None:
    close()

    _logger.setLevel(logging.INFO)
    _logger.propagate = False
    fmt = logging.Formatter("%(asctime)s %(message)s", "%Y-%m-%d %H:%M:%S")

    stream = logging.StreamHandler(sys.stdout)
    stream.setFormatter(fmt)
    _logger.addHandler(stream)

    os.makedirs(config.LOG_DIR, mode=0o700, exist_ok=True)
    file = _PrivateTimedRotatingFileHandler(
        os.path.join(config.LOG_DIR, "proxy.log"),
        when="midnight",
        backupCount=config.LOG_RETENTION_DAYS,
        encoding="utf-8",
    )
    file.setFormatter(fmt)
    _logger.addHandler(file)


def event(**fields) -> None:
    """一行一条 JSON，方便 grep / jq"""
    _logger.info(json.dumps(fields, ensure_ascii=False, separators=(",", ":")))
