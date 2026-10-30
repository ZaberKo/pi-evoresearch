# Optimize a PyTorch model under an inference-latency limit

Prepare an existing Python/PyTorch training project so that research can improve the model's task quality while keeping inference latency within a given limit, by changing the model architecture, data processing and training hyperparameters. Read the actual metrics, entry points and evaluation conditions from the project; the examples here are illustrations.

## Supporting files

- [`tools/latency.py`](tools/latency.py): the latency protocol as a self-contained module (`torch`; `torch_npu` and its bundled TorchAir backend on Ascend). Copy it unchanged into the project's fixed evaluation code and adapt the call site. `python latency.py` is a CPU self-check.
- [`tools/model_complexity.py`](tools/model_complexity.py): self-contained parameter, MAC and FLOP counting (`torch`, CPU/CUDA), including operator coverage diagnostics. Copy it into the fixed evaluation code when recording these observations. `python model_complexity.py` is a CPU self-check.
- [`AGENTS.template.md`](AGENTS.template.md): Python style and Huawei Ascend NPU coding rules. Copy it to the project's root `AGENTS.md` when the project has none. If `AGENTS.md` already exists, merge these sections into it without removing the project's own instructions. Reference the resulting `AGENTS.md` from `research.md`.

## Prepare the project for evaluation

### Evaluation interface

Separate what candidates change (model construction, data transforms, training code and hyperparameters) from what stays fixed (dataset splits, scoring, the timing workload, metric writing) so that a candidate cannot alter its own scorer. Reuse the project's components; the typical stages are build data, build model, train and return the checkpoint selected by the existing validation rule, build a predictor from that checkpoint, score it on the fixed evaluation set, time it, write `metrics.json`. Keep the fixed side free of hard-coded shapes so architecture and input changes pass through it, and support evaluating a saved checkpoint without retraining.

Write and commit a launch script beside the evaluator that preserves fixed settings and accepts device and output directory as arguments. The Worker passes the assigned device and allocated run directory in each recorded formal command, without editing or committing the launcher between repetitions:

```sh
export CUDA_VISIBLE_DEVICES="$1"
export OMP_NUM_THREADS=8 MKL_NUM_THREADS=8 OPENBLAS_NUM_THREADS=8
python evoresearch_eval.py --output-dir "$2"
```

The output directory `--output-dir` receives everything the run produces: `metrics.json`, logs, the selected checkpoint, the raw latency samples.

Console output: one line per epoch or evaluation interval (step, train loss, validation metric, learning rate, elapsed time), one line per stage, a final line with the metrics; curves go to a file in the output directory. Stop early with a nonzero exit when the loss becomes non-finite.

### Latency measurement

Get from the user or the deployment configuration: the limit, the statistic it refers to (median, p95, worst case), the device class, batch size, precision and representative input shapes. Check the device class against the deployment target; when only the training hardware is available, say so in the task and time there. Because candidates may change preprocessing and input shapes, define the timed path from a fixed external input to the task-level output; if the requirement is forward-only, keep that definition and report the pipeline latency as an observation.

[`tools/latency.py`](tools/latency.py) implements the protocol (eval mode, `inference_mode`, optional `torch.compile`, warmup, device events or host timer, synchronize, sorted samples). `measure_module_latency(target, input_args, device, repetitions=20, warmup=20, compile=True)` returns `LatencyStats` with median, mean, std, p90, p99, min, max and `samples_ms`; use `to_dict()` for evidence and `summary()` for the console line. Pass a callable wrapping the full path when the requirement covers preprocessing. Time without competing work on the device.

With compilation enabled, use default Inductor settings on CPU/CUDA and default TorchAir settings on NPU; missing TorchAir raises an error. Temporarily raise the recompile limits for three untimed preparation calls: initial compilation, a possible recompile after one-shot state initialization, and one spare call. Restore the previous limits before ordinary warmup and timing. PyTorch's native eager fallback at its default limits is an expected execution path, not a failed measurement. `compile=False` measures eager execution directly.

### Model complexity

Use `calculate_model_complexity(model, input_args, device, input_kwargs=None)` from [`tools/model_complexity.py`](tools/model_complexity.py) on the evaluated checkpoint's eager model, separately from timing. Place the model and representative tensor inputs on the same CPU/CUDA device. The helper counts an eval-mode copy of the model and inputs, so allow memory for that copy. For an NPU project, use a CPU-compatible instance of the same model for counting when it executes the same computation; latency still uses the assigned NPU.

Record `params`, `macs` and `flops` as auxiliary observations, and save `to_dict()` with the input shapes and batch size in the run directory. Parameters include frozen weights and count shared Parameter objects once; buffers are excluded. MACs and FLOPs are the known subtotals for the supplied batch and executed path. One real floating-point dense MAC contributes two FLOPs; supported bias, elementwise and normalization arithmetic adds FLOPs without adding MACs. Complex matrix products retain logical MAC counts but are excluded from the known real FLOP subtotal and listed in `uncovered_ops["flops"]`. These are nominal eager counts, not hardware instructions or a substitute for measured latency. Keep the counting workload and convention consistent across models.

Save `uncovered_ops["macs"]` and `uncovered_ops["flops"]` with the measurements. For each convention, they list observed operators for which the counter cannot establish a complete count. Intentional implementation limits can produce entries without implying a bug. Work excluded by the convention, such as elementwise arithmetic from dense MACs or comparisons from FLOPs, does not appear solely because of that exclusion. Missing arithmetic is not an estimate of zero cost. Describe the applicable counting scope when comparing models. Attention counting uses the math backend to expose its operations; this does not change the backend used for latency.

The complexity helper preserves supported lazy conjugate views and checks shared storage before executing its copy. It rejects copies that lose lazy conjugate/negative flags or alias relationships. Use `resolve_conj()` or `resolve_neg()` beforehand only when the model's forward does not depend on those flags or relationships.

### Verification

Check the refactored evaluator against the original on one checkpoint and a small input set, run the training-to-evaluation path once with a small configuration, try one permitted architecture or shape change, and confirm that an above-limit candidate is reported as a valid measurement rather than a failure. Run the copied tools' self-checks in the project's environment and inspect counting coverage on the actual model when recording complexity.

## Define objectives and observations

The project's own quality metric with its direction is the primary objective; several quality metrics are separate objectives when they express distinct requirements. Latency is measured every run and treated as an acceptance limit: the best candidate is the highest-quality one within the limit. Make latency a primary objective only if the user wants it traded off against quality. Useful auxiliary observations: latency p90/p99, parameter count, MACs, FLOPs, peak inference memory, training time.

## Define the modification scope

- Model architecture: construction and forward code, including adapters for changed input or output shapes.
- Data processing: augmentation, preprocessing and representation (resolution, sequence length, channels) with the model adaptations they require; raw examples, split membership and label meaning stay fixed.
- Training hyperparameters, including the training budget (epochs or steps), optimizer, schedule, batch size and regularization. The task caps the run time through `evaluation_timeout_seconds` or a stated limit.
- Fixed: dataset splits, scoring and target rules, the copied timing and complexity protocols, metric writing. Preparation may refactor these to establish the boundary.

All changes stay at the PyTorch level, expressed through the framework's Python API and its existing operators. Do not pursue gains by writing custom low-level kernels or compiled extensions—Triton, raw CUDA/C++/HIP, inline PTX, or similar—even inside the model or training code. `torch.compile` and standard built-in backends are allowed because they are driven from the same PyTorch API.

## Guide proposal development

The following captures this domain's approach to proposal development. Carry it into the task's `Proposal strategy`, adapting to the project. The specific analysis methods and candidate ideas are the Researcher's. A training run takes hours, so a proposal deserves more thought than the run takes.

**Analysis and probing:**

- Start by analyzing the project: architecture, tensor shapes, training curves, failure cases, where the measured latency goes. Read the relevant papers or reference implementations and check that a mechanism applies here before proposing it.
- Quantitative probing of model internals—weight and activation statistics, gradient norms, effective ranks, activation distributions, loss-landscape curvature, attention or gate patterns—serves both discovery and verification. Use it to form new hypotheses from existing checkpoints as well as to check whether a past hypothesis held.

**Learning from results:**

- When a Worker's result arrives, check whether its hypothesis held. Look at the training curve, per-class or per-case errors, and the checkpoint itself.
  - If the predicted mechanism is visible, the hypothesis is supported.
  - If the outcome has another explanation, such as a longer effective schedule or a regularizer whose weights never changed, write down the real explanation and propose from it rather than from the original hypothesis.

**Guarding against Goodhart's Law:**

- The goal is a better model within the latency limit, not a higher number on the fixed evaluation set. Many Workers are compared on that same set, so a small lead may partly reflect selection on its noise.
- Seeds, data order and nondeterministic kernels make quality vary between runs of the same code, sometimes by as much as the differences between proposals. Latency measurements vary too, which matters for candidates close to the limit.
- Spending more of the permitted training budget or model capacity is a legitimate way to improve. What matters is whether the improvement is real, not how it was obtained.

**Proposal discipline:**

- A proposal contains: which completed model it starts from; the single change to make; the hypothesis (why this change should raise quality within the latency limit); what could make the hypothesis fail; and which result would confirm or refute it. Combine several changes only when they depend on each other.
- Prefer reasoning about mechanisms to sweeps; but when theory does not predict which direction to move a parameter, proposing controlled experiments in both directions builds understanding that reasoning alone cannot supply.
- Explore broadly at first with a few proposals in different well-founded directions. Once results arrive, invest in directions supported by a reliable gain or a confirmed mechanism, and drop those the evidence contradicts.

The checks above need project knowledge: state in the task where a run leaves its curves, error breakdowns and checkpoint, and how to load the checkpoint for analysis.

## Devices and environment

One experiment (training, evaluation, timing) per accelerator. Before a formal run the Worker checks which device is idle and exposes only that one to the command:

- NVIDIA: `nvidia-smi --query-gpu=index,memory.used,utilization.gpu --format=csv`; `CUDA_VISIBLE_DEVICES=<index>`; device `cuda:0`.
- AMD (ROCm): `amd-smi monitor --gfx --vram-usage` (fallback `rocm-smi --showuse --showmemuse`); `CUDA_VISIBLE_DEVICES=<index>` (ROCm builds honor it; `HIP_VISIBLE_DEVICES` is equivalent); device `cuda:0`.
- Huawei Ascend: `npu-smi info` (HBM usage and AICore columns); `ASCEND_RT_VISIBLE_DEVICES=<index>`; device `npu:0` via `torch_npu`. Before starting the launch script, source the CANN `set_env.sh` scripts, typically:

  ```sh
  source /usr/local/Ascend/ascend-toolkit/set_env.sh
  source /usr/local/Ascend/nnal/atb/set_env.sh
  ```

  Verify compiled inference on the assigned NPU during preparation and keep the compilation setting fixed across comparisons.

CPU cores are shared by all concurrent experiments. Read the core count with `nproc` and divide it by the number of experiments that can run at once (`max_parallel_evaluations`, or the device count when that is smaller); the integer quotient is the value for `OMP_NUM_THREADS`, `MKL_NUM_THREADS` and `OPENBLAS_NUM_THREADS`, exported before Python starts because the runtimes read them at import, and the bound for data-loader workers. When latency is timed on the CPU, also pin each experiment to its own core range with `taskset -c`.

Write into the task the device inventory, these commands and the computed variable values, and that the Researcher assigns devices in assignments when Workers could pick the same one. Latencies are comparable only within one device class and thread setting.
