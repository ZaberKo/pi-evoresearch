# Kirigami API for pruning research

Notes on Kirigami's capture, candidate, sparse-group, planning, operator-extension and checkpoint APIs. Use the sections relevant to the change at hand.

## Capture and inspect

Build a graph on the unwrapped model after setting its device, dtype and mode. Use the actual forward signature, including keyword arguments such as attention masks. FX takes metadata from the example inputs and needs a traceable forward. Tensor-dependent Python branches need a supported representation before capture. Validate the compact model on the input paths and shapes the task uses.

```python
from torch_kirigami import DependencyGraph
from torch_kirigami.pruning import Pruner

graph = DependencyGraph.build(model, args=example_args, kwargs=example_kwargs)
pruner = Pruner(model, graph=graph)
space = pruner.discover_candidates()
```

- `discover_candidates(targets=...)` filters where removals can start by module path pattern. Dependencies can propagate outside those paths. The default `preserve_io=True` protects external axes. To protect an internal width, pass `Fixed(graph.parameter(path).axis(dim))` in the pruner's constraints for its producer axis.
- Compare `space.candidates` and `space.exclusions` with the intended scope. Use `graph.diagnostics` and `graph.operations(path)` to find relevant calls. For a representative removal or joint request, pass the candidates to `pruner.impact(...)` and inspect `impact.complete`, `impact.status` and `graph.explain(impact)`. Planning still checks whether a complete impact can be applied.
- A graph tracks structure, bindings, module modes and other capture assumptions. Ordinary weight updates can reuse it. After changing device, dtype, model structure or tracked state, rebuild the graph and its groups. If validation only changes the module modes temporarily, restore the captured modes before reusing the groups.

## Extend operator support

First check which part is missing. A traceable composition of supported operators can use their existing rules. If those rules already describe the removal, use `CandidateSpace` for a different grouping or entry axis, a custom metric for a different score, or a different strategy for selection. Write a custom operator rule when the existing rules lack the coordinate relationships, layout constraints or attribute updates needed for the intended removal.

For a block whose structural semantics are missing, add an `OperatorRule` in the project. Extend the project's registry or start with `OperatorRegistry.default()`. Register the exact module class or captured function with `register(target, rule)`, or a tensor method with `register_method(name, rule)`. Pass the registry as `operators=...` to `DependencyGraph.build`. Use the smallest meaningful boundary for an opaque call, since its rule owns the dependencies of the hidden computation.

If a built-in rule is unsuitable, a project-owned block can provide the boundary for a more specific rule. To replace a rule for an already registered target, build a fresh `OperatorRegistry()` from the existing registry's public `modules`, `functions` and `methods` mappings, selecting the custom rule for that target as you register each entry. Preserve the `opaque_modules` and `opaque_functions` settings for the retained registrations. Repeated registration of the same target raises `ValueError`.

- Return an `OperatorSpec` from `build_spec(operation)` describing which input, output, parameter and buffer coordinates move together. Keep this declaration read-only. Declare the applicable structural constraints and use `CandidateAxis` for axes to discover. Use `AttributeBinding` and `ShapeExpr` for stored dimensions that follow compact shapes. For example, a fused projection can tie output features to weight rows and bias positions and bind its stored output width to the compact weight.
- Declare every captured use of a shared size attribute, including calls on branches outside the proposed removal. Bindings for the same attribute must agree on its value and type, even when they reach its owning module through different registered paths.
- Declare writes and storage behavior through `tensor_effects` when the forward requires it. An output-storage guarantee must follow from the actual operation and layout. Raise `UnsupportedOperation` from `build_spec` for configurations with unknown structural semantics so the graph retains the relevant barrier.
- Set `evaluate_on_meta=True` when the rule declares reshape, slice, index, partition or `call_arguments` checks. During planning, Kirigami replays the compact call on meta tensors and checks the result against the declared contract and any shape expression. Add a `build_recipe` only for edits that the standard declarations cannot express.
- Check the expected joint dependencies and then run plan, apply, forward, and save/load on the project block. Exercise its actual mask and shape variants and a backward pass if it trains. Test unsupported requests as well. When the compact forward needs code changes, adapt the project model within the task's scope before exposing the removal.

In a Kirigami source checkout, `docs/reference/operator-support.md` describes the rule contract and `examples/fused_attention.py` shows a complete rule for a packed attention layout.

## Sparse parameter groups

`pruner.parameter_groups(space.candidates)` resolves the live parameter slices for each candidate. It requires complete influence and raises on an incomplete or empty group. Filter custom candidate spaces with `pruner.filter_candidates(space)` first to remove proven irreversible conflicts. Use `unique_groups` if equivalent parameter regions should contribute only once. Group extraction describes affected parameters. Executability is checked at planning.

```python
from torch_kirigami.pruning import unique_groups
from torch_kirigami.sparsity import GroupLasso

groups = unique_groups(pruner.parameter_groups(space.candidates))
regularizer = GroupLasso(groups)
```

`GroupLasso` sums the groups' L2 norms. `GroupSquaredL2` sums half the squared L2 norm of each group. Each group adds its own term, so partially overlapping groups can penalize some coordinates more than once. Assign any per-group coefficients after deduplication to keep them aligned. Evaluate the penalty outside autocast, add the weighted term to the task loss, then apply the project's usual scaling and gradient accumulation to the combined loss.

## Plan and apply

```python
from torch_kirigami.pruning import Greedy, GroupMagnitude, ParameterBudget

budget = ParameterBudget(max_params=max_params)
plan = pruner.plan(space, budget=budget, strategy=Greedy(GroupMagnitude(p=2)))
print(plan.explain())
model, result = pruner.apply(plan)
```

- `ParameterBudget` caps registered parameter elements across the whole model. `ParameterBudget.from_ratio(model, ratio)` derives a cap from the supplied model's current count. `ChannelRatio` and `ChannelCount` cap retained logical widths on the candidate space's counted axes. Use `Granularity` for required width divisibility.
- For cumulative channel targets, use `CumulativeChannelBudget` from `torch_kirigami.sparsity`. Pass the rebuilt candidate space and the `ChannelCount` returned by `CumulativeChannelBudget.budget()` directly to `plan()`. A tracked axis can still count toward the cap after all its candidates have been excluded.
- `Magnitude` scores affected parameter regions by their norm. `GroupMagnitude` uses energy normalized by the mean energy of single-position removals on the candidate axis. `WeightTaylor` uses current task gradients. Collect unscaled gradients from task loss alone on approved data, preserving the task's loss reduction across batches. `Greedy` ranks once, while `DynamicGreedy` rescores against accepted removals.
- For custom scores, `parameter_regions` returns the candidate's additional affected coordinates as `Selection` objects. Use `parameter_boxes` to read the same coordinates as disjoint interval boxes when scoring would exceed the limit on constructing a `Selection`. Both require complete joint dependency analysis.
- `plan` verifies the joint removal and budget before changing the model. Check `plan.selection_report` and `plan.explain()` for the achieved size. An unmet target raises `PlanningError`. Inspect the diagnostic, including scope, constraints and search limits, before changing the budget. Use `plan_remove(selections)` for predetermined coordinates and check the desired size separately.
- `apply` compacts the model in place and replaces the affected parameters. Build fresh training and capture objects afterwards. In a replicated distributed recipe, plan on one rank and apply the same serialized decision to each compatible unwrapped replica before rebuilding the distributed wrapper.

## Compact checkpoints

Use `torch_kirigami.pruning.save_checkpoint(model, path)` to save compact structure and weights. Restore with `load_checkpoint(make_model(), path, map_location=device)`. The factory creates a compatible skeleton with the same module classes, hierarchy and constructor configuration. Load restores its compact tensor sizes and supported attributes. Set the loaded model's mode for its next use and restore the project's training state separately.

`plan.to_dict()` and `PruningPlan.from_dict(...)` serialize the pruning decision for a model at the plan's original structure. Replay uses the receiving model's current weights. Use the compact checkpoint when the weights need to reproduce the evaluated artifact.
