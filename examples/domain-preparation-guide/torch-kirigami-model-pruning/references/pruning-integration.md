# Integrate structured pruning into a PyTorch project

Use this workflow when the project lacks a working Kirigami pipeline or one of its phases. The pipeline starts from the trained dense source checkpoint, applies sparse fine-tuning, prunes the model structurally, and trains the compact model to recover quality. Build these phases into the project's existing entry points and configuration, each disableable through a zero budget.

The steps below assume that checkpoint exists. If the project has no trained dense weights, train and save them first: sparse fine-tuning, the distillation teacher, the verification checks and the baseline all depend on them.

## Step 1. Read the project

Find the model factory, the actual positional and keyword inputs, and the train, validation and deployment paths. Read how the project initializes state, handles AMP and distributed training, selects checkpoints and resumes. A lazy cache or a width stored as an attribute and used in forward can affect both capture and restore.

Verify that a fresh worktree can import `torch_kirigami` and `torch_prisma` and loads the source checkpoint on the same PyTorch backend. Prune the unwrapped model. For a supernet, materialize its chosen static model before capture.

## Step 2. Establish the pruning scope

Reuse the model factory and input preparation in a small project-local entry that builds the graph, pruner and candidate space for a phase. Set the phase's mode before capture. Derive removal entry points and protected internal widths from the actual model and the task's allowed scope. Inspect the candidate space and apply a representative joint plan to a disposable model before scheduling long training.

When an intended removal is blocked, find the failing stage: FX capture, dependency diagnostics for that removal, or planning executable edits. A missing discovery axis may need only a different candidate policy. A fused or custom block with missing dependencies, stored shapes or packed layouts may need a project-local operator rule, as may a removal the default rules cannot express. See [capture](kirigami-usage.md#capture-and-inspect) and [operator extension](kirigami-usage.md#extend-operator-support). Keep unsupported axes protected, record what is prunable, and recheck any required size target against that scope.

## Step 3. Sparse fine-tuning

Load the source weights and build [sparse parameter groups](kirigami-usage.md#sparse-parameter-groups) in training mode over the scope intended for pruning. Add the weighted group penalty to the task loss, choosing its strength from both losses' scales on a representative batch, and log task loss, penalty and weight.

Reuse the project's optimizer, validation and gradient accumulation, with a schedule for the sparse budget. Restore the captured training modes after validation so the groups stay valid. The sparse optimizer and regularizer end with this phase; pass the updated weights to pruning.

## Step 4. Structural pruning

Start from the sparse-trained weights, or the source weights when sparse fine-tuning is disabled. Switch to eval mode, build a fresh graph and candidate space, and resolve the budget from the task with its denominator stated. Build and inspect the plan with the chosen scoring or calibration data, then apply it. See [planning and application](kirigami-usage.md#plan-and-apply).

Verify the achieved size and protected interfaces, and save the plan explanation and the before and after counts. For iterative pruning, rebuild after each application and resolve each round's target against the same original size when the task defines it that way. Save the post-pruning compact checkpoint when recovery must be resumable.

## Step 5. Recovery training

Train the compact model from its retained weights with a fresh optimizer, and recreate the scheduler, AMP scaler, EMA and distributed or compiled wrappers the project uses. Keep the task objective and validation rule, schedule for the recovery budget, and track the best compact checkpoint from the start of recovery.

Distill from the unpruned model whenever the task's outputs allow it. Load the teacher as a separate instance from the source checkpoint, keep it frozen in eval mode under `no_grad`, align its outputs and masks with the student's, and keep the task loss in the student objective. Choose the distillation weight from measured loss scales. Reuse the project's existing distillation when it fits. When distillation is impossible, record why.

Save the selected model with its compatible factory configuration; with recovery disabled, save the post-pruning model. For resumable runs, also save effective settings, phase progress and training state, and restore a sparse-phase checkpoint into the source structure or a recovery checkpoint into the compact structure before loading optimizer state. See [compact checkpoints](kirigami-usage.md#compact-checkpoints).

## Step 6. Verify and hand off

Run short checks with the project's real input signatures and every phase enabled: finite sparse loss and gradients across a training/validation transition, actual compaction with task-facing widths preserved, and a finite distilled backward pass and optimizer update during recovery. Exercise resume when the project supports it. Load the exported model into a fresh factory and compare its outputs with the in-memory model. Then evaluate the restored artifact through the fixed evaluation script from a fresh worktree. Smoke checks establish that the pipeline works; the formal baseline measures quality and latency.
