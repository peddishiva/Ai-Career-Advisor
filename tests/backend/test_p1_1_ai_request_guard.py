"""P1.1 regression tests for AIRequestGuard in-flight deduplication and completion cooldown."""

import asyncio
import sys
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

backend_path = Path(__file__).resolve().parent.parent.parent / "backend"
sys.path.insert(0, str(backend_path))

from services.ai_request_guard import AIRequestGuard


class TestP11AIRequestGuard(unittest.TestCase):
    def test_slow_call_exceeding_cooldown_still_triggers_post_completion_cooldown(self):
        guard = AIRequestGuard(cooldown_seconds=10.0)
        clock = [100.0]
        with patch("services.ai_request_guard.time.monotonic", side_effect=lambda: clock[0]):
            with guard.guard("resume_analysis", "u1", "guidance", "") as (allowed, retry_after):
                self.assertTrue(allowed)
                self.assertEqual(0, retry_after)
                self.assertTrue(guard.is_in_flight("resume_analysis", "u1", "guidance", ""))
                # Simulate an 11.43s Gemini request (> 10.0s cooldown)
                clock[0] = 111.43
                with guard.guard("resume_analysis", "u1", "guidance", "") as (dup_ok, dup_retry):
                    self.assertFalse(dup_ok)
                    self.assertGreaterEqual(dup_retry, 1)

            # Immediately after completion, cooldown must be active for a full 10s
            self.assertFalse(guard.is_in_flight("resume_analysis", "u1", "guidance", ""))
            clock[0] = 111.50
            with guard.guard("resume_analysis", "u1", "guidance", "") as (ok2, retry2):
                self.assertFalse(ok2)
                self.assertGreaterEqual(retry2, 9)

            # Rejected requests must not extend cooldown
            clock[0] = 119.0
            with guard.guard("resume_analysis", "u1", "guidance", "") as (ok3, retry3):
                self.assertFalse(ok3)
                self.assertLessEqual(retry3, 3)

            # Once cooldown after completion expires (111.43 + 10 = 121.43), request succeeds
            clock[0] = 121.50
            with guard.guard("resume_analysis", "u1", "guidance", "") as (ok4, retry4):
                self.assertTrue(ok4)
                self.assertEqual(0, retry4)

    def test_exception_and_cancellation_release_in_flight_and_start_cooldown(self):
        guard = AIRequestGuard(cooldown_seconds=10.0)
        clock = [50.0]
        with patch("services.ai_request_guard.time.monotonic", side_effect=lambda: clock[0]):
            with self.assertRaises(RuntimeError):
                with guard.guard("jdxr", "s1", "explain", "") as (allowed, _):
                    self.assertTrue(allowed)
                    clock[0] = 65.0
                    raise RuntimeError("provider boom")
            self.assertFalse(guard.is_in_flight("jdxr", "s1", "explain", ""))
            clock[0] = 66.0
            with guard.guard("jdxr", "s1", "explain", "") as (ok_after_err, retry):
                self.assertFalse(ok_after_err)
                self.assertGreaterEqual(retry, 8)

            # Simulated asyncio cancellation (BaseException)
            clock[0] = 80.0
            with self.assertRaises(asyncio.CancelledError):
                with guard.guard("jdxr", "s1", "explain", "") as (allowed, _):
                    self.assertTrue(allowed)
                    clock[0] = 82.0
                    raise asyncio.CancelledError()
            self.assertFalse(guard.is_in_flight("jdxr", "s1", "explain", ""))
            clock[0] = 85.0
            with guard.guard("jdxr", "s1", "explain", "") as (ok_after_cancel, _):
                self.assertFalse(ok_after_cancel)

    def test_concurrent_duplicate_rejected_and_independent_users_not_blocked(self):
        guard = AIRequestGuard(cooldown_seconds=5.0)
        entered = threading.Event()
        release = threading.Event()
        results: list[tuple[str, bool]] = []

        def worker(name: str, user_scope: str, sync: bool):
            with guard.guard("authenticated_resume", user_scope, "guidance", "") as (allowed, _):
                results.append((name, allowed))
                if sync and allowed:
                    entered.set()
                    release.wait(timeout=2.0)

        t1 = threading.Thread(target=worker, args=("u1_first", "user-1:r1", True))
        t1.start()
        self.assertTrue(entered.wait(timeout=2.0))

        t2 = threading.Thread(target=worker, args=("u1_dup", "user-1:r1", False))
        t3 = threading.Thread(target=worker, args=("u2_other", "user-2:r1", False))
        t2.start()
        t3.start()
        t2.join(timeout=2.0)
        t3.join(timeout=2.0)
        release.set()
        t1.join(timeout=2.0)

        outcome = dict(results)
        self.assertTrue(outcome["u1_first"])
        self.assertFalse(outcome["u1_dup"])
        self.assertTrue(outcome["u2_other"])

    def test_max_entries_pruning_preserves_in_flight(self):
        guard = AIRequestGuard(cooldown_seconds=10.0, max_entries=2)
        clock = [1.0]
        with patch("services.ai_request_guard.time.monotonic", side_effect=lambda: clock[0]):
            with guard.guard("f", "active", "t", "") as (ok_a, _):
                self.assertTrue(ok_a)
                for idx in range(5):
                    clock[0] += 0.1
                    with guard.guard("f", f"u{idx}", "t", "") as (ok_i, _):
                        self.assertTrue(ok_i)
                self.assertTrue(guard.is_in_flight("f", "active", "t", ""))
                self.assertLessEqual(len(guard._cooldown_until), 2)


if __name__ == "__main__":
    unittest.main()
