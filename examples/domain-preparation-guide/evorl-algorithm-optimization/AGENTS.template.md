# Project instructions

Coding rules for this project built on EvoRL. Follow them when editing candidate code.

## Python rules

- **Formatting:** Ignore purely cosmetic formatting issues (such as indentation) that do not affect code logic or execution.
- **Environment:** Use the project's supported Python version and dependency environment. Do not use `from __future__ import annotations`.
- **Docstrings:** Use Google-style docstrings. Use single backticks for inline code references (e.g. `num_envs`), not Sphinx-style double backticks. Avoid duplicating type information in docstrings if type hints are present in the signature.
- **Type hints:** Use PEP 585 built-in generics (`list[int]`, not `List[int]`) and PEP 604 union syntax (`X | None`, not `Optional[X]`).
- **Imports:** Do not use `TYPE_CHECKING` to hide imports and paper over circular references. Break the cycle (move shared types, invert a dependency, or merge modules) so every import is a real runtime import.

## JAX on NVIDIA GPU

- **Devices:** Set `CUDA_VISIBLE_DEVICES` before importing JAX. Inside the process, use the visible GPU's local index rather than its original host index; do not silently fall back to CPU.
- **Randomness:** Use typed keys from `jax.random.key(seed)` and `jax.random.split` for independent random operations; never reuse a consumed key.
- **JIT:** Reuse JIT functions rather than recreating them inside loops. Keep configuration static and pass state arrays as dynamic inputs; changing shapes, dtypes or static arguments can trigger retracing.
- **Synchronization:** JAX dispatch is asynchronous. Use `jax.block_until_ready()` on the complete output pytree before measuring completed work.

## EvoRL conventions

- **Algorithm structure:** An algorithm is an `agent` config, a `Workflow` and an `Agent`. The `Agent` defines training actions, evaluation actions and losses; the `Workflow` builds its components from the config, runs one training iteration in `step` and the training loop with evaluation, recording and checkpoints in `learn`. Build a new algorithm by subclassing the closest workflow and agent and overriding what changes; copy and adapt EvoRL code only when the change cuts across its structure.
- **Configuration:** Read hyperparameters from the workflow's config, and add new ones to the `agent` config rather than hard-coding them.
- **Functional state:** Classes such as `Workflow`, `Agent` and environments hold static configuration, set only during construction. Evolving data lives in `State`, `AgentState`, `EnvState` and other `PyTreeData` containers; update them with `replace` and return the new state.
- **Models:** `AgentState.model_state` holds the complete NNX graph state of the agent's networks, created in `Agent.init`. Follow the update sequence of EvoRL's workflows: losses take an `AgentState`, the workflow differentiates the selected parameters and saves the updated models with `nnx.unpack`; rollout and evaluation restore models with `Agent.get_models(..., copy=True)`.
- **Components:** Reuse EvoRL's environment creation, rollout, evaluators, replay buffers and metric containers rather than reimplementing them.
- **Metrics:** Count environment steps in `WorkflowMetric.sampled_timesteps`, and return diagnostics in the training metrics so `learn` records them. Keep the evaluation at the end of `learn` and its recording; the research evaluation takes each run's score from that record.
- **Dependency:** EvoRL is an installed dependency; do not edit or monkey-patch it. Implement modified components in the project's own modules.
