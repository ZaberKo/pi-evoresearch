# Optimize JAX model training

Prepare an existing Python/JAX training project so research can improve its task quality by changing the model architecture, data processing and training hyperparameters. Read the actual metrics, entry points and evaluation conditions from the project; the examples here are illustrations. This domain targets one NVIDIA GPU per run.

## Supporting files

- [`tools/latency.py`](tools/latency.py): a self-contained JAX latency helper, depending only on JAX and the Python standard library. Copy it unchanged into the project's fixed evaluation code and adapt the call site using its docstring and self-check example. Run `python latency.py` on the assigned NVIDIA GPU, or `python latency.py --cpu` for a functional check; CPU results do not establish GPU latency.
- [`AGENTS.template.md`](AGENTS.template.md): Python and JAX coding rules. Copy the applicable rules to the root `AGENTS.md` if none exists; otherwise merge them without removing the project's instructions. Reference the resulting `AGENTS.md` from `research.md`.

## Prepare the project for evaluation

### Evaluation interface

Separate editable model construction, transforms, training and hyperparameters from fixed dataset splits, scoring and metric writing. Reuse the project's model library, optimizer and checkpoint format rather than introducing a new training stack. The typical stages are build data and model, train, select a checkpoint by the existing validation rule, restore its inference parameters and state, score the fixed evaluation set, and write `metrics.json`. Keep the fixed evaluation script free of hard-coded model shapes so permitted architecture and representation changes pass through it. Also support evaluating a saved checkpoint without retraining.

Build the predictor through the model library's inference API, with dropout disabled and checkpoint state unchanged. For the latency helper, expose a callable taking parameter/state arrays and model inputs; keep model configuration static. Adapt stateful model objects at the call site rather than replacing the project's training stack.

Write and commit a launch script beside the evaluation script. The Worker passes one assigned GPU and the allocated run directory without editing the launcher between repetitions. For example:

```sh
#!/usr/bin/env bash
set -euo pipefail
export CUDA_VISIBLE_DEVICES="$1"
# Preparation sets shared CPU thread limits here when needed.
python evoresearch_eval.py --output-dir "$2"
```

Save the selected checkpoint, model configuration, training curves and raw measurements under `--output-dir`. Print concise epoch/evaluation progress, stage changes and final metrics; save detailed curves to files. Exit nonzero if the loss becomes non-finite.

### Latency measurement

Apply this section only when the user requests latency measurement; otherwise omit latency setup, measurements and rules from the prepared project. Include the measurement in each formal evaluation before writing metrics. Confirm the statistic (for example median or p95), any acceptance limit, GPU class, precision and representative external input. Use inference batch size **1** unless the task explicitly specifies another size; training and scoring batches may differ. Fix the external input and task-level output across candidates, while allowing internal representations and shapes to change as the task permits. If the requirement is forward-only, keep that boundary and record pipeline latency separately when useful.

Use the same inference path and precision policy as scoring. Synchronize outstanding training/evaluation outputs before timing and run no competing work on the GPU. The helper implements this measurement sequence:

1. Place all dynamic arguments, including checkpoint parameters, on the selected GPU and wait for their transfers outside timing.
2. With the default `jit=True`, wrap the predictor once with `jax.jit`; execute once and wait for tracing, compilation and the first execution to finish. Errors propagate without automatic fallback.
3. Run untimed warmup calls at the exact measurement shapes/dtypes, synchronizing each output. With `jit=True`, use `jax.no_tracing(True)` throughout warmup and timing so any need for new JIT tracing is an error.
4. Time each subsequent call with the host monotonic clock `time.perf_counter_ns()`, waiting on **all array leaves** of its output pytree via `jax.block_until_ready()` before stopping the timer. Calls are sequential, not an asynchronously queued throughput loop.
5. Return sorted millisecond samples and statistics. Garbage collection is disabled during warmup/timing and its previous setting is restored afterward.

This is host-observed inference-call latency: it includes Python dispatch, GPU execution, synchronization and any preprocessing, transfers or postprocessing performed inside the predictor. The helper's initial input placement, first execution and warmup are outside timing; it adds no device-to-host output copy. For an end-to-end requirement, include the required loading, preprocessing and transfers in the measured path.

`measure_function_latency(..., jit=True)` returns `LatencyStats`; save `to_dict()` with its sorted `samples_ms` and print `summary()`. If the outer JIT is unsuitable, preparation can select `jit=False`: the predictor runs directly without `jax.no_tracing`, while internal JIT wrappers remain active. Keep that choice fixed for baseline and Worker measurements. The helper defaults to the first visible GPU, with no CPU fallback; it reuses its inputs, so the predictor must not donate their buffers.

Validate the input's batch dimensions at the call site; the helper does not infer or reshape them. Record hardware and dependency identifiers, input shapes/dtypes, batch size, precision, JIT mode, repetitions and warmup beside the samples. Median uses the ordinary sample median; tail percentiles use nearest rank. The default twenty samples are a functional starting point, not a reliable tail estimate; choose a larger fixed sample count for tail-based acceptance. Prepare and measure each required input shape separately, using the task's fixed aggregation rule.

Verify that scoring and timing predictors agree and the timing input uses the agreed inference batch size independently of training batch size. An above-limit result must remain a valid measurement rather than a failed run. Run the helper self-check in the project's environment and a GPU measurement on the intended device class.

### Verification

Compare the prepared evaluation script with the original on one checkpoint and a small input set. Verify that repeated inference leaves checkpoint state unchanged. Run the training-to-evaluation path once with a small configuration and try a permitted architecture/input-shape change without editing the fixed evaluation script.

## Define objectives and observations

Use the project's task-quality metric and direction as the primary objective; use separate quality objectives when requirements are distinct. Useful observations include parameter count, inference memory and training time, according to the task's needs.

Treat a user-specified latency limit as an acceptance requirement when the goal is highest quality within that limit; make latency a primary objective only when the user wants a quality/latency tradeoff. Exceeding the limit remains a valid measurement. Tail percentiles can be useful observations; keep compilation time separate from steady-state inference latency.

## Define the modification scope

- Model architecture: construction and JAX forward code, including adapters for changed input or output shapes.
- Data processing: augmentation, preprocessing and representation (resolution, sequence length, channels) with the model adaptations they require; raw examples, split membership and label meaning stay fixed.
- Training hyperparameters, including the training budget (epochs or steps), batch size, optimizer, schedule and regularization, within the task's runtime constraints.
- Fixed: dataset splits, scoring, target and checkpoint-selection rules, evaluation precision policy, metric writing and the timing protocol and workload. Preparation may refactor these to establish the boundary.

Changes use JAX Python APIs, existing operators and the project's model library. Standard `jax.jit`, `grad`, `vmap` and built-in XLA compilation are allowed. Custom low-level kernels or compiled extensions (including Pallas, Triton, CUDA/C++/PTX and FFI) are outside this domain's scope, as are dependency edits or monkey patches. Carry the agreed scope into the task files.

## Guide proposal development

The following captures this domain's approach to proposal development. Carry it into the task's `Proposal strategy`, adapting to the project. The specific analysis methods and candidate ideas are the Researcher's. Develop a testable hypothesis before committing resources to a training run.

**Analysis and probing:**

- Start by analyzing the project: architecture, tensor shapes, training curves, failure cases and relevant performance bottlenecks. Read the relevant papers or reference implementations and check that a mechanism applies here before proposing it. Keep profiling separate from scored measurements.
- Quantitative probing of model internals—weight and activation statistics, gradient norms, effective ranks, activation distributions, loss-landscape curvature, attention or gate patterns—serves both discovery and verification. Use it to form new hypotheses from existing checkpoints as well as to check whether a past hypothesis held.

**Learning from results:**

- Before building on a Worker's result, check whether its hypothesis actually held. Look at the training curve, per-class or per-case errors, and the checkpoint itself.
  - If the predicted mechanism is visible and plausible alternative explanations have been checked, the result supports the direction.
  - If the gain has another explanation—such as a longer effective schedule or a changed precision policy—do not build on the original hypothesis. Write down the real explanation and propose from it.

**Proposal discipline:**

- A proposal contains: which completed model it starts from; the single change to make; the hypothesis (why this change should improve the task's objectives within its constraints); what could make the hypothesis fail; and which result would confirm or refute it. Combine several changes only when they depend on each other.
- Prefer reasoning about mechanisms to sweeps; but when theory does not predict which direction to move a parameter, proposing controlled experiments in both directions builds understanding that reasoning alone cannot supply.
- Explore broadly at first with a few proposals in different well-founded directions. Once results arrive, invest in directions supported by the measurements and analysis, and drop those the evidence contradicts.

The checks above need project knowledge: state in the task where a run leaves its curves, error breakdowns and checkpoint, and how to load the checkpoint for analysis.

## Devices and environment

Use the project's dependency environment. For a fresh NVIDIA environment, choose `uv pip install 'jax[cuda12]'` or `uv pip install 'jax[cuda13]'` according to the driver, GPU and project dependencies. With pip-provided CUDA libraries, check that `LD_LIBRARY_PATH` does not override them. Keep runtime, precision and allocator settings consistent across comparisons.

Before a run, check `nvidia-smi --query-gpu=index,memory.used,utilization.gpu --format=csv` and expose one idle GPU with `CUDA_VISIBLE_DEVICES=<assigned-index-or-UUID>` before Python starts. Record the inventory and Researcher assignment policy in the task; visibility alone does not reserve a GPU. Compare latency within the same GPU class.

JAX's default allocator preallocates a GPU memory pool; `nvidia-smi` usage is not the model's peak live memory. If TensorFlow is used only for data loading, disable its GPU access before its runtime initializes so it does not compete with JAX.

Read the CPU core count with `nproc` and divide the available CPU budget among concurrent experiments. Preparation sets appropriate `OMP_NUM_THREADS`, `MKL_NUM_THREADS`, `OPENBLAS_NUM_THREADS` and data-loader worker counts before Python starts when those libraries are used. These variables do not constitute a universal JAX/XLA CPU-thread limit. Document the actual device inventory, assignment policy, environment setup and computed CPU limits in the task.
