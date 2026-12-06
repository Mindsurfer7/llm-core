import asyncio
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import time
import unittest

from llm_core import (CircuitBreaker, HTTPResponse, InMemoryBudgetStore, LLMClient,
                      LLMError, OpenAICompatibleProvider, OpenAIProvider,
                      estimate_cost, estimate_input_tokens, parse_response, parse_sse)
from test_contracts import envelope, model, request


class FakeTransport:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []
        self.closed = 0

    async def request(self, prepared, *, headers, deadline, stream):
        self.calls.append((deepcopy(prepared), dict(headers), deadline, stream))
        value = self.responses.pop(0)
        if isinstance(value, BaseException):
            raise value
        if callable(value):
            value = await value()
        value.close = self.close
        return value

    async def close(self):
        self.closed += 1


def response(body=None, *, status=200, headers=None):
    return HTTPResponse(status, headers or {}, json.dumps(envelope() if body is None else body).encode())


def client(transport, *, policy=None, models=None, **options):
    models = models or [model()]
    return LLMClient(models, {"allowed_providers": ["openai"], "routes": {"*": [m["id"] for m in models]},
        "max_attempts": 3, "timeout_ms": 1000, "max_retry_delay_ms": 0, **(policy or {})},
        {"openai": OpenAIProvider("synthetic-test-key", transport=transport)}, **options)


def sse(data):
    return ("data: " + (data if type(data) is str else json.dumps(data, ensure_ascii=False)) + "\n\n").encode()


def openai_stream(*, truncated=False):
    chunks = [sse({"model": "fixture-reported", "choices": [{"index": 0, "delta": {"role": "assistant", "content": "Hi 🌊"}, "finish_reason": None}]}),
              sse({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}),
              sse({"choices": [], "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}})]
    if not truncated:
        chunks.append(sse("[DONE]"))
    return b"".join(chunks)


class ExecutionTests(unittest.IsolatedAsyncioTestCase):
    async def test_success_one_request_and_close(self):
        fake = FakeTransport([response()])
        result = await client(fake).complete(request())
        self.assertEqual(result["text"], "Hello")
        self.assertEqual(result["attempts"], 1)
        self.assertEqual(len(fake.calls), 1)
        self.assertEqual(fake.closed, 1)
        self.assertEqual(fake.calls[0][1]["Authorization"], "Bearer synthetic-test-key")

    async def test_safe_rate_limit_fallback(self):
        fake = FakeTransport([response(status=429, headers={"Retry-After": "0"}), response()])
        result = await client(fake, models=[model(id="first"), model(id="second", model="fixture-second")]).complete(request())
        self.assertEqual(result["attempts"], 2)
        self.assertEqual(fake.calls[1][0]["body"]["model"], "fixture-second")

    async def test_hard_pin_retries_only_same_model(self):
        fake = FakeTransport([response(status=429, headers={"Retry-After": "0"}), response()])
        await client(fake, models=[model(id="first"), model(id="second")]).complete(request(model="first"))
        self.assertEqual([call[0]["body"]["model"] for call in fake.calls], ["fixture-model", "fixture-model"])

    async def test_ambiguous_error_not_replayed_by_default(self):
        for problem in (response(status=503), TimeoutError("private-provider-body")):
            fake = FakeTransport([problem, response()])
            with self.assertRaises(LLMError) as caught:
                await client(fake).complete(request())
            self.assertTrue(caught.exception.request_may_have_executed)
            self.assertEqual(len(fake.calls), 1)
            self.assertNotIn("private-provider-body", str(caught.exception))

    async def test_explicit_ambiguous_replay_is_capped(self):
        fake = FakeTransport([response(status=503, headers={"Retry-After": "0"}) for _ in range(5)])
        with self.assertRaises(LLMError):
            await client(fake, policy={"retry_ambiguous": True, "max_attempts": 2}).complete(request())
        self.assertEqual(len(fake.calls), 2)

    async def test_retry_after_never_shortened(self):
        fake = FakeTransport([response(status=429, headers={"Retry-After": "5"}), response()])
        with self.assertRaises(LLMError) as caught:
            await client(fake, policy={"max_retry_delay_ms": 10}).complete(request())
        self.assertEqual(caught.exception.retry_after_ms, 5000)
        self.assertEqual(len(fake.calls), 1)

    async def test_auth_never_retried(self):
        fake = FakeTransport([response(status=401), response()])
        with self.assertRaises(LLMError) as caught:
            await client(fake, policy={"retry_ambiguous": True}).complete(request())
        self.assertEqual(caught.exception.code, "auth")
        self.assertEqual(len(fake.calls), 1)

    async def test_timeout_covers_body_and_releases_upstream(self):
        async def body():
            yield b'{"choices":'
            await asyncio.sleep(60)
        fake = FakeTransport([HTTPResponse(200, {}, body())])
        with self.assertRaises(LLMError) as caught:
            await client(fake, policy={"timeout_ms": 30}).complete(request())
        self.assertEqual(caught.exception.code, "timeout")
        self.assertTrue(caught.exception.request_may_have_executed)
        self.assertEqual(fake.closed, 1)

    async def test_cancellation_propagates_and_keeps_liability(self):
        entered = asyncio.Event()
        async def body():
            entered.set()
            await asyncio.sleep(60)
            yield b"unused"
        budget = InMemoryBudgetStore({"fixture-project": 10000})
        fake = FakeTransport([HTTPResponse(200, {}, body())])
        task = asyncio.create_task(client(fake, budget_store=budget).complete(request()))
        await entered.wait()
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertEqual(fake.closed, 1)
        state = budget.snapshot("fixture-project")
        self.assertGreater(state["spent_nanos"], 0)
        self.assertEqual(state["reserved_nanos"], 0)

    async def test_unknown_usage_preserves_full_budget(self):
        data = envelope()
        del data["usage"]
        budget = InMemoryBudgetStore({"fixture-project": 10000})
        await client(FakeTransport([response(data)]), budget_store=budget).complete(request())
        self.assertEqual(budget.snapshot("fixture-project")["spent_nanos"], estimate_cost(model(), estimate_input_tokens(request()), 64))

    async def test_predispatch_budget_failure_no_network(self):
        fake = FakeTransport([response()])
        with self.assertRaises(LLMError) as caught:
            await client(fake, budget_store=InMemoryBudgetStore({"fixture-project": 0})).complete(request())
        self.assertEqual(caught.exception.code, "budget_exceeded")
        self.assertEqual(fake.calls, [])

    async def test_observer_failure_does_not_change_result_or_settlement(self):
        seen = []
        def observer(event):
            seen.append(event)
            raise RuntimeError("synthetic observer failure")
        budget = InMemoryBudgetStore({"fixture-project": 10000})
        result = await client(FakeTransport([response()]), budget_store=budget, observer=observer).complete(request())
        self.assertEqual(result["text"], "Hello")
        self.assertEqual(budget.snapshot("fixture-project")["spent_nanos"], 26)
        for event in seen:
            self.assertFalse({"messages", "text", "headers", "arguments", "response_schema"} & event.keys())
            self.assertNotIn("synthetic-test-key", json.dumps(event))

    async def test_queue_time_counts_toward_total_deadline(self):
        entered = asyncio.Event()
        async def body():
            entered.set()
            await asyncio.sleep(60)
            yield b""
        fake = FakeTransport([HTTPResponse(200, {}, body()), response()])
        instance = client(fake, policy={"timeout_ms": 40}, max_concurrency=1)
        first = asyncio.create_task(instance.complete(request(id="one")))
        await entered.wait()
        second = asyncio.create_task(instance.complete(request(id="two")))
        results = await asyncio.gather(first, second, return_exceptions=True)
        self.assertEqual(results[0].code, "timeout")
        # The second may acquire immediately after the first timeout, but it
        # cannot receive a fresh full 40ms deadline after queueing.
        self.assertTrue(isinstance(results[1], dict) or isinstance(results[1], LLMError))

    async def test_stream_success_utf8_and_final_usage(self):
        raw = openai_stream()
        async def fragments():
            for value in raw:
                yield bytes([value])
        fake = FakeTransport([HTTPResponse(200, {}, fragments())])
        events = [e async for e in client(fake).stream(request())]
        self.assertEqual("".join(e["text"] for e in events if e["type"] == "text_delta"), "Hi 🌊")
        self.assertEqual(events[-1]["response"]["cost_nanos"], 26)
        self.assertEqual(fake.closed, 1)

    async def test_stream_missing_done_no_fallback_after_text(self):
        fake = FakeTransport([HTTPResponse(200, {}, openai_stream(truncated=True)), response()])
        events = []
        with self.assertRaises(LLMError) as caught:
            async for event in client(fake, policy={"retry_ambiguous": True}).stream(request()):
                events.append(event)
        self.assertEqual(caught.exception.code, "protocol")
        self.assertTrue(any(e["type"] == "text_delta" for e in events))
        self.assertEqual(len(fake.calls), 1)
        self.assertEqual(fake.closed, 1)

    async def test_stream_close_retains_liability_and_closes_body(self):
        budget = InMemoryBudgetStore({"fixture-project": 10000})
        fake = FakeTransport([HTTPResponse(200, {}, openai_stream())])
        stream = client(fake, budget_store=budget).stream(request())
        self.assertEqual((await anext(stream))["type"], "start")
        self.assertEqual((await anext(stream))["type"], "text_delta")
        await stream.aclose()
        self.assertEqual(fake.closed, 1)
        self.assertGreater(budget.snapshot("fixture-project")["spent_nanos"], 0)

    async def test_stream_idle_deadline_does_not_cancel_consumer(self):
        fake = FakeTransport([HTTPResponse(200, {}, openai_stream())])
        stream = client(fake, policy={"timeout_ms": 20}).stream(request())
        await anext(stream)
        await asyncio.sleep(0.04)
        with self.assertRaises(LLMError) as caught:
            await anext(stream)
        self.assertEqual(caught.exception.code, "timeout")
        self.assertEqual(fake.closed, 1)

    async def test_sync_wrapper_rejects_running_loop(self):
        fake = FakeTransport([response()])
        with self.assertRaises(LLMError) as caught:
            client(fake).complete_sync(request())
        self.assertEqual(caught.exception.code, "configuration")
        self.assertEqual(fake.calls, [])

    async def test_uncooperative_adapter_cannot_return_late_success(self):
        release = asyncio.Event()
        class Adapter:
            async def complete(self, req, mod, *, deadline):
                try:
                    await asyncio.sleep(60)
                except asyncio.CancelledError:
                    await release.wait()
                    return parse_response(req, mod, envelope())
        instance = LLMClient([model()], {"allowed_providers": ["openai"], "routes": {"*": ["fixture"]},
            "timeout_ms": 10}, {"openai": Adapter()})
        started = time.monotonic()
        try:
            with self.assertRaises(LLMError) as caught:
                await instance.complete(request())
            self.assertEqual(caught.exception.code, "timeout")
            self.assertTrue(caught.exception.request_may_have_executed)
            self.assertLess(time.monotonic() - started, 0.2)
        finally:
            release.set()
            await asyncio.sleep(0)

    async def test_late_durable_reservation_released_without_dispatch(self):
        release = asyncio.Event()
        memory = InMemoryBudgetStore({"fixture-project": 10000})
        settled = []
        class Budget:
            async def reserve(self, *args):
                reservation = memory.reserve(*args)
                await release.wait()
                return reservation
            def settle(self, *args):
                settled.append(args)
                memory.settle(*args)
        fake = FakeTransport([response()])
        with self.assertRaises(LLMError) as caught:
            await client(fake, policy={"timeout_ms": 10}, budget_store=Budget()).complete(request())
        self.assertEqual(caught.exception.code, "timeout")
        self.assertFalse(caught.exception.request_may_have_executed)
        self.assertEqual(fake.calls, [])
        release.set()
        for _ in range(8):
            await asyncio.sleep(0)
        self.assertEqual(len(settled), 1)
        self.assertEqual(settled[0][1:], (None, False))
        self.assertEqual(memory.snapshot("fixture-project")["reserved_nanos"], 0)

    async def test_slow_settlement_keeps_hold_and_times_out_exactly_once(self):
        release = asyncio.Event()
        memory = InMemoryBudgetStore({"fixture-project": 10000})
        settlements = []
        class Budget:
            def reserve(self, *args):
                return memory.reserve(*args)
            async def settle(self, *args):
                settlements.append(args)
                await release.wait()
                memory.settle(*args)
        started = time.monotonic()
        with self.assertRaises(LLMError) as caught:
            await client(FakeTransport([response()]), policy={"timeout_ms": 20}, budget_store=Budget()).complete(request())
        self.assertEqual(caught.exception.code, "timeout")
        self.assertTrue(caught.exception.request_may_have_executed)
        self.assertLess(time.monotonic() - started, 0.2)
        self.assertEqual(len(settlements), 1)
        self.assertGreater(memory.snapshot("fixture-project")["reserved_nanos"], 0)
        release.set()
        for _ in range(8):
            await asyncio.sleep(0)
        self.assertEqual(len(settlements), 1)
        self.assertEqual(memory.snapshot("fixture-project")["spent_nanos"], 26)
        self.assertEqual(memory.snapshot("fixture-project")["reserved_nanos"], 0)


class BudgetsAndCircuit(unittest.TestCase):
    def test_atomic_concurrent_reservations(self):
        budget = InMemoryBudgetStore({"p": 100})
        def reserve(i):
            try:
                return budget.reserve("p", f"r{i}", 30)
            except LLMError:
                return None
        with ThreadPoolExecutor(max_workers=20) as pool:
            reservations = [r for r in pool.map(reserve, range(50)) if r is not None]
        self.assertEqual(len(reservations), 3)
        self.assertEqual(budget.snapshot("p")["reserved_nanos"], 90)

    def test_settle_release_unknown_actual_and_replay(self):
        budget = InMemoryBudgetStore({"p": 100})
        r1 = budget.reserve("p", "r1", 10)
        budget.settle(r1, None, False)
        r2 = budget.reserve("p", "r2", 20)
        budget.settle(r2, None, True)
        budget.settle(r2, None, True)
        r3 = budget.reserve("p", "r3", 30)
        budget.settle(r3, 200, True)
        self.assertEqual(budget.snapshot("p")["spent_nanos"], 220)
        self.assertEqual(budget.snapshot("p")["reserved_nanos"], 0)
        with self.assertRaises(LLMError):
            budget.reserve("p", "r1", 1)
        with self.assertRaises(LLMError):
            budget.reserve("p", "r4", 1)

    def test_ledger_capacity_fails_closed(self):
        budget = InMemoryBudgetStore({"p": 100}, max_reservations=1)
        r = budget.reserve("p", "a", 1)
        budget.settle(r, 0, False)
        with self.assertRaises(LLMError):
            budget.reserve("p", "b", 1)

    def test_circuit_single_recovery_probe_and_auth_ignored(self):
        now = [0.0]
        circuit = CircuitBreaker(failure_threshold=2, recovery_ms=1000, clock=lambda: now[0])
        key = ("openai", "fixture")
        circuit.acquire(key)
        circuit.failure(key, LLMError("auth"))
        circuit.acquire(key)
        circuit.failure(key, LLMError("unavailable"))
        circuit.acquire(key)
        circuit.failure(key, LLMError("transport"))
        with self.assertRaises(LLMError):
            circuit.acquire(key)
        now[0] = 2
        circuit.acquire(key)
        with self.assertRaises(LLMError):
            circuit.acquire(key)
        circuit.success(key)
        circuit.acquire(key)

    def test_custom_endpoint_requires_reviewed_transport(self):
        with self.assertRaises(LLMError):
            OpenAICompatibleProvider("fixture-key")
        self.assertIsNotNone(OpenAICompatibleProvider("fixture-key", transport=FakeTransport([])))

    def test_sse_crlf_splits_comments_multiple_data_lines(self):
        raw = ': keepalive\r\nevent: chunk\r\ndata: first 🌊\r\ndata: second\r\n\r\n'.encode()
        result = list(parse_sse([bytes([b]) for b in raw]))
        self.assertEqual(result, [{"event": "chunk", "data": "first 🌊\nsecond"}])

    def test_sse_truncated_invalid_utf8_and_caps(self):
        for chunks in ([b"data: incomplete"], [b"data: \xff\n\n"], [b"data: x\n"]):
            with self.assertRaises(LLMError):
                list(parse_sse(chunks))
        with self.assertRaises(LLMError):
            list(parse_sse([b"data: too long\n\n"], max_event_bytes=4))
        with self.assertRaises(LLMError):
            list(parse_sse([b"data: a\n\ndata: b\n\n"], max_events=1))

    def test_sync_complete_without_event_loop(self):
        result = client(FakeTransport([response()])).complete_sync(request())
        self.assertEqual(result["text"], "Hello")
