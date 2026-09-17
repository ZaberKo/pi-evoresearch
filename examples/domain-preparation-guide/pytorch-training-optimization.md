# Optimize a PyTorch model under an inference-latency limit

Prepare an existing Python/PyTorch training project so that research can improve the model's task quality while keeping inference latency within a given limit, by changing the model architecture, data processing and hyperparameters. Read the actual metrics, entry points and evaluation conditions from the project; treat the examples below as illustrations.

## Define objectives and observations

### Choose the primary objectives

Use the project's own quality metric and direction (accuracy, IoU, error, ...) as the primary objective; several quality metrics are separate objectives only when they express distinct requirements, and are never collapsed with invented weights. Measure latency alongside quality and treat the limit as an acceptance condition: the best candidate is the highest-quality one within the limit, and a faster candidate is not preferable once both comply. Record latency as a primary objective only if the user wants it traded off against quality rather than merely bounded.

### Choose supporting observations

Record what explains results and can be measured: latency dispersion (p90/p99, std), parameter count, peak inference memory, training time, and shape or numerical warnings. Parameter counts and FLOPs help explain behavior but never replace measured latency.

## Guide proposal development

1. **Analyze before proposing.** Study the current architecture, tensor shapes, training curves and failure cases; reason about capacity, inductive bias, optimization dynamics and where the measured latency actually goes.
2. **Read the relevant research.** Consult original papers and, where useful, reference implementations for the identified problem; check that the mechanism and its assumptions apply to this project. Cite only what was read; paper numbers are not project measurements.
3. **Propose one testable change.** State the starting model, the concrete change, why it should improve quality within the latency budget, the main uncertainty and the comparison that tests it. Bundle only the coupled changes (for example a resolution change with its model adaptation).
4. **Explore a few well-founded directions, then deepen from evidence.** Prefer architectural and mathematical reasoning over blind parameter sweeps; data-processing and hyperparameter changes are welcome when tied to an identified mechanism. A known method that fits and measurably helps is more valuable than novelty.

## Establish comparison and acceptance rules

**Latency requirement.** Obtain from the user or deployment configuration: the limit, the statistic it refers to (median, p95, worst case), target device class, batch size, precision and representative input shapes. Available training hardware does not imply the deployment target. Because candidates may change preprocessing and input shapes, define the timed path from a fixed external input to the task-level output and include candidate-dependent pre/postprocessing; if the requirement is forward-only, keep that definition and report pipeline latency separately. A candidate above the limit is a valid measurement that fails acceptance, not a crashed experiment.

**Fair comparison.** Keep raw data, split membership, target semantics and scoring fixed; fit learned preprocessing on training data only; select checkpoints with the existing validation protocol and leave any final test set untouched. Fix one training-budget rule (epochs or optimization steps: with a searchable batch size they differ), a checkpoint-selection rule, whether checkpoint reuse is allowed, and a common seed and repetition schedule; seed Python, NumPy, PyTorch and data loaders and record backend settings ([PyTorch reproducibility](https://docs.pytorch.org/docs/2.14/notes/randomness.html)).

## Define the modification scope

- **Model architecture:** the model construction and forward code, including adapters needed when input or output shapes change.
- **Data processing:** augmentation, preprocessing and representation changes (resolution, sequence length, channels), together with the model adaptations they require. Raw examples, split membership and label meaning stay fixed; spatial transforms update aligned labels or masks with the inputs.
- **Hyperparameters:** optimizer, learning rate, schedule, batch size, regularization and other training settings, within the fixed training budget.
- **Fixed:** dataset splits, scoring and target rules, the timing protocol and workload, and metric writing. Preparation may refactor these to establish the boundary; research does not edit them.

## Prepare the project for evaluation

### Separate candidate code from evaluation

Reuse existing components and extract interfaces with these responsibilities, following the project's conventions. Keep them importable without argument parsing, automatic training or output side effects, and keep searchable configuration separate from fixed evaluation conditions so a candidate cannot alter its scorer or timing workload:

- **Build data pipeline:** apply candidate transforms in train or evaluation mode and expose shape and target metadata.
- **Build model:** accept candidate configuration and input metadata without hard-coded shapes.
- **Train candidate:** accept configuration, seed and output directory; return the checkpoint chosen by the fixed selection rule.
- **Build predictor:** load that checkpoint and its transforms; map canonical inputs to canonical predictions.
- **Evaluate quality:** score the predictor on the fixed evaluation set.
- **Measure latency:** time the same predictor under the fixed protocol and retain raw samples.
- **Run evaluation:** compose the stages and write `metrics.json` plus evidence.

Validate shape, dtype and device compatibility at these boundaries, and support evaluating a saved checkpoint without retraining. Independent repetitions must train independently rather than re-evaluating one checkpoint.

### Provide the evaluator CLI

Expose the run-evaluation stage as a CLI with configuration, seed, device and an explicit output-directory argument, for example `python -m project.evaluate --config configs/candidate.yaml --seed 0 --output-dir <dir>`. Write `metrics.json` from actual quality and latency measurements, save the effective configuration, seed, checkpoint reference, environment and raw latency samples beside it, and exit nonzero without stale metrics on exceptions, OOM, non-finite values or shape mismatches.

### Measure latency correctly

Fix device, precision, thread count, batch size and input shapes; use the same weights and inference transforms as the quality evaluation; run in `eval()` mode under `inference_mode()`; warm up, then time repeated calls with device events on accelerators (host timers on CPU) and synchronize before reading. Report the statistic the requirement names and keep the sorted samples as evidence. Time the model on the timing device without competing training work. When the requirement covers preprocessing, pass a callable wrapping the full path instead of the bare module. Cover representative input shapes, not only the fastest case.

The following helper implements that protocol and returns the median in milliseconds; the small device utilities it uses (`tree_to_device`, `empty_cache`, `synchronize`, `make_events`, `_compile_for_device`) are project-side wrappers over the corresponding `torch.cuda`/`torch.npu` calls:

```python
@torch.inference_mode()
def measure_module_latency(
    target: Union[nn.Module, Callable[..., Any]],
    input_args: Any,
    device: torch.device,
    input_kwargs: dict[str, Any] | None = None,
    repetitions: int = 20,
    warmup: int = 20,
    verbose: bool = False,
    compile: bool = True,
) -> float:
    """Measure the inference latency of a module or callable.

    If `target` is an `nn.Module`, it is moved to `device` and set to
    `.eval()` automatically. If `target` is a plain callable instead, it
    must already handle `.to(device)` / `.eval()` internally for any module
    it wraps. When `compile` is True, the target is wrapped with
    `torch.compile` and compiled once via a single untimed forward on the
    fixed measurement shapes before warmup and timing.

    Args:
        target: The module or callable to measure, invoked with `input_args`
            and `input_kwargs` on every timed iteration. Pass a plain callable
            instead of a module when the call to measure must do more than
            a bare `module(*args)` (e.g. a closure around a module).
        input_args: The input arguments to the module (tensor or tuple).
        device: The device to perform measurement on.
        input_kwargs: The input keyword arguments to the module.
        repetitions: Number of measurement runs.
        warmup: Number of warmup runs prior to measurement. When compiling,
            these runs happen after the one-shot compile forward and are used
            for allocator / kernel warm-up, not for triggering `torch.compile`.
        verbose: Whether to print detailed latency statistics.
        compile: Whether to measure with `torch.compile` enabled.

    Returns:
        The median single-inference latency in milliseconds.
    """
    if input_kwargs is None:
        input_kwargs = {}

    if isinstance(target, nn.Module):
        target.eval().to(device)
    forward_fn = target
    input_args = tree_to_device(input_args, device)
    input_kwargs = tree_to_device(input_kwargs, device)
    if not isinstance(input_args, (tuple, list)):
        input_args = (input_args,)

    empty_cache(device)

    if compile:
        forward_fn = _compile_for_device(forward_fn, device)
        # torch.compile is lazy: one forward with the fixed measurement shapes
        # is enough to specialize and finish JIT before warmup/timing.
        forward_fn(*input_args, **input_kwargs)
        if device.type in {"cuda", "npu"}:
            synchronize(device)

    events = []
    if device.type in {"cuda", "npu"}:
        # Pre-allocate events to keep allocation out of the timed loop.
        # Record back-to-back and sync once at the end to avoid host stalls.
        events = [make_events(device) for _ in range(repetitions)]

    gc.collect()
    gc.disable()
    try:
        if device.type in {"cuda", "npu"}:
            for _ in range(warmup):
                forward_fn(*input_args, **input_kwargs)
            synchronize(device)
            for starter, ender in events:
                starter.record()
                forward_fn(*input_args, **input_kwargs)
                ender.record()
            synchronize(device)
            times = [starter.elapsed_time(ender) for starter, ender in events]
        else:
            for _ in range(warmup):
                forward_fn(*input_args, **input_kwargs)
            times = []
            for _ in range(repetitions):
                t0 = time.perf_counter()
                forward_fn(*input_args, **input_kwargs)
                times.append((time.perf_counter() - t0) * 1000.0)
    finally:
        gc.enable()

    times.sort()
    n = len(times)
    median = times[n // 2]
    p90 = times[min(int(n * 0.90), n - 1)]
    p99 = times[min(int(n * 0.99), n - 1)]
    mean = sum(times) / n
    std = (sum((t - mean) ** 2 for t in times) / n) ** 0.5

    if verbose:
        print(
            f"  [latency] median={median:.3f}  p90={p90:.3f}  p99={p99:.3f}  "
            f"mean={mean:.3f}  std={std:.3f} (ms)"
        )
    return median
```

### Verify the adaptation

Compare the original and refactored evaluators on one checkpoint and a small fixed input set (predictions, quality metrics, timed stages). Run the real training-to-evaluation path once with a small authorized configuration, then check one permitted architecture or shape change, output isolation between runs, and failure reporting for missing inputs and invalid metrics. An above-limit candidate must remain visible as a valid but infeasible measurement. Remove temporary test changes before committing the prepared code.

## Plan resource use

List the training and timing devices, memory limits and how many experiments may share them. Give each concurrent experiment explicit devices and keep latency measurement free of competing work; with a single suitable device, serialize the device-heavy stages. Latencies from different device classes are not interchangeable.
