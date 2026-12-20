# Project instructions

Follow these rules when editing the PyTorch model, pruning policy or training code.

## Python rules

- Use the project's supported Python environment. Leave unrelated formatting alone.
- Use Google-style docstrings with single backticks for code references. Keep types in the signatures and describe behavior in the docstrings.
- Use built-in generics such as `list[int]` and union syntax such as `X | None`. Write annotations without `from __future__ import annotations`.
- Resolve circular imports by moving shared types or changing the dependency direction. Keep imports available at runtime instead of hiding the cycle behind `TYPE_CHECKING`.

## PyTorch devices and training

- Use the device assigned by the launcher. Set visibility before importing accelerator libraries or initializing a runtime. Inside a process, use the local index or distributed local rank.
- Use the project's device-aware helpers for binding, seeding, synchronization and AMP. Keep accelerator-specific calls behind a `device.type` check. Move the model and representative tensors to the intended device and dtype before graph capture.
- Reuse the project's gradient accumulation, clipping and scheduler step conventions when changing the loss or adding a training phase. Choose the distributed backend from the actual device.

## Huawei Ascend NPU

Apply this section when the task supports Ascend.

- Keep `npu` available in the device selector and use `ASCEND_RT_VISIBLE_DEVICES` for launcher isolation. Load `torch_npu` before accessing `torch.npu` if automatic registration is disabled, and import it when calling `torch_npu` APIs directly.
- Use HCCL for distributed NPU runs and float32 accumulators for metric reductions. Dispatch NPU binding, seeding, synchronization and cache operations through `torch.npu`.
- Use the project's verified TorchNPU AMP recipe. For an unscaled bf16 recipe, drive autocast from the AMP option and use `scaler.is_enabled()` only to choose how to backpropagate and update. A disabled scaler can coexist with enabled autocast.
- Pass `foreach=False` on NPU when configuring optimizers and gradient clipping. Use the project's supported float32, bfloat16 or float16 dtypes on the device.

## Structured pruning

- Keep pruning policy and custom operator rules in the project's own code. Use Kirigami's public APIs and preserve the task-facing input and output contract and protected widths specified in `research.md`.
- Capture the unwrapped model in the phase's mode. Rebuild graph-bound objects when structure or capture assumptions change. Recreate the optimizer and any dependent scheduler, AMP, EMA or distributed and compiled wrappers after applying a plan.
- Inspect the planned removals and validate the compact model on the task's input variants. Use the fixed evaluation script to measure the restored compact model's quality and latency.
- Load the distillation teacher as a separate instance from the source checkpoint, frozen in eval mode under `no_grad`. Keep the task loss in the student objective.
- Keep the evaluated compact checkpoint, compatible factory configuration and effective pruning settings in the run directory. Restore the checkpoint into its compatible skeleton before building inference wrappers.
