"""Inference-latency measurement for PyTorch modules and callables.

Self-contained: depends on `torch`, plus `torch_npu` on Ascend and its bundled
TorchAir backend for compiled NPU inference. Copy this file into the prepared
project's fixed evaluation code; candidate code must not import or modify it.

Protocol (see PREPARE.md, "Latency measurement"):

* the target runs in `eval()` mode under `torch.inference_mode()`;
* inputs are moved to the device once, outside the timed loop;
* optional `torch.compile` gets three untimed preparation forwards, allowing
  one-shot state initialization and a spare call under raised recompile limits;
  warmup and timing restore the previous limits and retain native eager fallback;
* accelerators are timed with device events recorded back-to-back and a single
  synchronize at the end; the CPU uses `time.perf_counter`;
* garbage collection is disabled during timing;
* the sorted samples are returned so callers can store them as evidence.

Self-check (CPU only, no accelerator needed)::

    python latency.py
"""

import gc
import statistics
import time
from collections.abc import Callable, Mapping, Sequence
from contextlib import AbstractContextManager
from dataclasses import asdict, dataclass, field
from typing import Any

# Requires torch >= 2.6.0.
import torch
import torch._dynamo.config as dynamo_config
from torch import nn

ACCELERATORS = {"cuda", "npu"}
# Initial compilation, a possible recompile after one-shot state initialization,
# and one spare call. Ordinary warmup starts only after these preparation calls.
_COMPILE_ITERS = 3
_UNLIMITED_RECOMPILES = 2**31 - 1


@dataclass(frozen=True)
class LatencyStats:
    """Latency statistics in milliseconds over `repetitions` timed calls."""

    median_ms: float
    mean_ms: float
    std_ms: float
    p90_ms: float
    p99_ms: float
    min_ms: float
    max_ms: float
    samples_ms: list[float] = field(repr=False)

    @classmethod
    def from_samples(cls, samples_ms: Sequence[float]) -> "LatencyStats":
        if not samples_ms:
            raise ValueError("at least one latency sample is required")
        ordered = sorted(float(s) for s in samples_ms)
        n = len(ordered)

        def percentile(q: float) -> float:
            return ordered[min(int(n * q), n - 1)]

        return cls(
            median_ms=percentile(0.5),
            mean_ms=statistics.fmean(ordered),
            std_ms=statistics.pstdev(ordered) if n > 1 else 0.0,
            p90_ms=percentile(0.90),
            p99_ms=percentile(0.99),
            min_ms=ordered[0],
            max_ms=ordered[-1],
            samples_ms=ordered,
        )

    def to_dict(self) -> dict[str, Any]:
        """JSON-serializable form, including the sorted samples."""
        return asdict(self)

    def summary(self) -> str:
        """One log line; keep console output to a line per stage."""
        return (
            f"latency median={self.median_ms:.3f} p90={self.p90_ms:.3f} "
            f"p99={self.p99_ms:.3f} mean={self.mean_ms:.3f} std={self.std_ms:.3f} ms "
            f"(n={len(self.samples_ms)})"
        )


def _device_module(device: torch.device) -> Any:
    if device.type == "cuda":
        return torch.cuda
    if device.type == "npu":
        import torch_npu  # noqa: F401  (registers torch.npu)

        return torch.npu
    raise ValueError(f"no accelerator runtime for device type {device.type!r}")


def synchronize(device: torch.device) -> None:
    if device.type in ACCELERATORS:
        _device_module(device).synchronize(device)


def empty_cache(device: torch.device) -> None:
    if device.type in ACCELERATORS:
        _device_module(device).empty_cache()


def make_events(device: torch.device) -> tuple[Any, Any]:
    """A (start, end) pair of timing events for an accelerator device."""
    module = _device_module(device)
    return module.Event(enable_timing=True), module.Event(enable_timing=True)


def tree_to_device(obj: Any, device: torch.device) -> Any:
    """Move every tensor inside nested tuples/lists/dicts to `device`."""
    if isinstance(obj, torch.Tensor):
        return obj.to(device, non_blocking=False)
    if isinstance(obj, tuple):
        return type(obj)(tree_to_device(x, device) for x in obj)  # namedtuple-safe
    if isinstance(obj, list):
        return [tree_to_device(x, device) for x in obj]
    if isinstance(obj, Mapping):
        return {k: tree_to_device(v, device) for k, v in obj.items()}
    return obj


def _unlimited_recompile_patch() -> AbstractContextManager[None]:
    """Temporarily raise both limits, accepting their old and new names."""
    overrides: dict[str, int] = {}
    for current, legacy in (
        ("recompile_limit", "cache_size_limit"),
        ("accumulated_recompile_limit", "accumulated_cache_size_limit"),
    ):
        name = current if hasattr(dynamo_config, current) else legacy
        overrides[name] = _UNLIMITED_RECOMPILES
    return dynamo_config.patch(overrides)


def _compile_for_device(
    fn: Callable[..., Any], device: torch.device
) -> Callable[..., Any]:
    """Use default TorchAir settings on NPU and Inductor on other devices."""
    if device.type == "npu":
        try:
            import torchair
        except ImportError as error:
            raise RuntimeError(
                "Compiled NPU measurements require TorchAir bundled with torch_npu"
            ) from error
        return torch.compile(fn, backend=torchair.get_npu_backend())
    return torch.compile(fn)


@torch.inference_mode()
def measure_module_latency(
    target: nn.Module | Callable[..., Any],
    input_args: Any,
    device: torch.device,
    input_kwargs: dict[str, Any] | None = None,
    repetitions: int = 20,
    warmup: int = 20,
    compile: bool = True,
) -> LatencyStats:
    """Measure the inference latency of a module or callable.

    If `target` is an `nn.Module` it is moved to `device` and set to
    `.eval()`. A plain callable (for example a closure wrapping preprocessing,
    a module and postprocessing) must already handle device placement and eval
    mode for anything it wraps. With `compile=True`, three untimed forwards
    prepare the target under raised recompile limits. Warmup and timing then
    restore the previous limits, allowing PyTorch's native eager fallback when
    those limits are reached. `compile=False` measures eager execution directly.
    Compilation uses default Inductor settings on CPU/CUDA and default TorchAir
    settings on NPU. Missing TorchAir raises an error.

    Args:
        target: Module or callable invoked with `input_args`/`input_kwargs`
            on every timed iteration.
        input_args: Positional inputs (a tensor, or a tuple/list of arguments).
        device: Device to measure on (`cpu`, `cuda:N` or `npu:N`).
        input_kwargs: Keyword inputs.
        repetitions: Number of timed calls.
        warmup: Untimed calls after compilation preparation, before timing.
        compile: Whether to measure with `torch.compile`.

    Returns:
        `LatencyStats` with median/mean/std/p90/p99/min/max and the sorted
        samples in milliseconds. Report the statistic the requirement names and
        store `samples_ms` beside `metrics.json` as evidence.
    """
    if repetitions < 1:
        raise ValueError("repetitions must be >= 1")
    if warmup < 0:
        raise ValueError("warmup must be >= 0")
    if input_kwargs is None:
        input_kwargs = {}

    if isinstance(target, nn.Module):
        target.eval().to(device)
    forward_fn: Callable[..., Any] = target
    input_args = tree_to_device(input_args, device)
    input_kwargs = tree_to_device(input_kwargs, device)
    if not isinstance(input_args, (tuple, list)):
        input_args = (input_args,)

    empty_cache(device)

    if compile:
        # Limits are checked during execution, not when torch.compile wraps the
        # target. Raise them only for preparation and restore them before warmup.
        with _unlimited_recompile_patch():
            forward_fn = _compile_for_device(forward_fn, device)
            for _ in range(_COMPILE_ITERS):
                forward_fn(*input_args, **input_kwargs)
            synchronize(device)

    accelerated = device.type in ACCELERATORS
    # Pre-allocate events to keep allocation out of the timed loop.
    events = [make_events(device) for _ in range(repetitions)] if accelerated else []

    gc.collect()
    gc_was_enabled = gc.isenabled()
    gc.disable()
    try:
        for _ in range(warmup):
            forward_fn(*input_args, **input_kwargs)
        if accelerated:
            synchronize(device)
            for starter, ender in events:
                starter.record()
                forward_fn(*input_args, **input_kwargs)
                ender.record()
            synchronize(device)
            times = [starter.elapsed_time(ender) for starter, ender in events]
        else:
            times = []
            for _ in range(repetitions):
                t0 = time.perf_counter()
                forward_fn(*input_args, **input_kwargs)
                times.append((time.perf_counter() - t0) * 1000.0)
    finally:
        if gc_was_enabled:
            gc.enable()

    return LatencyStats.from_samples(times)


if __name__ == "__main__":
    # Smoke test on CPU: a tiny model, eager mode, few repetitions.
    torch.manual_seed(0)
    model = nn.Sequential(nn.Linear(64, 128), nn.ReLU(), nn.Linear(128, 10))
    stats = measure_module_latency(
        model,
        torch.randn(8, 64),
        torch.device("cpu"),
        repetitions=10,
        warmup=3,
        compile=False,
    )
    assert len(stats.samples_ms) == 10 and stats.median_ms > 0
    print(stats.summary())
