# Project instructions

Coding rules for this PyTorch training project. Follow them when editing candidate code.

## Python Rules

Ignore purely cosmetic formatting issues (such as indentation) that do not affect code logic or execution.

Use the project's supported Python environment. Do not use `from __future__ import annotations`.

Docstrings: Use Google-style docstrings. Use single backticks for inline code references (e.g. `block_choices`), not Sphinx-style double backticks (e.g. ``block_choices``). Avoid duplicating type information in docstrings if type hints are present in the signature.

Type Hints: Use PEP 585 built-in generics (`list[int]`, not `List[int]`) and PEP 604 union syntax (`X | None`, not `Optional[X]`).

Do not use `TYPE_CHECKING` to hide imports and paper over circular references. Break the cycle (move shared types, invert a dependency, or merge modules) so every import is a real runtime import.

## Huawei Ascend NPU Compatibility

PyTorch training and evaluation code must also run on Huawei Ascend NPU (`device.type == "npu"`). Apply these patterns when writing or editing device selection, AMP, optimizers, gradient clipping, distributed all-reduce, seeding, cache, sync or timing.

Import `torch_npu` only to register `torch.npu` or to call a `torch_npu.*` API. After that, dispatch on `device.type`. Do not probe `hasattr(torch, "npu")` or `torch.npu.is_available()` without importing `torch_npu` first: those checks are false until the plugin is loaded.

The project's latency helper (copied during preparation) already implements `synchronize`, `empty_cache` and `make_events` for latency measurement. Reuse that module there; use the examples below in training or other evaluation code.

### Device and distributed

- CLI `--device` choices must include `"npu"` (for example `["auto", "cuda", "npu", "cpu"]`).
- Resolve the device from the requested string and actual availability. Bind a type-only value such as `"npu"` to `local_rank` so each process owns one device.

```python
import importlib.util

import torch


def is_npu_available() -> bool:
    if importlib.util.find_spec("torch_npu") is None:
        return False
    import torch_npu  # noqa: F401  registers torch.npu

    return hasattr(torch, "npu") and torch.npu.is_available()


def resolve_device(device_arg: str = "auto", local_rank: int = 0) -> torch.device:
    if device_arg and device_arg != "auto":
        parsed = torch.device(device_arg)
        if parsed.index is None and parsed.type in ("cuda", "npu"):
            return torch.device(parsed.type, local_rank)
        return parsed
    if torch.cuda.is_available():
        return torch.device(f"cuda:{local_rank}")
    if is_npu_available():
        return torch.device(f"npu:{local_rank}")
    return torch.device("cpu")
```

- Restrict visible NPUs with `ASCEND_RT_VISIBLE_DEVICES` (CUDA: `CUDA_VISIBLE_DEVICES`). Set the variable before any accelerator runtime init: before `set_device`, device-count queries, or tensor ops on that device. Do not hardcode device indices.

```python
import os


def isolate_device(index: int, env_var: str) -> None:
    current = os.environ.get(env_var)
    if current is not None:
        os.environ[env_var] = current.split(",")[index]
    else:
        os.environ[env_var] = str(index)


# Call before importing torch_npu or touching the accelerator, e.g.
# isolate_device(index, "ASCEND_RT_VISIBLE_DEVICES")
```

- NPU distributed training uses HCCL. Do not hardcode `"nccl"`.

```python
def distributed_backend(device: torch.device) -> str:
    if device.type == "cuda":
        return "nccl"
    if device.type == "npu":
        return "hccl"
    return "gloo"
```

- HCCL all-reduce tensors must be `float32`.

```python
data = torch.tensor([total, count], device=device, dtype=torch.float32)
dist.all_reduce(data, op=dist.ReduceOp.SUM)
```

- Cache, sync, timing, seed and device bind: dispatch on `device.type`.

```python
def set_device(device: torch.device) -> None:
    if device.type == "cuda":
        torch.cuda.set_device(device)
    elif device.type == "npu":
        import torch_npu  # noqa: F401

        torch.npu.set_device(device)


def torch_manual_seed(seed: int) -> None:
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed(seed)
    if is_npu_available():
        torch.npu.manual_seed(seed)


def synchronize(device: torch.device) -> None:
    if device.type == "cuda":
        torch.cuda.synchronize(device)
    elif device.type == "npu":
        torch.npu.synchronize()


def empty_cache(device: torch.device) -> None:
    if device.type == "cuda":
        torch.cuda.empty_cache()
    elif device.type == "npu":
        torch.npu.empty_cache()


def make_events(device: torch.device):
    if device.type == "cuda":
        module = torch.cuda
    elif device.type == "npu":
        import torch_npu  # noqa: F401

        module = torch.npu
    else:
        raise RuntimeError(f"{device.type} does not support device-side event timing")
    return module.Event(enable_timing=True), module.Event(enable_timing=True)
```

### AMP

Ascend's GradScaler is unusable here, so NPU AMP does not use loss scaling. It uses bf16 autocast instead, which has the same dynamic range as fp32 and does not underflow the way fp16 would.

Because the scaler is always off on NPU, `scaler.is_enabled()` is `False` even when the user asked for AMP. Do not write `autocast(..., enabled=scaler.is_enabled())`; that silently disables NPU autocast. Pass the user's AMP flag directly.

```python
from contextlib import nullcontext

import torch


def autocast(device: torch.device, enabled: bool, dtype: torch.dtype | None = None):
    if not enabled or device.type == "cpu":
        return nullcontext()
    if device.type == "npu":
        import torch_npu.npu.amp as amp

        try:
            return amp.autocast(dtype=torch.bfloat16)
        except TypeError:
            return amp.autocast()
    return torch.amp.autocast(device_type=device.type, dtype=dtype, enabled=True)


def grad_scaler(device: torch.device, enabled: bool):
    if device.type == "npu":
        return torch.amp.GradScaler("cpu", enabled=False)
    scaler_device = "cuda" if device.type == "cuda" else "cpu"
    return torch.amp.GradScaler(scaler_device, enabled=enabled and device.type == "cuda")


with autocast(device, enabled=args.amp):
    loss = criterion(model(inputs), targets)
if scaler.is_enabled():
    scaler.scale(loss).backward()
    scaler.step(optimizer)
    scaler.update()
else:
    loss.backward()
    optimizer.step()
```

### Disable `foreach`

Huawei Ascend NPU does not support PyTorch's `foreach`-based multi-tensor optimization. When the resolved device type is `"npu"`, pass `foreach=False` to both optimizer constructors and gradient clipping utilities. Determine `is_npu` once after device resolution and reuse it:

```python
is_npu = device.type == "npu"

# Optimizer constructor
optimizer = optim.AdamW(model.parameters(), ..., foreach=False if is_npu else None)

# Gradient clipping utility
torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm, foreach=False if is_npu else None)
```

### Dtype

Do not use `float64` on NPU. Keep tensors `float32` / `bfloat16` / `float16`.
