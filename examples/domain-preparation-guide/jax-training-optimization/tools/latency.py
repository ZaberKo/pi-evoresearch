"""Synchronized inference-latency measurement for JAX callables.

Depends only on JAX and the Python standard library. Copy this file unchanged
into the prepared project's fixed evaluation code.

Inputs and parameters are placed on the device once. With `jit=True`, a
`jax.jit` wrapper is compiled and executed once before warmup, and warmup/timing
disallow new JIT tracing. With `jit=False`, the callable runs without that
wrapper or tracing restriction. Each call waits for all output array leaves
before stopping its host timer. Initial compilation and device transfers are
excluded; Python dispatch and synchronization are included.
This measures sequential call latency, not device-only time or throughput.

Self-check: `python latency.py` on NVIDIA GPU; `python latency.py --cpu` for a
CPU-only functional check. The example input has batch size 1.
"""

import argparse
import gc
import math
import statistics
import time
from collections.abc import Callable, Sequence
from contextlib import nullcontext
from dataclasses import asdict, dataclass, field
from typing import Any

import jax
import jax.numpy as jnp


@dataclass(frozen=True)
class LatencyStats:
    """Milliseconds per call; tail percentiles use the nearest-rank method."""

    median_ms: float
    mean_ms: float
    std_ms: float
    p90_ms: float
    p95_ms: float
    p99_ms: float
    min_ms: float
    max_ms: float
    samples_ms: list[float] = field(repr=False)

    @classmethod
    def from_samples(cls, samples_ms: Sequence[float]) -> "LatencyStats":
        ordered = sorted(float(sample) for sample in samples_ms)
        if not ordered:
            raise ValueError("at least one latency sample is required")
        if any(not math.isfinite(sample) or sample < 0 for sample in ordered):
            raise ValueError("latency samples must be finite and nonnegative")

        def percentile(q: float) -> float:
            return ordered[math.ceil(len(ordered) * q) - 1]

        return cls(
            median_ms=statistics.median(ordered),
            mean_ms=statistics.fmean(ordered),
            std_ms=statistics.pstdev(ordered),
            p90_ms=percentile(0.90),
            p95_ms=percentile(0.95),
            p99_ms=percentile(0.99),
            min_ms=ordered[0],
            max_ms=ordered[-1],
            samples_ms=ordered,
        )

    def to_dict(self) -> dict[str, Any]:
        """Return JSON-serializable statistics, including sorted samples."""
        return asdict(self)

    def summary(self) -> str:
        """Return one console line for the latency stage."""
        return (
            f"latency median={self.median_ms:.3f} p90={self.p90_ms:.3f} "
            f"p95={self.p95_ms:.3f} p99={self.p99_ms:.3f} "
            f"mean={self.mean_ms:.3f} std={self.std_ms:.3f} ms "
            f"(n={len(self.samples_ms)})"
        )


def measure_function_latency(
    target: Callable[..., Any],
    input_args: Any,
    device: jax.Device | None = None,
    input_kwargs: dict[str, Any] | None = None,
    repetitions: int = 20,
    warmup: int = 20,
    jit: bool = True,
) -> LatencyStats:
    """Measure inference at fixed input shapes, optionally using an outer JIT.

    Args:
        target: Inference callable returning an array or a pytree of outputs
            containing arrays. Pass checkpoint parameters/state as dynamic
            arguments, rather than capturing their values as constants. Bind
            static configuration (such as inference mode) in the callable.
        input_args: One positional input, or a tuple/list of positional inputs.
            Wrap a single tuple/list-valued input in an outer tuple. Inputs,
            parameters and state may be pytrees of arrays and numeric scalars.
        device: NVIDIA GPU selected by the caller. Defaults to the first visible
            GPU; CPU is accepted only for functional checks, without an
            automatic CPU fallback.
        input_kwargs: Dynamic keyword inputs.
        repetitions: Number of sequential timed calls.
        warmup: Untimed calls after the initial compilation/execution.
        jit: Wrap the target in `jax.jit` and reject new JIT tracing after its
            first execution. False calls the target directly and leaves any
            JIT wrappers inside it unchanged.

    Returns:
        Latency statistics and sorted per-call samples in milliseconds.

    The evaluation script supplies a representative batch of size 1 by default; this
    helper does not infer batch axes or reshape the input. Use deterministic
    inference with unchanged parameters/state and no donation of reused inputs.
    Return arrays representing all measured work so it can be synchronized.
    Errors propagate without automatic fallback; keep the chosen JIT mode fixed
    across comparisons.
    """
    if repetitions < 1:
        raise ValueError("repetitions must be >= 1")
    if warmup < 0:
        raise ValueError("warmup must be >= 0")
    if device is None:
        device = jax.devices("gpu")[0]
    if device.platform not in {"gpu", "cpu"}:
        raise ValueError("expected an NVIDIA GPU, or CPU for a functional check")
    if not isinstance(input_args, (tuple, list)):
        input_args = (input_args,)
    args, kwargs = jax.device_put(
        (tuple(input_args), input_kwargs if input_kwargs is not None else {}),
        device,
    )
    # device_put is asynchronous, too. Finish transfers before the first call.
    jax.block_until_ready((args, kwargs))
    forward = jax.jit(target) if jit else target
    output = forward(*args, **kwargs)
    if not any(isinstance(leaf, jax.Array) for leaf in jax.tree.leaves(output)):
        raise ValueError("target must return at least one JAX array to synchronize")
    jax.block_until_ready(output)

    gc.collect()
    gc_was_enabled = gc.isenabled()
    gc.disable()
    try:
        with jax.no_tracing(True) if jit else nullcontext():
            for _ in range(warmup):
                jax.block_until_ready(forward(*args, **kwargs))
            samples = []
            for _ in range(repetitions):
                started = time.perf_counter_ns()
                output = forward(*args, **kwargs)
                jax.block_until_ready(output)
                samples.append((time.perf_counter_ns() - started) / 1_000_000.0)
    finally:
        if gc_was_enabled:
            gc.enable()
    return LatencyStats.from_samples(samples)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cpu", action="store_true", help="CPU-only functional check")
    options = parser.parse_args()
    device = jax.devices("cpu" if options.cpu else "gpu")[0]
    with jax.default_device(device):
        parameters = {
            "weight": jax.random.normal(jax.random.key(0), (64, 128)),
            "bias": jnp.zeros((128,), dtype=jnp.float32),
        }
        inputs = jnp.ones((1, 64), dtype=jnp.float32)

    def predict(params, x):
        return {"prediction": jax.nn.relu(x @ params["weight"] + params["bias"])}

    stats = measure_function_latency(
        predict, (parameters, inputs), device, repetitions=10, warmup=3
    )
    assert len(stats.samples_ms) == 10 and stats.median_ms > 0
    print(stats.summary())
