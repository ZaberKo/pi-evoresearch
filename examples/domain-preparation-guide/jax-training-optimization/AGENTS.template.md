# Project instructions

Coding rules for this JAX training project. Follow them when editing candidate code.

## Python rules

- **Formatting:** Ignore purely cosmetic formatting issues (such as indentation) that do not affect code logic or execution.
- **Environment:** Use the project's supported Python version and dependency environment. Do not use `from __future__ import annotations`.
- **Docstrings:** Use Google-style docstrings. Use single backticks for inline code references (e.g. `block_choices`), not Sphinx-style double backticks. Avoid duplicating type information in docstrings if type hints are present in the signature.
- **Type hints:** Use PEP 585 built-in generics (`list[int]`, not `List[int]`) and PEP 604 union syntax (`X | None`, not `Optional[X]`).
- **Imports:** Do not use `TYPE_CHECKING` to hide imports and paper over circular references. Break the cycle (move shared types, invert a dependency, or merge modules) so every import is a real runtime import.

## JAX on NVIDIA GPU

- **Devices:** Set `CUDA_VISIBLE_DEVICES` before importing JAX. Inside the process, use the visible GPU's local index rather than its original host index; do not silently fall back to CPU.
- **State and randomness:** Follow the model library's state-management API; do not rely on ordinary Python side effects inside JAX transformations. Use typed keys from `jax.random.key(seed)` and `jax.random.split` for independent random operations.
- **JIT:** Reuse JIT functions rather than recreating them inside loops. Keep model configuration static and pass parameter/state arrays as dynamic inputs; changing shapes, dtypes or static arguments can trigger retracing.
- **Inference:** Use the model library's inference mode with frozen state, checkpoint normalization statistics and dropout disabled.
- **Synchronization:** JAX dispatch and `device_put` are asynchronous. Use `jax.block_until_ready()` on the complete output pytree when measuring completed work. Do not donate input buffers that the latency helper reuses.
