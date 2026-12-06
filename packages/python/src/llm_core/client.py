"""Deadline-bound execution with explicit replay policy and per-attempt budgets."""
from __future__ import annotations

import asyncio
import inspect
import sys
import time
from copy import deepcopy

from .circuit import CircuitBreaker
from .errors import LLMError
from .lifecycle import await_deadline, bounded_close, consume_exception
from .routing import estimate_cost, estimate_input_tokens, select_candidates
from .response_validation import StreamValidator, validate_response
from .validation import integer, validate_model, validate_policy, validate_request


async def _await_if_needed(value):
    return await value if inspect.isawaitable(value) else value


class LLMClient:
    def __init__(self, models, policy, providers, *, budget_store=None, observer=None,
                 circuit_breaker=None, max_concurrency=16, clock=time.monotonic,
                 sleep=asyncio.sleep):
        if type(models) is not list or type(providers) is not dict:
            raise LLMError("configuration")
        self.models = [validate_model(m) for m in models]
        ids = [model["id"] for model in self.models]
        if len(ids) != len(set(ids)) or not callable(clock) or not callable(sleep):
            raise LLMError("configuration")
        self.policy = validate_policy(policy, set(ids))
        self.providers = dict(providers)
        self.budget_store, self.observer = budget_store, observer
        self.clock, self.sleep = clock, sleep
        self.circuit = circuit_breaker if circuit_breaker is not None else CircuitBreaker(clock=clock)
        self._semaphore = asyncio.Semaphore(integer(max_concurrency, "configuration", minimum=1, maximum=4096))

    def _observe(self, event, request, model, attempt, started, **metadata):
        """Synchronous metadata sink. Never await external telemetry in a lease."""
        if self.observer is None:
            return
        payload = {"event": event, "request_id": request["id"], "project_id": request["project_id"],
                   "task": request["task"], "provider": model["provider"], "model": model["id"],
                   "attempt": attempt, "elapsed_ms": max(0, int((self.clock() - started) * 1000)), **metadata}
        try:
            result = self.observer(deepcopy(payload))
            # Accidental async observer must neither run unbounded nor emit a
            # never-awaited coroutine warning. Use a queue in application code.
            if inspect.iscoroutine(result):
                result.close()
        except Exception:
            pass

    def _adapter(self, model):
        provider = self.providers.get(model["id"], self.providers.get(model["provider"]))
        if provider is None or not callable(getattr(provider, "complete", None)):
            raise LLMError("configuration")
        return provider

    async def _reserve(self, request, model, attempt):
        if self.budget_store is None:
            return None
        amount = estimate_cost(model, estimate_input_tokens(request), request["max_output_tokens"])
        # Caller id is bounded to 200 bytes; a digest keeps an attempt key in the
        # same wire limits without weakening uniqueness across long IDs.
        from hashlib import sha256
        key = sha256(f"{request['id']}:{attempt}".encode()).hexdigest()
        value = self.budget_store.reserve(request["project_id"], key, amount)
        if not inspect.isawaitable(value):
            return value
        pending = asyncio.ensure_future(value)
        try:
            return await asyncio.shield(pending)
        except asyncio.CancelledError:
            # A durable reserve may already have committed. Never cancel that
            # transaction blindly or leave a late successful reservation live.
            def release_late(done):
                try:
                    reservation = done.result()
                except BaseException:
                    return
                cleanup = asyncio.create_task(self._settle(reservation, None, False))
                cleanup.add_done_callback(consume_exception)
            pending.add_done_callback(release_late)
            raise

    async def _settle(self, reservation, cost, executed, *, deadline=None):
        if self.budget_store is not None and reservation is not None:
            value = self.budget_store.settle(reservation, cost, executed)
            if inspect.isawaitable(value):
                # Settlement continues exactly once even if its caller expires.
                # Durable adapters retain the hold until their commit is known.
                task = asyncio.ensure_future(value)
                task.add_done_callback(consume_exception)
                if deadline is None:
                    await asyncio.shield(task)
                else:
                    await await_deadline(asyncio.shield(task), deadline, clock=self.clock, executed=executed)

    async def _finish_budget(self, reservation, cost, executed, deadline):
        active_error = sys.exception()
        try:
            await self._settle(reservation, cost, executed, deadline=deadline)
        except LLMError:
            if not isinstance(active_error, (asyncio.CancelledError, GeneratorExit)):
                raise

    async def _retry(self, error, attempt, deadline, *, semantic=False):
        if (semantic or attempt >= self.policy.get("max_attempts", 1) or not error.retryable or
                error.request_may_have_executed and not self.policy.get("retry_ambiguous", False)):
            return False
        delay_ms = error.retry_after_ms if error.retry_after_ms is not None else min(100 * 2 ** (attempt - 1), 1000)
        if delay_ms > self.policy.get("max_retry_delay_ms", 1000):
            # Never shorten an upstream Retry-After to fit the caller's wait cap.
            return False
        if deadline - self.clock() <= delay_ms / 1000:
            raise LLMError("timeout", request_may_have_executed=error.request_may_have_executed)
        await await_deadline(self.sleep(delay_ms / 1000), deadline, clock=self.clock,
                             executed=error.request_may_have_executed)
        return True

    async def complete(self, request):
        request = validate_request(request)
        candidates = select_candidates(request, self.models, self.policy)
        started = self.clock()
        deadline = started + self.policy.get("timeout_ms", 30000) / 1000
        dispatched = False
        acquired = False
        try:
            await await_deadline(self._semaphore.acquire(), deadline, clock=self.clock,
                                 abandon_result=lambda _: self._semaphore.release())
            acquired = True
            for attempt in range(1, self.policy.get("max_attempts", 1) + 1):
                model = candidates[min(attempt - 1, len(candidates) - 1)]
                adapter = self._adapter(model)
                key = (model["provider"], model["id"])
                reservation, result, error = None, None, None
                attempt_dispatched = False
                try:
                    self.circuit.acquire(key)
                    reservation = await await_deadline(self._reserve(request, model, attempt), deadline, clock=self.clock,
                        abandon_result=lambda value: self._settle(value, None, False))
                    self._observe("attempt", request, model, attempt, started)
                    attempt_dispatched = dispatched = True
                    raw_result = await await_deadline(adapter.complete(request, model, deadline=deadline),
                        deadline, clock=self.clock, executed=True)
                    if self.clock() >= deadline:
                        raise LLMError("timeout", request_may_have_executed=True)
                    result = validate_response(request, model, raw_result)
                    result["attempts"] = attempt
                    self.circuit.success(key)
                except asyncio.CancelledError:
                    self.circuit.cancel_probe(key)
                    self._observe("cancelled", request, model, attempt, started,
                                  code="cancelled", request_may_have_executed=attempt_dispatched)
                    raise
                except LLMError as caught:
                    error = caught
                    attempt_dispatched = caught.request_may_have_executed
                    self.circuit.failure(key, caught)
                except Exception:
                    error = LLMError("transport", retryable=True, request_may_have_executed=attempt_dispatched)
                    self.circuit.failure(key, error)
                finally:
                    await self._finish_budget(reservation, result.get("cost_nanos") if result is not None else None,
                                       True if result is not None else attempt_dispatched, deadline)
                if result is not None:
                    if self.clock() >= deadline:
                        raise LLMError("timeout", request_may_have_executed=True)
                    self._observe("success", request, model, attempt, started, usage=result.get("usage"),
                                  cost_nanos=result.get("cost_nanos"), request_may_have_executed=True)
                    return result
                self._observe("failure", request, model, attempt, started, code=error.code,
                              request_may_have_executed=error.request_may_have_executed)
                if not await self._retry(error, attempt, deadline):
                    raise error from None
        except asyncio.CancelledError:
            raise
        except TimeoutError:
            raise LLMError("timeout", request_may_have_executed=dispatched) from None
        finally:
            if acquired:
                self._semaphore.release()
        raise LLMError("unavailable", request_may_have_executed=dispatched)

    def complete_sync(self, request):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return asyncio.run(self.complete(request))
        raise LLMError("configuration")

    async def stream(self, request):
        request = validate_request(request)
        request = {**request, "required_capabilities": sorted(set(request.get("required_capabilities", [])) | {"streaming"})}
        candidates = select_candidates(request, self.models, self.policy)
        started = self.clock()
        deadline = started + self.policy.get("timeout_ms", 30000) / 1000
        dispatched = False
        acquired = False

        async def bounded(awaitable, *, abandon_result=None):
            return await await_deadline(awaitable, deadline, clock=self.clock, executed=dispatched, abandon_result=abandon_result)

        try:
            await bounded(self._semaphore.acquire(), abandon_result=lambda _: self._semaphore.release())
            acquired = True
            for attempt in range(1, self.policy.get("max_attempts", 1) + 1):
                model = candidates[min(attempt - 1, len(candidates) - 1)]
                adapter = self._adapter(model)
                if not callable(getattr(adapter, "stream", None)):
                    raise LLMError("unsupported")
                key = (model["provider"], model["id"])
                reservation, result, error, upstream = None, None, None, None
                attempt_dispatched = semantic = False
                validator = StreamValidator(request, model)
                try:
                    self.circuit.acquire(key)
                    reservation = await bounded(self._reserve(request, model, attempt),
                        abandon_result=lambda value: self._settle(value, None, False))
                    self._observe("attempt", request, model, attempt, started)
                    attempt_dispatched = dispatched = True
                    upstream = adapter.stream(request, model, deadline=deadline)
                    while True:
                        try:
                            event = await bounded(lambda: anext(upstream))
                        except StopAsyncIteration:
                            break
                        event = validator.accept(event)
                        if result is not None:
                            raise LLMError("protocol", request_may_have_executed=True)
                        if event["type"] in {"text_delta", "tool_call_delta"}:
                            semantic = True
                        if event["type"] == "end":
                            if type(event.get("response")) is not dict:
                                raise LLMError("protocol", request_may_have_executed=True)
                            result = event["response"]
                            result["attempts"] = attempt
                        else:
                            yield event
                    if result is None:
                        raise LLMError("protocol", request_may_have_executed=True)
                    self.circuit.success(key)
                except (asyncio.CancelledError, GeneratorExit):
                    self.circuit.cancel_probe(key)
                    self._observe("cancelled", request, model, attempt, started, code="cancelled",
                                  request_may_have_executed=attempt_dispatched)
                    raise
                except LLMError as caught:
                    error = caught
                    attempt_dispatched = semantic or caught.request_may_have_executed
                    self.circuit.failure(key, caught)
                except Exception:
                    error = LLMError("transport", retryable=True, request_may_have_executed=attempt_dispatched)
                    self.circuit.failure(key, error)
                finally:
                    try:
                        if upstream is not None and hasattr(upstream, "aclose"):
                            await bounded_close(upstream, timeout=0.35)
                    finally:
                        await self._finish_budget(reservation, result.get("cost_nanos") if result is not None else None,
                                           True if result is not None else attempt_dispatched, deadline)
                if result is not None and error is None:
                    if self.clock() >= deadline:
                        raise LLMError("timeout", request_may_have_executed=True)
                    self._observe("success", request, model, attempt, started, usage=result.get("usage"),
                                  cost_nanos=result.get("cost_nanos"), request_may_have_executed=True)
                    yield {"type": "end", "response": result}
                    return
                self._observe("failure", request, model, attempt, started, code=error.code,
                              request_may_have_executed=error.request_may_have_executed)
                if not await self._retry(error, attempt, deadline, semantic=semantic):
                    raise error from None
        except asyncio.CancelledError:
            raise
        except TimeoutError:
            raise LLMError("timeout", request_may_have_executed=dispatched) from None
        finally:
            if acquired:
                self._semaphore.release()


def complete_sync(client: LLMClient, request):
    return client.complete_sync(request)
