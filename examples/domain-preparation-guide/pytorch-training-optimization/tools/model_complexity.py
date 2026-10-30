"""Eager inference parameter, MAC and FLOP counts, with coverage diagnostics.

Self-contained: depends only on torch. Copy into the project's fixed evaluation
code and call separately from latency measurement. Run this file for a CPU check.
Counting formulas and coverage tracking are adapted from torch-kirigami's
measurement module: https://github.com/ZaberKo/torch-kirigami
"""

# MIT License
#
# Copyright (c) 2026 zaber
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.

import copy
import math
from collections.abc import Callable, Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
from typing import Any

import torch
from torch import nn
from torch.autograd.profiler_util import FunctionEvent
from torch.nn.attention import SDPBackend, sdpa_kernel
from torch.profiler import ProfilerActivity, profile, record_function
from torch.utils.flop_counter import FlopCounterMode, flop_registry

__all__ = ["ModelComplexity", "calculate_model_complexity", "count_parameters"]


def count_parameters(model: nn.Module) -> int:
    """Count elements in unique registered Parameters without executing the model.

    Includes frozen and unused parameters; excludes buffers. Multiple names for
    the same Parameter count once. Distinct Parameters sharing storage remain
    distinct entities. No device transfer, sample input, or FX graph is needed.
    Counts tensor sizes, not nonzero values: masking weights does not lower it.
    """
    return sum(parameter.numel() for parameter in model.parameters())


@dataclass(frozen=True)
class ModelComplexity:
    """Recorded FLOPs, dense MACs and unique registered parameter elements.

    Operation counts describe the known subtotal for the supplied batch and
    executed path under the documented counting conventions. One real
    floating-point dense MAC contributes two FLOPs. Supported bias,
    normalization and elementwise arithmetic contribute only to FLOPs.

    For each convention, `uncovered_ops` lists observed operations for which
    the counter cannot establish a complete count. Intentional implementation
    limits can produce entries without implying a bug. Work excluded by the
    convention does not appear solely because of that exclusion.
    Parameters include frozen weights, deduplicated by Parameter identity.

    Attributes:
        macs: Count of audited matrix and convolution multiply-accumulates.
        params: Count of unique registered Parameter elements.
        flops: Known nominal floating-point arithmetic under the registered formulas.
        uncovered_ops: Dictionary with `macs` and `flops` keys. Each value is a
            sorted tuple of unique operator names. Names can occur under both
            keys. The dictionary is mutable, although the record fields are
            frozen and the tuples are immutable.
    """

    macs: int
    params: int
    flops: int
    uncovered_ops: dict[str, tuple[str, ...]] = field(
        default_factory=lambda: {"macs": (), "flops": ()}
    )

    def to_dict(self) -> dict[str, Any]:
        """Return JSON-ready counts and coverage diagnostics."""
        return {
            "macs": self.macs,
            "params": self.params,
            "flops": self.flops,
            "uncovered_ops": {
                key: list(ops) for key, ops in self.uncovered_ops.items()
            },
        }


@contextmanager
def _counting_attention() -> Iterator[None]:
    """Expose attention matrix work and restore public backend switches on exit."""
    fastpath = torch.backends.mha.get_fastpath_enabled()
    try:
        torch.backends.mha.set_fastpath_enabled(False)
        with sdpa_kernel(SDPBackend.MATH):
            yield
    finally:
        torch.backends.mha.set_fastpath_enabled(fastpath)


def _find_coverage_gaps(
    events: list[FunctionEvent], mac_free: frozenset[str]
) -> tuple[set[str], set[str]]:
    """Match formula markers to actual calls, not all calls with the same name.

    A C++ composite can invoke an operation below Python dispatch. A separate
    counted invocation of that operation does not cover the hidden invocation.
    Profiler parents connect each formula to its own call and backend children.
    """
    prefix = "model_complexity.formula/"
    # Native pointwise semantics prove the absence of dense matrix/convolution
    # MACs without implying a FLOP count. Inspect each observed packet once.
    mac_free = mac_free | {
        name
        for name in {event.name for event in events}
        if name not in mac_free
        and name not in MAC_FORMULAS
        and _is_native_pointwise(name)
    }
    counted: dict[int, str] = {}
    recorded: set[str] = set()
    for event in events:
        if not event.name.startswith(prefix):
            continue
        name = event.name.removeprefix(prefix)
        recorded.add(name)
        parent = event.cpu_parent
        while parent is not None and parent.name != name:
            parent = parent.cpu_parent
        if (
            parent is None
            and not name.startswith("aten::")
            and event.cpu_parent is not None
            and event.cpu_parent.name == "PythonDispatchMode"
        ):
            # Python custom operators can lack their own profiler event. The
            # immediate dispatch scope still contains this call and its formula.
            parent = event.cpu_parent
        if parent is not None:
            counted[parent.id] = name
    mac_gaps = recorded - MAC_FORMULAS - mac_free
    flop_gaps: set[str] = set()
    mac_ignored = (mac_free | MAC_COMPOSITES) - mac_gaps
    flop_ignored = FLOP_FREE_OPS | MAC_COMPOSITES | FLOP_COMPOSITES
    for event in events:
        if "::" not in event.name or event.name.startswith(prefix):
            continue
        mac_covered = flop_covered = False
        parent = event
        while parent is not None:
            if parent.id in counted:
                flop_covered = True
                mac_covered |= counted[parent.id] in MAC_FORMULAS
            parent = parent.cpu_parent
        if not mac_covered and event.name not in mac_ignored:
            mac_gaps.add(event.name)
        if not flop_covered and event.name not in flop_ignored:
            flop_gaps.add(event.name)
    return mac_gaps, flop_gaps


def calculate_model_complexity(
    target: nn.Module,
    input_args: Any,
    device: torch.device | str | None = None,
    input_kwargs: dict[str, Any] | None = None,
) -> ModelComplexity:
    """Record eager inference FLOPs, MACs and parameters on an isolated model copy.

    Args:
        target: Deep-copyable eager module already on the chosen device.
            Do not pass a compiled wrapper.
        input_args: One input or positional argument tuple/list. All tensor
            inputs must already be on the model's device.
        device: CPU/CUDA device, inferred from model tensors when omitted.
        input_kwargs: Keyword inputs, including nested tensor containers.

    Returns:
        Known counts for the entire supplied batch under the documented
        conventions. MACs count dense matrix products and convolutions. FLOPs
        also include supported bias, elementwise, reduction and normalization
        arithmetic. For each convention, `uncovered_ops` lists observed
        operations for which the counter cannot establish a complete count.
        Intentional implementation limits can produce entries without implying
        a bug. Work excluded by the convention does not appear solely because
        of that exclusion.

    The model and inputs are copied together, preserving shared references.
    This needs memory for another model and its inputs. CPU and initialized CUDA
    RNG state and attention settings are restored even on failure. External
    effects such as file writes or global Python state are not isolated.
    Counting runs outside inference_mode; time the original model separately.
    Counting uses math SDPA and temporarily disables MHA fast paths.
    """
    if not isinstance(target, nn.Module):
        raise TypeError("Model complexity requires an eager nn.Module")
    # Check before forward so lazy initialization cannot change the count silently.
    params = count_parameters(target)
    with (
        torch.inference_mode(False),
        # Disabling inference mode enables gradients, including under an outer
        # no_grad decorator. Establish no_grad after that mode transition.
        torch.no_grad(),
        _isolated_evaluation(target, input_args, input_kwargs, device) as (
            model,
            args,
            kwargs,
        ),
    ):
        # Preserve external non-MAC formulas. The mappings and validation
        # wrappers belong to this invocation, never the global registry.
        arithmetic = _arithmetic_formulas()
        additions = {
            op: formula for op, formula in arithmetic.items() if op not in flop_registry
        }
        counter = FlopCounterMode(
            display=False,
            custom_mapping={
                **additions,
                torch.ops.aten.dot: _dot_flops,
                torch.ops.aten.vdot: _dot_flops,
                torch.ops.aten.mv: _matrix_vector_flops,
                torch.ops.aten.addmv: _biased_matrix_vector_flops,
                torch.ops.aten.addmv_: _biased_matrix_vector_flops,
                torch.ops.aten.cudnn_convolution: _cudnn_convolution_flops,
                torch.ops.aten._slow_conv2d_forward: _slow_conv2d_flops,
            },
        )
        # Reuse the existing dense formulas for identical operand layouts.
        # Assign wrapped functions directly; custom_mapping wraps shape formulas.
        for alias, source in (
            (torch.ops.aten.addmm_, torch.ops.aten.addmm),
            (torch.ops.aten.baddbmm_, torch.ops.aten.baddbmm),
            (torch.ops.aten.addbmm, torch.ops.aten.baddbmm),
            (torch.ops.aten.addbmm_, torch.ops.aten.baddbmm),
            (
                torch.ops.aten._scaled_dot_product_flash_attention_for_cpu,
                torch.ops.aten._scaled_dot_product_flash_attention,
            ),
        ):
            counter.flop_registry[alias] = counter.flop_registry[source]
        counter.flop_registry[torch.ops.aten._efficient_attention_forward] = (
            _efficient_attention_flops
        )
        macs = 0
        uncovered_flops: set[str] = set()

        def checked_formula(op: object, formula: Callable, added: bool) -> Callable:
            """Validate each count before aggregation and retain its dense MACs."""
            name = str(op).replace(".", "::", 1)

            def record(*values: Any, out_val: Any = None, **options: Any) -> int:
                """Check the result and add separately defined non-MAC arithmetic."""
                nonlocal macs
                output_tensors = _tensor_leaves(out_val)
                if added and any(
                    t.is_complex() for t in _tensor_leaves((values, options))
                ):
                    uncovered_flops.add(name)
                    return 0
                if (
                    added
                    and output_tensors
                    and not output_tensors[0].is_floating_point()
                ):
                    if output_tensors[0].is_complex():
                        uncovered_flops.add(name)
                    with record_function(f"model_complexity.formula/{name}"):
                        pass
                    return 0
                value = formula(*values, out_val=out_val, **options)
                if value is None and added:
                    uncovered_flops.add(name)
                    return 0
                is_mac = name in MAC_FORMULAS
                if type(value) is not int or value < 0 or (is_mac and value % 2):
                    expected = "nonnegative even" if is_mac else "nonnegative integer"
                    raise ValueError(f"{name}: expected a {expected} FLOP count")
                if (
                    name in ("aten::_scaled_mm", "aten::convolution_backward")
                    or (name.startswith("aten::") and "attention" in name)
                    or name in ("flex_attention", "flex_attention_backward")
                ):
                    # Native fused formulas omit arithmetic outside their
                    # matrix products, such as softmax or bias gradients.
                    uncovered_flops.add(name)
                if is_mac:
                    macs += value // 2
                    value += _matrix_extra_flops(name, values, options, out_val)
                    if output_tensors and not output_tensors[0].is_floating_point():
                        if output_tensors[0].is_complex():
                            uncovered_flops.add(name)
                        # Integer work is not floating-point arithmetic; these
                        # formulas do not convert complex MACs to real FLOPs.
                        value = 0
                with record_function(f"model_complexity.formula/{name}"):
                    pass
                return value

            return record

        counter.flop_registry = {
            op: checked_formula(op, formula, op in additions)
            for op, formula in counter.flop_registry.items()
        }
        with (
            profile(activities=[ProfilerActivity.CPU]) as trace,
            _counting_attention(),
            counter,
        ):
            model(*args, **kwargs)
        mac_free = (
            MAC_FREE_OPS
            | FLOP_FREE_OPS
            | {str(op).replace("aten.", "aten::", 1) for op in arithmetic}
        )
        uncovered_macs, flop_gaps = _find_coverage_gaps(trace.events(), mac_free)
        uncovered_flops.update(flop_gaps)
        return ModelComplexity(
            macs=macs,
            params=params,
            flops=counter.get_total_flops(),
            uncovered_ops={
                "macs": tuple(sorted(uncovered_macs)),
                "flops": tuple(sorted(uncovered_flops)),
            },
        )


def _tensor_leaves(value: Any) -> list[torch.Tensor]:
    """Collect tensors from positional/keyword inputs and operator outputs."""
    if isinstance(value, torch.Tensor):
        return [value]
    if isinstance(value, dict):
        value = value.values()
    elif not isinstance(value, (tuple, list)):
        return []
    return [tensor for child in value for tensor in _tensor_leaves(child)]


@contextmanager
def _isolated_evaluation(
    target: nn.Module,
    input_args: Any,
    input_kwargs: dict[str, Any] | None,
    device: torch.device | str | None,
) -> Iterator[tuple[nn.Module, tuple[Any, ...], dict[str, Any]]]:
    """Run an isolated eval-mode model while preserving the caller's torch RNG."""
    args = tuple(input_args) if isinstance(input_args, (tuple, list)) else (input_args,)
    kwargs = input_kwargs or {}
    tensors = (*target.parameters(), *target.buffers(), *_tensor_leaves((args, kwargs)))
    device = torch.device(
        device if device is not None else tensors[0].device if tensors else "cpu"
    )
    if device.type == "cpu":
        device = torch.device("cpu")
    elif device.type == "cuda":
        if not torch.cuda.is_available():
            raise ValueError("CUDA is unavailable")
        device = torch.device(
            "cuda",
            device.index if device.index is not None else torch.cuda.current_device(),
        )
    else:
        raise ValueError(
            "Complexity counting supports CPU and CUDA; "
            "use a CPU-compatible model for other devices"
        )
    if any(tensor.device != device for tensor in tensors):
        raise ValueError(
            "Place the model and all tensor inputs on the same counting device first"
        )
    # Copy model and inputs in one operation to preserve aliases between them.
    # fork_rng also covers copying errors and forwards that raise exceptions.
    devices = (
        list(range(torch.cuda.device_count())) if torch.cuda.is_initialized() else []
    )
    context = torch.cuda.device(device) if device.type == "cuda" else nullcontext()
    with context, torch.random.fork_rng(devices=devices):
        try:
            originals = _tensor_leaves(
                (args, kwargs, [vars(module) for module in target.modules()])
            )
            memo: dict[int, Any] = {}
            conjugates: dict[int, tuple[torch.Tensor, torch.Tensor]] = {}
            for tensor in originals:
                if (
                    id(tensor) not in conjugates
                    and type(tensor) in (torch.Tensor, nn.Parameter)
                    and tensor.is_conj()
                    and not tensor.is_neg()
                    and tensor.is_leaf
                ):
                    # Copy the unflagged view through the same storage memo,
                    # then recreate the lazy conjugate flag before copying the model.
                    raw = copy.deepcopy(tensor.detach().conj(), memo)
                    copied = raw.conj()
                    if isinstance(tensor, nn.Parameter):
                        copied = nn.Parameter(
                            copied, requires_grad=tensor.requires_grad
                        )
                    else:
                        copied.requires_grad_(tensor.requires_grad)
                    memo[id(tensor)] = copied
                    conjugates[id(tensor)] = tensor, copied
            for tensor, copied in conjugates.values():
                copied.__dict__ = copy.deepcopy(vars(tensor), memo)
                if tensor.grad is not None:
                    copied.grad = copy.deepcopy(tensor.grad, memo)
            model, args, kwargs = copy.deepcopy((target, args, kwargs), memo)
        except Exception as error:
            raise ValueError(
                "Cannot copy the model and inputs for isolated complexity counting"
            ) from error
        _validate_isolated_tensors(originals, memo)
        model.eval()
        yield model, args, kwargs


def _validate_isolated_tensors(
    originals: list[torch.Tensor], memo: dict[int, Any]
) -> None:
    """Reject copies that alter lazy view flags or storage sharing."""
    storage_copies: dict[object, object] = {}
    storage_sources: dict[object, object] = {}
    for original in originals:
        copied = memo.get(id(original))
        if not isinstance(copied, torch.Tensor):
            raise ValueError(
                "Model/input isolation did not produce an independent tensor"
            )
        if (
            original.is_conj() != copied.is_conj()
            or original.is_neg() != copied.is_neg()
        ):
            raise ValueError(
                "Model/input isolation cannot preserve "
                "lazy conjugate/negative view flags. "
                "Use resolve_conj()/resolve_neg() before counting only when forward "
                "does not depend on these flags or the original alias relationships."
            )
        if original.numel():
            source = (original.device, original.untyped_storage().data_ptr())
            target = (copied.device, copied.untyped_storage().data_ptr())
            if (
                source == target
                or storage_copies.setdefault(source, target) != target
                or storage_sources.setdefault(target, source) != source
            ):
                raise ValueError(
                    "Model/input isolation cannot preserve storage sharing"
                )


def _is_native_pointwise(name: str) -> bool:
    """Identify ATen packets whose overloads all declare pointwise semantics.

    Pointwise work is outside the dense matrix/convolution MAC convention.
    These tags do not determine FLOPs. Require every overload to carry the tag
    because profiler names identify packets rather than individual overloads.
    """
    if not name.startswith("aten::"):
        return False
    packet = getattr(torch.ops.aten, name.removeprefix("aten::"), None)
    if packet is None or not callable(getattr(packet, "overloads", None)):
        return False
    overloads = packet.overloads()
    return bool(overloads) and all(
        torch.Tag.pointwise in getattr(packet, overload).tags for overload in overloads
    )


def _elementwise_flops(*args: Any, out_shape: tuple[int, ...], **kwargs: Any) -> int:
    """Count one arithmetic operation per output element, including broadcasting."""
    return math.prod(out_shape)


def _add_flops(
    *args: Any, out_shape: tuple[int, ...], alpha: float = 1, **kwargs: Any
) -> int:
    """Count addition and an explicit nonunit scale of the second operand."""
    return math.prod(out_shape) * (1 + (alpha != 1))


def _add_product_flops(
    *args: Any, out_shape: tuple[int, ...], value: float = 1, **kwargs: Any
) -> int:
    """Count addcmul/addcdiv arithmetic and an optional nonunit scalar scale."""
    return math.prod(out_shape) * (2 + (value != 1))


def _sum_flops(
    input: tuple[int, ...], *args: Any, out_shape: tuple[int, ...], **kwargs: Any
) -> int:
    """Count one fewer addition than input elements in each reduction group."""
    return max(0, math.prod(input) - math.prod(out_shape))


def _mean_flops(
    input: tuple[int, ...], *args: Any, out_shape: tuple[int, ...], **kwargs: Any
) -> int:
    """Count reduction additions and one division per output."""
    return _sum_flops(input, out_shape=out_shape) + math.prod(out_shape)


def _softmax_flops(input: tuple[int, ...], dim: int, *args: Any, **kwargs: Any) -> int:
    """Count stable softmax arithmetic, excluding maximum comparisons."""
    size = input[dim] if input else 1
    total = math.prod(input)
    return 4 * total - total // size if size else 0


def _log_softmax_flops(input: tuple[int, ...], *args: Any, **kwargs: Any) -> int:
    """Count stable log-softmax arithmetic with one unit per exp/log."""
    return 4 * math.prod(input)


def _normalization_flops(total: int, groups: int, weight: object, bias: object) -> int:
    """Count centered variance with reused centered values and optional affine work."""
    return 5 * total + 2 * groups + total * ((weight is not None) + (bias is not None))


def _layer_norm_flops(
    input: tuple[int, ...],
    normalized_shape: tuple[int, ...],
    weight: object,
    bias: object,
    *args: Any,
    **kwargs: Any,
) -> int | None:
    """Count mean, centered variance, epsilon, rsqrt and affine arithmetic."""
    width = math.prod(normalized_shape)
    return (
        _normalization_flops(math.prod(input), math.prod(input) // width, weight, bias)
        if width
        else None
    )


def _group_norm_flops(
    input: tuple[int, ...],
    weight: object,
    bias: object,
    N: int,
    C: int,
    HxW: int,
    group: int,
    *args: Any,
    **kwargs: Any,
) -> int:
    """Count one normalization domain per sample and group."""
    return _normalization_flops(math.prod(input), N * group, weight, bias)


def _batch_norm_eval_flops(
    input: tuple[int, ...],
    weight: object,
    bias: object,
    *args: Any,
    **kwargs: Any,
) -> int:
    """Count stored-statistic normalization without algebraic folding."""
    total = math.prod(input)
    return 2 * input[1] + total * (2 + (weight is not None) + (bias is not None))


def _batch_norm_flops(
    input: tuple[int, ...],
    weight: object,
    bias: object,
    running_mean: object = None,
    running_var: object = None,
    training: bool = True,
    *args: Any,
    **kwargs: Any,
) -> int | None:
    """Count stored-statistic inference only; report training updates as uncovered."""
    # The no_stats overload places training/momentum/eps after bias. Those
    # arguments are not running-statistic shapes and are outside this formula.
    if (
        training
        or not isinstance(running_mean, tuple)
        or not isinstance(running_var, tuple)
    ):
        return None
    return _batch_norm_eval_flops(input, weight, bias)


def _dot_flops(a: tuple[int, ...], b: tuple[int, ...], **kwargs: Any) -> int:
    """Count a vector contraction under the dense two-FLOPs-per-MAC convention."""
    return 2 * a[0]


def _matrix_vector_flops(
    matrix: tuple[int, ...], vector: tuple[int, ...], **kwargs: Any
) -> int:
    """Count matrix-vector work without bias additions or scalar scaling."""
    return 2 * math.prod(matrix)


def _biased_matrix_vector_flops(
    bias: tuple[int, ...],
    matrix: tuple[int, ...],
    vector: tuple[int, ...],
    **kwargs: Any,
) -> int:
    """Use the same dense matrix-vector formula for the biased form."""
    return _matrix_vector_flops(matrix, vector)


def _conv_flops(
    input: tuple[int, ...], weight: tuple[int, ...], output: tuple[int, ...]
) -> int:
    """Count ordinary convolution products, including implicit padding positions."""
    return 2 * input[0] * math.prod(weight) * math.prod(output[2:])


def _cudnn_convolution_flops(
    input: tuple[int, ...],
    weight: tuple[int, ...],
    padding: object,
    stride: object,
    dilation: object,
    groups: int,
    benchmark: bool,
    deterministic: bool,
    allow_tf32: bool,
    *,
    out_shape: tuple[int, ...],
    **kwargs: Any,
) -> int:
    """Bind cuDNN's distinct signature without interpreting benchmark as transposed."""
    return _conv_flops(input, weight, out_shape)


def _slow_conv2d_flops(
    input: tuple[int, ...],
    weight: tuple[int, ...],
    kernel_size: object,
    bias: object,
    stride: object,
    padding: object,
    *,
    out_shape: tuple[int, ...],
    **kwargs: Any,
) -> int:
    """Bind the six-argument CPU convolution signature."""
    return _conv_flops(input, weight, out_shape)


def _efficient_attention_flops(
    query: torch.Tensor,
    key: torch.Tensor,
    value: torch.Tensor,
    bias: torch.Tensor | None,
    cu_seqlens_q: torch.Tensor | None,
    cu_seqlens_k: torch.Tensor | None,
    *args: Any,
    **kwargs: Any,
) -> int:
    """Count dense BMHD attention; retain the native variable-length formula.

    This raw kernel uses batch, sequence, heads, and width order. The public
    SDPA kernels use batch, heads, sequence, and width order instead.
    """
    if cu_seqlens_q is not None or cu_seqlens_k is not None:
        return flop_registry[torch.ops.aten._efficient_attention_forward](
            query, key, value, bias, cu_seqlens_q, cu_seqlens_k, *args, **kwargs
        )
    batch, queries, heads, width = query.shape
    return 2 * batch * heads * queries * key.shape[1] * (width + value.shape[-1])


def _arithmetic_formulas() -> dict[object, Callable[..., int | None]]:
    """Return local additions to the counter, without changing its global registry.

    None means the formula does not cover this invocation. Comparisons and
    data movement do not contribute floating-point arithmetic.
    """
    result = {
        getattr(torch.ops.aten, name): _elementwise_flops
        for name in (
            "mul",
            "mul_",
            "div",
            "div_",
            "divide",
            "divide_",
            "true_divide",
            "true_divide_",
            "multiply",
            "multiply_",
            "neg",
            "neg_",
            "negative",
            "negative_",
            "abs",
            "abs_",
            "absolute",
            "absolute_",
            "sqrt",
            "sqrt_",
            "rsqrt",
            "rsqrt_",
            "exp",
            "exp_",
            "log",
            "log_",
            "reciprocal",
            "reciprocal_",
            "square",
            "square_",
            "pow",
            "pow_",
        )
    }
    result.update(
        {
            torch.ops.aten.add: _add_flops,
            torch.ops.aten.add_: _add_flops,
            torch.ops.aten.sub: _add_flops,
            torch.ops.aten.sub_: _add_flops,
            torch.ops.aten.subtract: _add_flops,
            torch.ops.aten.subtract_: _add_flops,
            torch.ops.aten.rsub: _add_flops,
            torch.ops.aten.addcmul: _add_product_flops,
            torch.ops.aten.addcmul_: _add_product_flops,
            torch.ops.aten.addcdiv: _add_product_flops,
            torch.ops.aten.addcdiv_: _add_product_flops,
            torch.ops.aten.sum: _sum_flops,
            torch.ops.aten.mean: _mean_flops,
            torch.ops.aten._softmax: _softmax_flops,
            torch.ops.aten._safe_softmax: _softmax_flops,
            torch.ops.aten._log_softmax: _log_softmax_flops,
            torch.ops.aten.native_layer_norm: _layer_norm_flops,
            torch.ops.aten.native_group_norm: _group_norm_flops,
            torch.ops.aten._native_batch_norm_legit_no_training: _batch_norm_eval_flops,
            torch.ops.aten.native_batch_norm: _batch_norm_flops,
            torch.ops.aten._native_batch_norm_legit: _batch_norm_flops,
            torch.ops.aten.cudnn_batch_norm: _batch_norm_flops,
        }
    )
    return result


def _matrix_extra_flops(
    op: str, args: tuple[Any, ...], kwargs: dict[str, Any], output: Any
) -> int:
    """Count fused bias and scalar scaling separately from the dense MAC formula."""
    if op in (
        "aten::addmm",
        "aten::addmm_",
        "aten::baddbmm",
        "aten::baddbmm_",
        "aten::addmv",
        "aten::addmv_",
        "aten::addbmm",
        "aten::addbmm_",
    ):
        beta, alpha = kwargs.get("beta", 1), kwargs.get("alpha", 1)
        return output.numel() * ((beta != 0) + (beta not in (0, 1)) + (alpha != 1))
    positions = {
        "aten::convolution": 2,
        "aten::_convolution": 2,
        "aten::convolution_overrideable": 2,
        "aten::_slow_conv2d_forward": 3,
    }
    if op in positions:
        bias = args[positions[op]] if len(args) > positions[op] else kwargs.get("bias")
        return output.numel() if bias is not None else 0
    return 0


# Only data movement, indexing, comparisons and selection are free in the
# arithmetic convention. Normalization and activation are not silently free.
FLOP_FREE_OPS = frozenset(
    f"aten::{name}"
    for name in (
        "t",
        "transpose",
        "permute",
        "view",
        "_unsafe_view",
        "reshape",
        "flatten",
        "unflatten",
        "unsqueeze",
        "squeeze",
        "squeeze_",
        "unsqueeze_",
        "expand",
        "expand_as",
        "repeat",
        "repeat_interleave",
        "slice",
        "select",
        "narrow",
        "split",
        "split_with_sizes",
        "chunk",
        "cat",
        "stack",
        "unbind",
        "as_strided",
        "as_strided_",
        "contiguous",
        "clone",
        "copy_",
        "detach",
        "alias",
        "to",
        "_to_copy",
        "type_as",
        "result_type",
        "resolve_conj",
        "resolve_neg",
        "empty",
        "empty_like",
        "empty_strided",
        "zeros",
        "zeros_like",
        "ones",
        "ones_like",
        "full",
        "full_like",
        "fill_",
        "zero_",
        "resize_",
        "arange",
        "scalar_tensor",
        "lift_fresh",
        "embedding",
        "index",
        "index_select",
        "gather",
        "masked_fill",
        "masked_fill_",
        "triu",
        "tril",
        "_nnpack_available",
        "_local_scalar_dense",
        "item",
        "is_nonzero",
        "_reshape_alias",
        "_autocast_to_reduced_precision",
        "_autocast_to_full_precision",
        "eq",
        "ne",
        "lt",
        "le",
        "gt",
        "ge",
        "all",
        "any",
        "logical_not",
        "logical_and",
        "where",
        "isneginf",
        "isinf",
        "isnan",
        "relu",
        "relu_",
        "clamp",
        "clamp_min",
        "clamp_min_",
        "amax",
        "amin",
        "max",
        "min",
        # Forward max pooling selects values and indices. Comparisons are free
        # under this convention; backward scatter/add kernels are not included.
        "max_pool1d",
        "max_pool2d",
        "max_pool3d",
        "max_pool1d_with_indices",
        "max_pool2d_with_indices",
        "max_pool3d_with_indices",
        "adaptive_max_pool1d",
        "adaptive_max_pool2d",
        "adaptive_max_pool3d",
        # Coordinate transforms and padding only copy, select, or fill values.
        "pixel_shuffle",
        "pixel_unshuffle",
        "channel_shuffle",
        "native_channel_shuffle",
        "unfold",
        "im2col",
        "max_unpool2d",
        "max_unpool3d",
        "pad",
        "constant_pad_nd",
        "_pad_circular",
        "reflection_pad1d",
        "reflection_pad2d",
        "reflection_pad3d",
        "replication_pad1d",
        "replication_pad2d",
        "replication_pad3d",
    )
)

FLOP_COMPOSITES = frozenset(
    f"aten::{name}"
    for name in (
        "softmax",
        "_safe_softmax",
        "square",
        "square_",
        "absolute",
        "absolute_",
        "negative",
        "negative_",
        "multiply",
        "multiply_",
        "subtract",
        "subtract_",
        "divide",
        "divide_",
        "true_divide",
        "true_divide_",
        "log_softmax",
        "batch_norm",
        "_batch_norm_impl_index",
        "native_batch_norm",
        "layer_norm",
        "group_norm",
    )
)


# Only these audited forward formulas use two FLOPs per dense MAC. Do not
# convert the counter's total: its registry also accepts arbitrary FLOP formulas.
MAC_FORMULAS = frozenset(
    f"aten::{name}"
    for name in (
        "mm",
        "addmm",
        "addmm_",
        "bmm",
        "baddbmm",
        "baddbmm_",
        "addbmm",
        "addbmm_",
        "dot",
        "vdot",
        "mv",
        "addmv",
        "addmv_",
        "_scaled_mm",
        "convolution",
        "_convolution",
        "cudnn_convolution",
        "_slow_conv2d_forward",
        "convolution_overrideable",
        "_scaled_dot_product_efficient_attention",
        "_scaled_dot_product_flash_attention",
        "_scaled_dot_product_cudnn_attention",
        "_scaled_dot_product_flash_attention_for_cpu",
        "_flash_attention_forward",
        "_efficient_attention_forward",
    )
)

# These wrappers contribute through their constituent matrix/conv calls, not
# through formulas registered directly on the wrappers.
MAC_COMPOSITES = frozenset(
    f"aten::{name}"
    for name in (
        "linear",
        "matmul",
        "einsum",
        "conv1d",
        "conv2d",
        "conv3d",
        "_convolution_mode",
        "conv_transpose1d",
        "conv_transpose2d",
        "conv_transpose3d",
        "scaled_dot_product_attention",
        "_scaled_dot_product_attention_math",
    )
)

# Explicit exclusions under the matrix/conv MAC convention. Unfamiliar kernels
# must appear in uncovered_ops["macs"], not silently become zero-cost operations.
MAC_FREE_OPS = FLOP_FREE_OPS | frozenset(
    f"aten::{name}"
    for name in (
        "add",
        "add_",
        "sub",
        "mul",
        "div",
        "div_",
        "neg",
        "pow",
        "sqrt",
        "rsqrt",
        "abs",
        "exp",
        "log",
        "tanh",
        "sigmoid",
        "gelu",
        "silu",
        "softmax",
        "_softmax",
        "_safe_softmax",
        "log_softmax",
        "_log_softmax",
        "batch_norm",
        "_batch_norm_impl_index",
        "_native_batch_norm_legit",
        "_native_batch_norm_legit_no_training",
        "native_batch_norm",
        "cudnn_batch_norm",
        "miopen_batch_norm",
        "layer_norm",
        "native_layer_norm",
        "group_norm",
        "native_group_norm",
        "avg_pool1d",
        "avg_pool2d",
        "avg_pool3d",
        "adaptive_avg_pool1d",
        "adaptive_avg_pool2d",
        "adaptive_avg_pool3d",
        "_adaptive_avg_pool2d",
        "_adaptive_avg_pool3d",
        "mean",
        "sum",
        "lgamma",
        "special_gammaln",
        "dropout",
        "native_dropout",
        "col2im",
    )
)
if __name__ == "__main__":
    import json

    # Biased linear: batch * inputs * outputs MACs, plus one bias add/output.
    model = nn.Linear(4, 3)
    inputs = torch.ones(2, 4)
    result = calculate_model_complexity(model, inputs)
    assert result.params == 15
    assert result.macs == 24 and result.flops == 54
    assert result.uncovered_ops == {"macs": (), "flops": ()}
    assert model.training
    print(json.dumps(result.to_dict()))
