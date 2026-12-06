"""Bounded cleanup for cooperative transports and adapter iterators."""
import asyncio
import inspect
import time

from .errors import LLMError


def consume_exception(future):
    """Retrieve detached cancellation/cleanup exceptions without logging data."""
    try:
        future.exception()
    except BaseException:
        pass


async def await_deadline(awaitable, deadline, *, clock=time.monotonic, executed=False, abandon_result=None):
    """Race a wall-clock deadline without trusting a child's cancellation.

    asyncio.wait_for can wait forever when injected code catches cancellation.
    This race cancels the loser and grants at most 50 ms for cooperative cleanup;
    a late value can never turn an expired request into a success.
    """
    remaining = deadline - clock()
    if remaining <= 0:
        if inspect.iscoroutine(awaitable):
            awaitable.close()
        elif isinstance(awaitable, asyncio.Future):
            awaitable.cancel()
        raise LLMError("timeout", request_may_have_executed=executed)
    # Construct async-generator asend only after admission. Python 3.13's
    # asend.close can run async generator finalizers synchronously, which is not
    # safe for an iterator whose finalizer awaits transport cleanup.
    if callable(awaitable):
        awaitable = awaitable()
    task = asyncio.ensure_future(awaitable)
    task.add_done_callback(consume_exception)

    def abandon():
        if abandon_result is not None:
            def cleanup(done):
                try:
                    value = done.result()
                    result = abandon_result(value)
                    if inspect.isawaitable(result):
                        pending = asyncio.ensure_future(result)
                        pending.add_done_callback(consume_exception)
                except BaseException:
                    pass
            task.add_done_callback(cleanup)
        task.cancel()
    try:
        done, _ = await asyncio.wait({task}, timeout=remaining)
        if done:
            return task.result()
    except asyncio.CancelledError:
        abandon()
        # wait(), unlike wait_for(), never extends its timeout for a child.
        await asyncio.wait({task}, timeout=0.05)
        raise
    abandon()
    await asyncio.wait({task}, timeout=0.05)
    raise LLMError("timeout", request_may_have_executed=executed)


async def bounded_close(value, *, timeout=0.25):
    """Never let slow close delay request completion indefinitely.

    Injected transports are trusted code and must honor cancellation. A cancelled
    close task is retained by its callback until completion so exceptions are
    consumed and no background exception text reaches logs.
    """
    close = getattr(value, "aclose", None)
    if not callable(close):
        return
    try:
        result = close()
        if not inspect.isawaitable(result):
            return
        task = asyncio.ensure_future(result)

        task.add_done_callback(consume_exception)
        done, pending = await asyncio.wait({task}, timeout=timeout)
        if pending:
            task.cancel()
    except asyncio.CancelledError:
        if "task" in locals():
            task.cancel()
        raise
    except Exception:
        pass
