# Optimize a JAX model under an inference-latency limit

Prepare an existing Python/JAX training project so research can improve its task quality while keeping inference latency within the user's limit. Candidates may change the model architecture, data processing and training hyperparameters. Read the actual metrics, entry points and evaluation conditions from the project; the examples here are illustrations. This domain targets one NVIDIA GPU per run, with inference batch size **1** by default.

## Supporting files

- [`tools/latency.py`](tools/latency.py): a self-contained JAX latency helper. Copy it unchanged into the project's fixed evaluation code and adapt the call site. It depends only on JAX and the Python standard library. Run `python latency.py` on the assigned NVIDIA GPU, or `python latency.py --cpu` for a functional check without a GPU; CPU results do not establish GPU latency.
- [`AGENTS.template.md`](AGENTS.template.md): Python and JAX coding rules. Copy it to the root `AGENTS.md` if none exists; otherwise merge the applicable rules without removing the project's instructions. Reference the resulting `AGENTS.md` from `research.md`.

## Prepare the project for evaluation

### Evaluation interface

Separate editable model construction, transforms, training and hyperparameters from fixed dataset splits, scoring, timing and metric writing. Reuse the project's model library, optimizer and checkpoint format rather than introducing a new training stack. The typical stages are build data and model, train, select a checkpoint by the existing validation rule, restore its inference parameters and state, score the fixed evaluation set, measure latency, and write `metrics.json`. Also support evaluating a saved checkpoint without retraining.

Inference must disable dropout and state updates and use the checkpoint's normalization statistics. JAX has no framework-wide eval mode: build a pure predictor using the project's existing API. Pass parameters and state as dynamic array pytrees, with static model configuration captured by the callable. Keep scoring and latency on the same inference path and precision policy. Synchronize outstanding training/evaluation outputs before entering the timing stage; run no competing work on the GPU.

Write and commit a launch script beside the evaluator. The Worker passes one assigned GPU and the allocated run directory without editing the launcher between repetitions. For example:

```sh
#!/usr/bin/env bash
set -euo pipefail
export CUDA_VISIBLE_DEVICES="$1"
# Preparation sets shared CPU thread limits here when needed.
python evoresearch_eval.py --output-dir "$2"
```

At evaluator startup, require `len(jax.devices("gpu")) == 1`; fail if the selected GPU backend is unavailable. Set visibility before importing JAX. Preserve all run outputs under `--output-dir`: metrics, logs, selected checkpoint and model configuration, training curves, and raw latency samples with measurement settings. Log one line per epoch/evaluation interval, one per stage, and a final metrics line. Exit nonzero if the loss becomes non-finite.

### Latency measurement

Confirm the user's limit and statistic (for example median or p95), GPU class, precision and representative external input. Use **bs=1** unless the task explicitly specifies another inference batch size; training and scoring batches may differ. Fix the external input and task-level output across candidates, while allowing internal representations and shapes to change as the task permits. If the requirement is forward-only, keep that boundary and record pipeline latency separately when useful.

The helper implements JAX's [benchmarking guidance](https://docs.jax.dev/en/latest/201/profiling.html#benchmarking-jax-code):

1. Place all dynamic arguments, including checkpoint parameters, on the selected GPU and wait for their transfers outside timing.
2. Wrap the predictor once with `jax.jit`; execute once and wait for its output to finish tracing, compilation and the first execution. Compilation failures are errors, with no eager fallback.
3. Run untimed warmup calls at the exact measurement shapes/dtypes, synchronizing each output.
4. Time each subsequent call with a host monotonic clock, waiting on **all array leaves** of its output pytree via [`jax.block_until_ready`](https://docs.jax.dev/en/latest/_autosummary/jax.block_until_ready.html) before stopping the timer. Calls are sequential, not an asynchronously queued throughput loop.
5. Return sorted millisecond samples and statistics. Garbage collection is disabled during warmup/timing and its previous setting is restored afterward.

This is host-observed inference-call latency: Python dispatch, GPU execution and synchronization are included; initial host-to-device transfers, compilation, data loading and device-to-host output copies are excluded. GPU preprocessing/postprocessing inside the predictor is included. It is not CUDA-event kernel-only timing and is not directly comparable to the PyTorch helper's device-event samples. If the deployment limit includes host preprocessing or transfers, preparation must establish a fixed end-to-end timer around those stages as well; do not label this helper's samples as that metric.

`measure_function_latency(target, input_args, device=None, input_kwargs=None, repetitions=20, warmup=20)` returns `LatencyStats`, preserving `to_dict()`, `summary()` and `samples_ms` from the PyTorch example. The default device is the first visible GPU; no CPU fallback occurs. Parameters/state and model inputs can be nested pytrees, and output arrays can be nested too. Bind static flags such as `training=False` in the predictor; do not pass strings or model objects as dynamic inputs, embed checkpoint weights as constants, or donate buffers reused by the benchmark.

Illustrative call site, using the project's existing model API:

```python
import json
from pathlib import Path

import jax

from latency import measure_function_latency


def predict(variables, inputs):
    # Adapt only this model call to the project's inference API.
    return model.apply(variables, inputs, training=False)


# Restore variables from the checkpoint; obtain one representative fixed input.
# Construct a batch of size 1 in the project's expected layout and dtype.
assert representative_batch.shape[0] == 1
stats = measure_function_latency(
    predict, (variables, representative_batch), jax.devices("gpu")[0]
)
Path(output_dir, "latency.json").write_text(
    json.dumps(stats.to_dict(), indent=2), encoding="utf-8"
)
print(stats.summary())
```

The helper does not infer batch axes or reshape inputs. If the project uses a structured input, validate its batch dimensions in the fixed call site. Record GPU model, JAX/jaxlib versions, input shapes/dtypes, inference batch size, precision policy, repetitions and warmup beside the samples. Median is the ordinary sample median; p90/p95/p99 use nearest rank. Twenty repetitions are the example default; agree on a larger fixed sample count when a tail percentile determines acceptance. Measure each required input shape separately after its own JIT/warmup, using the task's fixed aggregation rule.

### Verification

Compare the prepared evaluator with the original on one checkpoint and a small input set. Verify that scoring and timing predictors agree, repeated inference leaves checkpoint state unchanged, and the bs=1 timing input is independent of training batch size. Run the training-to-evaluation path once with a small configuration and try a permitted architecture/input-shape change without editing the fixed evaluator. Verify that an above-limit candidate remains a valid measurement rather than a failed run. Run the helper self-check in the project's environment and a GPU measurement on the intended device class.

## Define objectives and observations

Use the project's task-quality metric and direction as the primary objective; use separate quality objectives when requirements are distinct. Measure latency every run and treat it as an acceptance limit when the goal is highest quality within that limit. Make latency a primary objective only when the user wants a quality/latency tradeoff. Exceeding the limit remains valid evidence. Useful observations include latency tail percentiles, parameter count, inference memory and training time; keep compilation time separate from steady-state inference latency.

## Define the modification scope

- Editable: model architecture and its JAX forward code; augmentation, preprocessing and representation with required model adaptations; training hyperparameters, batch size, optimizer, schedule, regularization and training budget within the task's runtime constraints.
- Fixed: raw data, splits, label meaning, scoring and checkpoint-selection rules, external timing workload and inference batch size, precision policy, copied timing module and metric writing. Preparation may refactor these to establish the boundary.

Changes use JAX Python APIs, existing operators and the project's model library. Standard `jax.jit`, `grad`, `vmap` and built-in XLA compilation are allowed. Custom low-level kernels or compiled extensions (including Pallas, Triton, CUDA/C++/PTX and FFI) are outside this domain's scope, as are dependency edits or monkey patches. Carry the agreed scope into the task files.

## Guide proposal development

Carry these methods into the task's proposal strategy, adapting to the project's evidence:

- Study architecture, shapes, training curves, failure cases and latency bottlenecks before proposing changes. Read relevant papers and check that their mechanism applies to this model and budget. Profile the compiled inference path using JAX's profiler or NVIDIA tools separately from scored latency measurements.
- Probe saved checkpoints: weight/activation statistics, gradient norms, effective ranks or attention/gating patterns can reveal mechanisms and test earlier hypotheses. State where runs save curves, error breakdowns and checkpoints, and how to restore their parameters, model state and configuration.
- State the completed model to build on, one proposed change, why it should improve quality within the latency limit, what could falsify it, and the confirming/refuting evidence. Combine changes only when they depend on one another.
- Before building on a result, check that the predicted mechanism held. Distinguish architectural gains from changed precision, schedules, data processing or measurement conditions. Record the actual explanation when it differs from the hypothesis.
- Explore a few well-founded directions first; deepen those supported by results and drop those contradicted by evidence. Where theory cannot predict a parameter's direction, use controlled experiments in both directions instead of assuming one.

## Devices and environment

Only NVIDIA GPU is considered. Use the project's dependency environment and the official [JAX installation guide](https://docs.jax.dev/en/latest/installation.html#nvidia-gpu). For a fresh environment, the recommended pip-provided CUDA installation can be expressed as `uv pip install 'jax[cuda13]'`; select the supported CUDA variant for the actual driver/GPU and preserve a consistent environment across runs. Do not mix arbitrary system CUDA libraries into the pip-provided runtime or add speculative XLA flags.

Before a run, check `nvidia-smi --query-gpu=index,memory.used,utilization.gpu --format=csv` and use **one idle GPU only**, exposed with `CUDA_VISIBLE_DEVICES=<assigned-index-or-UUID>` before Python starts. Coordinate assignments in Researcher instructions so concurrent Workers cannot select the same GPU; visibility alone does not reserve it. Inside the process use the single visible GPU. Compare latency only within the same GPU class and fixed runtime/precision settings.

JAX normally [preallocates a GPU memory pool](https://docs.jax.dev/en/latest/gpu_memory_allocation.html). Keep the allocator policy fixed; do not add a per-sample cache-clearing step or interpret reserved memory reported by `nvidia-smi` as the model's peak live memory. If the data pipeline uses TensorFlow only for loading, disable its GPU visibility before its runtime initializes so it does not compete with JAX.

Read the CPU core count with `nproc` and divide the available CPU budget among concurrent experiments. Preparation sets appropriate `OMP_NUM_THREADS`, `MKL_NUM_THREADS`, `OPENBLAS_NUM_THREADS` and data-loader worker counts before Python starts when those libraries are used. These variables do not constitute a universal JAX/XLA CPU-thread limit. Document the actual device inventory, assignment policy, environment setup and computed CPU limits in the task.
