"""Small in-process guard against accidental duplicate AI requests."""

import threading
import time
from typing import Dict, Tuple


class AIRequestGuard:
    """Thread-safe in-process cooldown guard without persisting AI responses."""

    def __init__(self, cooldown_seconds: float = 10.0, max_entries: int = 4096):
        self.cooldown_seconds = max(0.0, float(cooldown_seconds))
        self.max_entries = max(1, int(max_entries))
        self._last_requests: Dict[Tuple[str, str, str, str], float] = {}
        self._lock = threading.Lock()

    def allow(self, flow: str, scope_id: str, task: str, deterministic_hash: str) -> bool:
        now = time.monotonic()
        key = (flow, scope_id, task, deterministic_hash)
        with self._lock:
            self._prune(now)
            last_request = self._last_requests.get(key)
            if last_request is not None and now - last_request < self.cooldown_seconds:
                return False
            self._last_requests[key] = now
            if len(self._last_requests) > self.max_entries:
                oldest_key = min(self._last_requests, key=self._last_requests.get)
                self._last_requests.pop(oldest_key, None)
            return True

    def _prune(self, now: float) -> None:
        expiry = now - max(self.cooldown_seconds, 60.0)
        stale_keys = [key for key, timestamp in self._last_requests.items() if timestamp < expiry]
        for key in stale_keys:
            self._last_requests.pop(key, None)
