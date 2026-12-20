# Structurally prune a trained PyTorch model with torch-kirigami

Prepare a PyTorch project so research can find structured pruning recipes for its trained model that lower inference latency while preserving or improving task quality. Every formal run starts from the same trained dense checkpoint and runs three phases: sparse fine-tuning, structural pruning, and recovery training, distilled from the unpruned model when the task allows it. Read the model, data, quality metric, deployment conditions and permitted changes from the project and the user's request; examples here are illustrations.

## Supporting files

- [Pruning integration](references/pruning-integration.md): preparation only. Follow it when the project lacks a working Kirigami pipeline or one of the three phases.
- [Kirigami usage](references/kirigami-usage.md): API notes on capture, candidates, sparse groups, planning, operator rules and compact checkpoints. Read the relevant sections during preparation, then copy it unchanged into the project's documentation, for example `docs/kirigami-usage.md`, as the reference for Workers changing pruning policy.
- [AGENTS.template.md](AGENTS.template.md): Python, device, distillation and pruning rules for the research Agents. Copy it to the project root as `AGENTS.md` if none exists; otherwise merge the applicable sections and keep the project's own instructions. Keep the Ascend section only when the task supports Ascend.

## Prepare the project for evaluation

### Decisions to settle

Resolve these from the project and the request first. Early in preparation, ask the user about what remains in one round, and wait for answers before long training runs. The linked sections give the details.

- [Source checkpoint](#source-checkpoint): which dense checkpoint to prune; without one, the budget for training it.
- [Timed workload](#measurement): target device, precision, batch size, input shapes, latency statistic, and whether timing covers the forward only or the full path.
- [Objectives and limits](#define-objectives-and-observations): the quality metric and scoring split; a quality-latency trade-off or the best quality under a latency cap; any quality floor, latency cap or compression target.
- [Baseline recipe](#evaluation-interface): pruning target and phase budgets.
- [Training budget](#define-the-modification-scope): how Workers may spend phase budgets.
- [Scope](#define-the-modification-scope): whether model code may change, and any permitted exception to the structural source of latency gains.

### Dependencies

Install [torch-kirigami](https://github.com/ZaberKo/torch-kirigami) for structured pruning and [torch-prisma](https://github.com/ZaberKo/torch-prisma) for latency and model-complexity measurement in the project's Python environment, for example with `uv pip install torch-kirigami torch-prisma`. Record both in the project's dependency configuration.

### Source checkpoint

Identify the trained dense checkpoint the project deploys or evaluates; ask the user when several candidates exist.

When no trained weights exist, train the dense model once during preparation with the project's existing recipe and configuration, then continue with this guide. Confirm the training budget with the user before a long run and do not tune the recipe; dense training is not part of the research. Fold dense training into each formal run only when the user explicitly asks for sparse training from scratch: it multiplies every run's cost, adds training-from-scratch variance to every comparison, and leaves no trained teacher for distillation.

The source checkpoint is a fixed input and also the distillation teacher. Store it where every fresh worktree can read it, such as a read-only external path or Git LFS, and record its checksum and provenance (command, commit, data, seed). The evaluation script checks the checksum before training and records it with the run. Measure the dense model once through the evaluation script's checkpoint-only path under the formal conditions and keep those records with the baseline, in their own directory apart from the baseline runs, as the dense reference.

### Evaluation interface

Reuse the project's pruning pipeline when it exists; otherwise build it with the [integration guide](references/pruning-integration.md). One formal run:

1. loads the source checkpoint and verifies its checksum;
2. runs sparse fine-tuning, structural pruning and recovery training as configured, each phase disableable through a zero budget;
3. selects the compact checkpoint by the project's validation rule;
4. restores it into a fresh model from the factory, scores task quality, counts parameters and operations, and times inference.

Keep pruning and training policy in editable code and configuration. Keep the source checkpoint, data splits, scoring, timing and metric writing fixed. Also provide a checkpoint-only path that scores and times a saved model without training; it accepts both the project's dense checkpoint and a Kirigami compact checkpoint. It serves the dense reference and analysis; formal runs always execute the full pipeline.

Settle the baseline recipe's pruning target and phase budgets with the user unless the project or request already defines them. The baseline enables all three phases, with distillation from the source model whenever the task's outputs allow it, so Workers start from a recipe that already uses them. When the project has a pruning recipe, build the baseline from its settings and add any missing phase.

Commit a fixed launch script beside the evaluation script. The Worker passes the assigned accelerator and run directory from the project root without editing the script between runs. For example, a single-device CUDA project could use:

```sh
#!/bin/sh
set -eu

export CUDA_VISIBLE_DEVICES="$1"
export OMP_NUM_THREADS=8 MKL_NUM_THREADS=8 OPENBLAS_NUM_THREADS=8
exec python -u -m evaluation.evaluate --device cuda:0 --output-dir "$2"
```

The output directory `--output-dir` receives everything the run produces: `metrics.json` with the [objectives and observations](#define-objectives-and-observations), and the evidence needed to explain them. That evidence includes the compact checkpoint with its factory configuration, effective phase settings, the pruning plan explanation, widths before and after pruning, task quality after each phase, training curves, raw latency samples and complexity counts with their coverage. Print one line per phase change and evaluation interval and a final metrics line; write detailed curves to files. Exit nonzero on a non-finite loss or a failed plan.

### Measurement

Read the timed workload from the deployment configuration or the user: target device, precision, batch size, representative input shapes, the latency statistic, and whether timing covers only the model forward or the full path from external inputs to task outputs. Fix these with warmup, repetitions, thread count and compilation settings for the baseline, the dense reference and every Worker. When the target device is unavailable, say so and time on the available hardware. Score quality on the restored compact model with the project's metric and agreed split.

Run `torch_prisma` on the complete restored model in eval mode, with the model and all inputs on the execution device. Pass positional inputs as a tuple and keywords through `input_kwargs`. Forward side effects on inputs, buffers or random state persist; use separate model and input instances when they would affect scoring.

```python
from torch_prisma import calculate_model_complexity, measure_module_latency

model = model.to(device).eval()
complexity = calculate_model_complexity(model, example_args, input_kwargs=example_kwargs)
latency = measure_module_latency(
    model, example_args, device, input_kwargs=example_kwargs,
    warmup=5, repetitions=20, compile=True,
)
```

- `complexity` holds `params`, `macs`, `flops` and `uncovered_ops`. `params` counts unique registered parameters, including frozen ones, and excludes buffers. MACs and FLOPs are known subtotals for the supplied inputs; `uncovered_ops` lists operators without a complete count. Save `complexity.to_dict()`.
- `latency` reports one forward per sample over the supplied batch, with `median_ms`, `mean_ms`, `p90_ms`, `p99_ms` and raw `samples_ms`. Save `latency.to_dict()` and compute any other statistic from the samples with a fixed rule.
- `compile=True` uses Inductor on CPU/CUDA and TorchAir on Ascend; use `compile=False` only when the task specifies eager inference. CPU timing uses a wall clock and accelerator timing uses device events on the current stream. When the timed path includes host preprocessing or other streams, use a fixed synchronized wall-clock harness instead.

Latency is ranked, so its noise matters. During preparation, time the same checkpoint repeatedly on the assigned device while other devices on the host carry a typical training load, since concurrent runs share CPU and host resources. Choose warmup and repetitions so the spread is small relative to the differences the research must resolve, and record the observed spread. If concurrent training still disturbs timing, isolate CPU cores per run or lower the number of parallel evaluations.

### Verification

Check the fixed evaluation script against the original scorer on a known checkpoint, including the checksum check and the checkpoint-only path. Run a smoke configuration with tiny phase budgets and every phase enabled: finite sparse loss and gradients, a legal positive budget on the actual architecture, the expected physical reduction with protected interfaces intact, a finite distilled recovery step, and restored outputs that match the in-memory compact model. Exercise Prisma on the assigned device and inspect the timing samples and counting coverage.

## Define objectives and observations

There are two primary objectives. Task quality is the project's own quality metric with its direction, read from its validation or test evaluation; several quality metrics are separate objectives when they express distinct requirements. Inference latency is the agreed statistic on the timed workload, minimized. When the user instead wants the best quality under a fixed latency cap, make quality the only primary objective and treat the cap as an acceptance limit.

Measure in every run, as auxiliary observations:

- parameters, MACs and FLOPs of the compact model, minimized, and the `uncovered_ops` lists beside them;
- other latency statistics, such as p90 or p99;
- task quality immediately after pruning, before recovery;
- peak inference memory and phase wall times when relevant.

Treat user-specified quality floors, latency caps or compression targets as acceptance limits, stating whether ratios refer to the dense source or the baseline. Without a fixed target, the pruning budget is a candidate choice and the research explores the quality-latency trade-off.

## Define the modification scope

- **Editable:** pruning scope, importance criteria, budget allocation, width alignment and rounds; the sparse-phase regularizer and schedule; recovery training and distillation settings; project-local Kirigami operator rules. Establish with the user whether model code may change to make structures prunable.
- **Training budget:** settle with the user whether phase budgets are fixed, share a total cap Workers may redistribute, or are limited only by `evaluation_timeout_seconds`.
- **Fixed:** the source checkpoint and teacher, data splits, checkpoint-selection rule, quality metric, timing protocol, metric writer, and the Kirigami and Prisma dependencies. Training and pruning calibration never use the scoring split. Every formal run starts from the source checkpoint; proposals build on earlier recipes, not on their trained weights. Extend Kirigami only through its public APIs and project-local rules.
- **Source of gains:** latency reductions come from the compact structure. Quantization, precision or compilation changes, custom kernels, changed inference inputs, and replacing the architecture are outside the domain unless the user permits them.

## Guide proposal development

**Analysis and probing**

- Profile where inference time goes on the target workload, where parameters and compute concentrate, and which widths are coupled or protected. Use weight, activation and gradient statistics or per-case errors to form and test hypotheses about which structure matters. Check that a method from the literature fits this model and training regime.

**Learning from results**

- Check that a change produced the intended compact structure and that it reduced the measured latency, not only the counts. Use the per-phase quality records to separate pruning damage from recovery.
- Compare recipes at matched latency or matched quality. A result that differs mainly in how much it pruned is a move along the trade-off, not a better recipe. Separate other confounders, such as realized training budget or kernels chosen at a new width, before building on a result.

**Guarding against Goodhart's Law**

- Fewer parameters or FLOPs do not guarantee lower latency on the target backend. Moving weights into buffers lowers the parameter count without shrinking the model; a change in `uncovered_ops` can hide compute from the counts.
- Latency claims hold only for the timed path; work moved into untimed preprocessing still counts. Check quality on subsets the task cares about, and treat small leads as possible noise in either objective.

**Proposal discipline**

- State the recipe built on, the mechanism changed, its expected effect on structure, latency and quality, and the observation that would refute it. Combine changes only when they depend on each other; use small controlled sweeps when evidence must decide between settings. Explore distinct mechanisms first, then follow reproducible gains.
- Restoring a run's compact checkpoint needs its factory configuration; make the stage records and the restore procedure easy for the Researcher to find.

## Devices and environment

Use one exclusive accelerator per formal run for a single-device recipe; allocate distributed runs a device set. Before launching, the Worker checks its assigned devices; visibility selects them, and Researcher assignments keep concurrent Workers apart.

- **NVIDIA:** check `nvidia-smi --query-gpu=index,memory.used,utilization.gpu --format=csv`; set `CUDA_VISIBLE_DEVICES=<index>` and use `cuda:0`.
- **AMD ROCm:** check `amd-smi monitor --gfx --vram-usage` or `rocm-smi --showuse --showmemuse`; set `CUDA_VISIBLE_DEVICES` or `HIP_VISIBLE_DEVICES` and use `cuda:0`.
- **Huawei Ascend:** check `npu-smi info`; set `ASCEND_RT_VISIBLE_DEVICES=<index>` and use `npu:0` through `torch_npu`. Source the host's CANN and ATB environment scripts before launch when required, typically `/usr/local/Ascend/ascend-toolkit/set_env.sh` and `/usr/local/Ascend/nnal/atb/set_env.sh`. Verify training, pruning and TorchAir-compiled timing on the device.

Divide CPU cores (`nproc`) among runs that can overlap under `max_parallel_evaluations`, or `max_concurrent_workers` when it is unset. Export `OMP_NUM_THREADS`, `MKL_NUM_THREADS` and `OPENBLAS_NUM_THREADS` before Python starts and fit data-loader workers in each share. For CPU timing, pin each run to its cores, for example with `taskset -c`. Compare latency only within one hardware class and resource setting.
