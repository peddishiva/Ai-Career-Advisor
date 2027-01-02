"""Thread-safe, process-local guard against duplicate or rapid AI requests.

Limitations (zero-cost ₹0/month single-instance staging):
State is held in memory per worker process. It resets on Render Free restarts
and is not shared across multiple horizontal replicas/workers.
"""

from contextlib import contextmanager
import math
import threading
import time
from typing import Dict, Iterator, Set, Tuple


GuardKey = Tuple[str, str, str, str]


class AIRequestGuard:
    """In-flight deduplication and completion-based cooldown guard."""

    def __init__(self, cooldown_seconds: float = 10.0, max_entries: int = 4096):
        self.cooldown_seconds = max(0.0, float(cooldown_seconds))
        self.max_entries = max(1, int(max_entries))
        self._in_flight: Set[GuardKey] = set()
        self._cooldown_until: Dict[GuardKey, float] = {}
        self._lock = threading.Lock()

    def _try_acquire(self, key: GuardKey) -> Tuple[bool, int]:
        now = time.monotonic()
        with self._lock:
            self._prune(now)
            if key in self._in_flight:
                return False, max(1, math.ceil(self.cooldown_seconds or 1.0))
            until = self._cooldown_until.get(key)
            if until is not None and now < until:
                return False, max(1, math.ceil(until - now))
            self._in_flight.add(key)
            self._evict_if_needed()
            return True, 0

    def _release(self, key: GuardKey) -> None:
        now = time.monotonic()
        with self._lock:
            self._in_flight.discard(key)
            self._cooldown_until[key] = now + self.cooldown_seconds
            self._prune(now)
            self._evict_if_needed()

    @contextmanager
    def guard(
        self,
        flow: str,
        scope_id: str,
        task: str,
        deterministic_hash: str,
    ) -> Iterator[Tuple[bool, int]]:
        """Acquire a scoped slot; release and start cooldown on exit (even on error/cancel)."""
        key = (flow, scope_id, task, deterministic_hash)
        acquired, retry_after = self._try_acquire(key)
        try:
            yield acquired, retry_after
        finally:
            if acquired:
                self._release(key)

    def allow(self, flow: str, scope_id: str, task: str, deterministic_hash: str) -> bool:
        """Backward-compatible single-shot check that starts cooldown immediately."""
        now = time.monotonic()
        key = (flow, scope_id, task, deterministic_hash)
        with self._lock:
            self._prune(now)
            if key in self._in_flight:
                return False
            until = self._cooldown_until.get(key)
            if until is not None and now < until:
                return False
            self._cooldown_until[key] = now + self.cooldown_seconds
            self._evict_if_needed()
            return True

    def is_in_flight(self, flow: str, scope_id: str, task: str, deterministic_hash: str) -> bool:
        """Expose active state cleanly for diagnostics and regression tests."""
        with self._lock:
            return (flow, scope_id, task, deterministic_hash) in self._in_flight

    @property
    def _last_requests(self) -> Dict[GuardKey, float]:
        """Compatibility view for existing unit tests inspecting entry count."""
        return self._cooldown_until

    def _evict_if_needed(self) -> None:
        while len(self._cooldown_until) > self.max_entries:
            oldest_key = min(self._cooldown_until, key=lambda key: self._cooldown_until[key])
            self._cooldown_until.pop(oldest_key, None)

    def _prune(self, now: float) -> None:
        stale_keys = [
            key
            for key, until in self._cooldown_until.items()
            if until <= now and key not in self._in_flight
        ]
        for key in stale_keys:
            self._cooldown_until.pop(key, None)
