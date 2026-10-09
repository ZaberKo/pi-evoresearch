# Project instructions

Coding rules for this JAX training project. Follow them when editing candidate code.

## Python rules

Use the project's supported Python version and dependency environment. Do not use `from __future__ import annotations`. Use Google-style docstrings and single backticks for inline code references; avoid repeating type information already present in signatures. Use built-in generic types and `X | None` annotations. Do not hide circular imports behind `TYPE_CHECKING`; resolve the dependency instead.

## JAX on NVIDIA GPU

- Run each formal experiment on exactly one assigned, idle NVIDIA GPU. Set `CUDA_VISIBLE_DEVICES` before importing JAX or initializing any accelerator runtime. Use the single visible GPU, not its original host index inside the process. Do not silently fall back to CPU.
- Keep transformed functions pure: pass parameters, model state and PRNG keys explicitly; return updated training state. Do not mutate Python objects, consume Python/NumPy randomness, or perform file I/O inside `jit`/`grad`/`vmap` functions.
- Build and reuse JIT functions outside training and evaluation loops. Keep shapes, dtypes and static configuration stable within each measurement workload. Do not create a fresh JIT wrapper on every step.
- Inference must use the selected checkpoint with frozen state, disabled dropout and inference-mode normalization. Capture static model configuration in the predictor; pass parameter and state arrays as dynamic arguments so XLA does not treat the checkpoint as embedded constants. Follow the project's existing model library API; JAX itself has no universal `.eval()` method.
- Use explicit PRNG keys and split them for independent stochastic operations. Preserve the task's seed and data-split policy. Do not reuse training augmentation or dropout behavior for deterministic evaluation unless the task explicitly requires it.
- Preserve the fixed evaluator's input workload, dtype and matrix-multiplication precision policy. Latency defaults to batch size 1 regardless of the training batch size. Do not change global precision, XLA flags or allocator settings to alter the comparison conditions.
- JAX dispatch and `device_put` are asynchronous. Use `jax.block_until_ready()` on the complete output pytree when a completed result is required, including timing and stage boundaries. Do not use PyTorch/CuPy events as a substitute for synchronizing JAX execution.
- Reuse the project's fixed latency helper. Do not modify the timing protocol, include compilation in its samples, or donate buffers that it reuses across iterations. Keep scoring and latency inference consistent.

Use JAX's Python APIs and existing operators. Do not implement custom kernels with Pallas, Triton, CUDA/C++/PTX or FFI, and do not patch dependencies. Standard JAX/XLA compilation is allowed.
