"""Bounded per-model circuit breaker with a single recovery probe."""
import time
from threading import Lock

from .errors import LLMError
from .validation import integer


class CircuitBreaker:
    def __init__(self, *, failure_threshold=3, recovery_ms=30000, max_entries=4096,
                 clock=time.monotonic):
        self.threshold = integer(failure_threshold, "configuration", minimum=1, maximum=100)
        self.recovery = integer(recovery_ms, "configuration", minimum=1, maximum=3_600_000) / 1000
        self.max_entries = integer(max_entries, "configuration", minimum=1, maximum=100_000)
        if not callable(clock):
            raise LLMError("configuration")
        self.clock = clock
        self._lock, self._states = Lock(), {}

    def acquire(self, key):
        with self._lock:
            if key not in self._states:
                if len(self._states) >= self.max_entries:
                    raise LLMError("circuit_open")
                self._states[key] = [0, 0.0, False]
            state = self._states[key]
            if state[0] >= self.threshold:
                if self.clock() < state[1] + self.recovery or state[2]:
                    raise LLMError("circuit_open", retryable=True)
                state[2] = True

    def success(self, key):
        with self._lock:
            self._states[key] = [0, 0.0, False]

    def failure(self, key, error):
        with self._lock:
            state = self._states.setdefault(key, [0, 0.0, False])
            state[2] = False
            if isinstance(error, LLMError) and error.code in {"unavailable", "transport", "timeout"}:
                state[0] += 1
                if state[0] >= self.threshold:
                    state[1] = self.clock()

    def cancel_probe(self, key):
        with self._lock:
            if key in self._states:
                self._states[key][2] = False
