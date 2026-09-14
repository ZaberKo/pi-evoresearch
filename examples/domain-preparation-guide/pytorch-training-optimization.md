# Optimize PyTorch training and model quality under a latency limit

This domain preparation guide describes how to prepare an existing Python/PyTorch project for model optimization. The goal is to improve the project's actual task performance under a specified inference-latency limit by changing architecture, data processing and hyperparameters. Resolve the project-specific metrics, paths and evaluation conditions from its code and the user's requirements.

## Define objectives and observations

### Choose the primary objectives

Identify the task and authoritative evaluator. Preserve established metric meanings and directions: classification accuracy, segmentation IoU and regression error are examples, not defaults. Use multiple quality objectives only when they express distinct requirements; do not invent weights to collapse them into one score.

Measure latency alongside quality. Recommend the highest-quality candidate that satisfies the latency requirement. A faster but less accurate candidate is not automatically preferable once both meet the limit. For multiple quality objectives, retain the feasible trade-offs unless the user supplies a preference. Quality/latency Pareto plots can help exploration, but a Pareto point is not necessarily within the latency limit.

### Choose supporting observations

Select diagnostics that can actually be measured: latency dispersion, parameter count, peak inference memory, training time, per-slice quality and numerical or shape warnings. Preserve detailed measurements as evidence. FLOPs and parameter counts may explain behavior but cannot replace measured latency.

## Guide proposal development

1. **Analyze the current model before proposing changes.** Examine its architecture, tensor shapes, training behavior and failure cases. Reason from the relevant mathematical mechanisms: representation capacity, inductive bias, optimization dynamics, receptive fields or information flow. Relate computational and memory costs to measured latency; lower FLOPs alone do not establish a speedup.
2. **Study relevant research before choosing a new direction.** Read original papers and, where useful, their official implementations for the identified problem. Check assumptions, experimental conditions, reported trade-offs and whether the mechanism applies to this repository. Record accurate source references and a concise explanation of what transfers; do not cite unread work or treat paper results as measured project outcomes. If sources cannot be accessed, state the gap instead of inventing support.
3. **Turn the analysis into a testable proposal.** State the starting model, concrete architectural or mathematical change, why it may improve task quality within the latency budget, the main uncertainty, and the comparison or ablation that would test the explanation. Include required data-shape or training changes as one coherent proposal; avoid bundling unrelated ideas that make results hard to interpret.
4. **Explore deliberately and refine from evidence.** After the initial analysis and literature review, compare a small set of meaningfully different, well-supported mechanisms. Investigate promising directions more deeply as measurements arrive. Reuse relevant prior reading for incremental refinements, revisit assumptions after failures, and pursue hyperparameter changes with an explanation tied to the model or training dynamics rather than blind enumeration.

Prefer substantive architectural and mathematical reasoning over superficial parameter edits. Data processing and hyperparameters remain legitimate search areas when they address an identified mechanism. Novelty or publication is not the goal; a known method that fits the problem and improves measured results is valuable.

## Establish comparison and acceptance rules

### Define the latency requirement

Obtain the limit, target hardware, inference batch size and representative input distribution from explicit requirements or deployment configuration. Establish whether the limit concerns a mean, median, percentile or worst case. Resolve missing or conflicting requirements with the user; available training hardware does not establish the intended deployment target.

Because data processing and shapes may change, prefer timing the prediction pipeline from a fixed external input boundary to a fixed task-level output boundary. Include candidate-dependent preprocessing, model work and postprocessing. If the requirement is forward-only latency, preserve that definition and report pipeline latency separately. Fix whether transfer, loading, compilation and startup costs count, along with batching and serving concurrency.

Define how repeated measurements establish compliance. An average of per-run p95 values is neither a pooled p95 nor an every-request guarantee. Retain raw samples for requirements stronger than an aggregate mean. A correctly measured candidate above the cap is infeasible, not a crashed experiment; preserve its real measurements. Select quality winners from qualified candidates and state clearly when none qualify.

### Keep training and scoring comparable

Keep raw data identity, split membership, target meaning, metric definitions and scoring denominators fixed. Fit learned preprocessing on training data only. Use the existing validation protocol for search and checkpoint selection, preserving an untouched final test set where one exists.

Fix a training-budget rule consistent with the user's requirements. With searchable batch size, fixed epochs and fixed optimization steps are different comparisons. Establish checkpoint-selection rules, training from scratch versus permitted checkpoint reuse, and a common seed/repetition schedule. Previous candidate artifacts do not automatically authorize weight reuse.

Use the same successful repetition requirement for every candidate and exclude failed or older-implementation measurements. Do not select lucky seeds. Seed Python, NumPy, PyTorch and data-loading workers as applicable, and record software/backend settings. Reproducibility is bounded by the environment rather than guaranteed across devices or releases. See [PyTorch reproducibility](https://docs.pytorch.org/docs/2.14/notes/randomness.html).

## Define the modification scope

- **Fixed judging rules:** protect dataset splits, canonical scoring/target rules, timing workload and metric-writing logic from search edits. Preparation may refactor these components to establish the boundary without changing their meaning.
- **Model architecture:** allow changes to model structure and associated adapters; locate construction and forward/prediction code in the project.
- **Data processing:** allow augmentation, preprocessing and permitted representation changes. Keep raw examples, split membership and ground-truth meaning fixed. Fit learned transforms on training data only.
- **Shape changes:** allow corresponding model and adapter changes when resolution, sequence length, channels or internal outputs change. Map predictions back to the canonical task representation before scoring; spatial transforms must update aligned labels or masks together.
- **Hyperparameters:** allow optimizer, learning rate, schedule, batch size, regularization and other relevant training settings within the fixed budget and evaluation rules.
- **Inference transforms:** include any permitted test-time augmentation or candidate-specific preprocessing/postprocessing in the defined latency boundary. Keep training augmentation separate from evaluation.

## Prepare the project for evaluation

### Separate candidate code from evaluation

Reuse existing components and extract the necessary interfaces. Keep importable functions free of command-line parsing, automatic training and output-directory side effects. Separate searchable configuration from fixed evaluation conditions so a candidate cannot change its scorer or timing workload through configuration.

Provide responsibilities equivalent to these interfaces, using the project's conventions:

| Interface | Responsibility |
|---|---|
| Build data pipeline | Apply candidate transforms in train/evaluation mode; expose shape and target metadata |
| Build model | Accept candidate configuration and input metadata without hard-coded shape assumptions |
| Train candidate | Accept configuration, seed and output directory; return the checkpoint selected by the fixed rule |
| Build predictor | Load that checkpoint and transforms; map canonical inputs to canonical task predictions |
| Evaluate quality | Score the predictor on the fixed evaluation population |
| Measure latency | Measure the same predictor/checkpoint under the fixed timing protocol and retain raw samples |
| Run evaluation | Compose these stages and write measured results and evidence |

Validate shape, dtype, device and target compatibility at the interfaces. Support evaluation of a saved checkpoint without retraining, while preserving the chosen training/reuse policy for full experiments. Independent training repetitions must not silently evaluate the same trained checkpoint.

### Provide a callable evaluator and script

Both the Python API and CLI must accept an explicit output directory. Expose project-appropriate configuration, seed and device arguments. For example:

```sh
python -m project.evaluate --config configs/candidate.yaml --seed 0 --output-dir /path/to/current-experiment
```

The module, paths and seed are illustrative; adapt them to the project. Reject a missing output location instead of writing to a shared default. Keep each experiment's outputs isolated and make the script work from an independent checkout. The preparation skill connects this interface to the research framework's execution directory.

Write `metrics.json` from actual quality and latency measurements, using the output format supplied by the preparation skill. Save the effective configuration, seed, checkpoint reference, environment and raw measurement evidence alongside it. Reuse existing artifact conventions where practical.

Publish final metrics only when all required evaluation stages succeed. Exceptions, out-of-memory errors, non-finite objectives, missing cases and incompatible shapes must retain diagnostics and a nonzero exit without leaving stale success output. Exceeding the latency cap still produces a valid measurement; compliance is a separate decision.

### Measure latency correctly

Fix device class, precision policy, thread counts, batch size and input population. Quality and latency must use the same selected weights and inference transforms. Run inference in evaluation mode with gradients disabled; `inference_mode()` does not itself call `model.eval()`. See [PyTorch inference mode](https://docs.pytorch.org/docs/2.14/generated/torch.autograd.grad_mode.inference_mode.html).

Warm up for steady-state measurement and account for asynchronous accelerator execution with synchronization or appropriate device events. `torch.utils.benchmark` is useful for suitable microbenchmarks; blocked timings are not individual request-tail samples. For request percentiles, retain per-request measurements of the full defined path. See [PyTorch benchmark utilities](https://docs.pytorch.org/docs/2.14/benchmark_utils.html) and [CUDA synchronization](https://docs.pytorch.org/docs/2.14/generated/torch.cuda.synchronize.html).

Cover representative variable shapes or sequence lengths rather than only fast cases. Keep the sample count and reported statistic fixed and retain dispersion. Avoid competing training workloads on the timing device unless contention is explicitly part of the serving requirement.

### Verify the adaptation

Compare the original and refactored evaluators on the same checkpoint and small fixed input set. Check predictions, quality metrics and inclusion of the required timed stages. Exercise the real training-to-evaluation path with an authorized small smoke run; do not present it as a full baseline.

Verify one permitted shape/architecture change, transform separation, output isolation, missing inputs, invalid metrics and failure reporting. Check that an above-cap result remains visible as infeasible. Preserve useful regression checks, and remove temporary test changes before establishing the starting implementation. Measure that unchanged implementation as the baseline when the actual research begins.

## Plan resource use

Identify available training and timing devices, memory limits and concurrency rules. Assign devices explicitly to parallel experiments and isolate latency measurement from competing work. With only one suitable device, serialize device-heavy stages while other development work proceeds. Use a consistent timing device class; results from different classes must not be averaged as interchangeable measurements.
