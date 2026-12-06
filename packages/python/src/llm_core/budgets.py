"""Atomic process-local admission; products may inject a durable implementation."""
from __future__ import annotations

from dataclasses import dataclass
from threading import Lock
from typing import Protocol
from uuid import uuid4

from .errors import LLMError
from .validation import MAX_INTEGER, identifier, integer


class BudgetStore(Protocol):
    def reserve(self, project_id: str, request_id: str, amount_nanos: int): ...
    def settle(self, reservation, actual_cost_nanos: int | None,
               request_may_have_executed: bool): ...


@dataclass(frozen=True, slots=True)
class Reservation:
    token: str
    project_id: str
    request_id: str
    amount_nanos: int


class InMemoryBudgetStore:
    """Single-process ledger. Never claim distributed, durable billing control.

    Unknown dispatched outcomes consume the entire admitted amount. Request keys
    are single-use, including after settlement. A bounded full ledger fails closed
    rather than forgetting old idempotency keys. Create a new store for a new
    explicit budget period; long-running applications should inject durable state.
    """
    def __init__(self, limits: dict[str, int], *, max_reservations=100_000):
        if type(limits) is not dict:
            raise LLMError("configuration")
        self._limits = {}
        for key, amount in limits.items():
            identifier(key, "configuration")
            self._limits[key] = integer(amount, "configuration")
        self._max = integer(max_reservations, "configuration", minimum=1, maximum=1_000_000)
        self._lock = Lock()
        self._spent, self._pending, self._keys, self._records = {}, {}, set(), {}

    def reserve(self, project_id, request_id, amount_nanos):
        identifier(project_id, "invalid_request")
        identifier(request_id, "invalid_request")
        amount_nanos = integer(amount_nanos, "invalid_request")
        key = (project_id, request_id)
        with self._lock:
            if key in self._keys:
                raise LLMError("budget_exceeded")
            if (project_id not in self._limits or len(self._records) >= self._max or
                    self._spent.get(project_id, 0) + self._pending.get(project_id, 0) + amount_nanos > self._limits[project_id]):
                raise LLMError("budget_exceeded")
            reservation = Reservation(uuid4().hex, project_id, request_id, amount_nanos)
            self._pending[project_id] = self._pending.get(project_id, 0) + amount_nanos
            self._keys.add(key)
            self._records[reservation.token] = (reservation, None)
            return reservation

    def settle(self, reservation, actual_cost_nanos, request_may_have_executed):
        if type(reservation) is not Reservation or type(request_may_have_executed) is not bool:
            raise LLMError("configuration")
        if actual_cost_nanos is not None:
            actual_cost_nanos = integer(actual_cost_nanos, "configuration")
        charge = (actual_cost_nanos if actual_cost_nanos is not None
                  else reservation.amount_nanos if request_may_have_executed else 0)
        marker = (actual_cost_nanos, request_may_have_executed)
        with self._lock:
            record = self._records.get(reservation.token)
            if record is None or record[0] != reservation:
                raise LLMError("configuration")
            if record[1] is not None:
                if record[1] != marker:
                    raise LLMError("configuration")
                return
            project = reservation.project_id
            self._pending[project] -= reservation.amount_nanos
            self._spent[project] = self._spent.get(project, 0) + charge
            self._records[reservation.token] = (reservation, marker)

    def snapshot(self, project_id):
        with self._lock:
            spent, reserved = self._spent.get(project_id, 0), self._pending.get(project_id, 0)
            limit = self._limits.get(project_id, 0)
            return {"limit_nanos": limit, "spent_nanos": spent, "reserved_nanos": reserved,
                    "remaining_nanos": max(0, limit - spent - reserved)}


MemoryBudgetStore = InMemoryBudgetStore
