"""GEPA 调用层：一次只优化一个编辑单元。

这里的核心不是"怎么调 GEPA"，而是"怎么让它只碰一个判断点"：

  外层循环（本文件）逐单元推进，内层 GEPA 的 seed_candidate 只有这一个组件。
  评测时其余单元由 baseline 文本补齐，所以模型看到的仍是一份完整 SKILL.md。

  这样就不需要指望 GEPA 自觉遵守"一次只改一处"——它的搜索空间本来就只有一个
  组件的文本，想改别处也无从改起。evaluator 里那道 diff 校验是第二层防线。

GEPA 未安装时，import 会失败。这里不静默降级：没有 GEPA 就没有搜索，直接报错。
"""

from __future__ import annotations

import inspect
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .evaluator import SkillEvaluator
from .gates import Verdict, check_gates
from .ledger import Ledger
from .scoring import Scorecard, score_gradings


@dataclass
class UnitRun:
    unit_id: str
    best_text: str
    score: float
    card: Scorecard | None = None
    verdict: Verdict | None = None
    info: dict = field(default_factory=dict)
    raw: Any = None


def materialize_candidate(
    artifact: Any,
    unit: Any,
    best_text: str,
    out_root: Path,
    force: bool = False,
) -> Path:
    """把最优候选写成一份 skill 副本，交给下一步（revise / 手改 / 复评）。

    走的是 revise 的同一条 `splice` + `write_variant`：
    单元粒度是标题小节，所以这里拼出来的文件和 revise 改同一节的结果逐字节相同。
    不覆盖原目录，也不删已有目录（force=False 时目录已存在就报错），
    回滚素材留不留由调用方决定。
    """
    from .revise import write_variant

    if unit.block_index is None:
        raise ValueError(f"{unit.id} 没有定位到文本块，写不出去")
    new_text = artifact.splice({unit.file: {unit.block_index: best_text}})[unit.file]
    write_variant(Path(artifact.root), Path(out_root), unit.file, new_text, force=force)
    return Path(out_root)


def gepa_available() -> tuple[bool, str]:
    try:
        import gepa  # noqa: F401

        version = getattr(gepa, "__version__", "unknown")
        return True, str(version)
    except Exception as e:  # noqa: BLE001
        return False, f"{type(e).__name__}: {e}"


def _build_config(run_dir: str, max_proposals: int, reflection_lm: str | None):
    """按已安装版本的签名构造 config；构造不出来就返回 None 用默认值。

    GEPA 的 config 类在不同版本里叫 OptimizeAnythingConfig / GEPAConfig，
    内层字段也改过名。这里只做"能传就传"，不猜。
    """
    try:
        from gepa.optimize_anything import OptimizeAnythingConfig as Cfg  # type: ignore
    except Exception:  # noqa: BLE001
        try:
            from gepa import GEPAConfig as Cfg  # type: ignore
        except Exception:  # noqa: BLE001
            return None

    kwargs: dict[str, Any] = {}
    try:
        sig = inspect.signature(Cfg)
        params = set(sig.parameters)
    except (TypeError, ValueError):
        params = set()

    if "run_dir" in params:
        kwargs["run_dir"] = run_dir
    if "max_candidate_proposals" in params:
        kwargs["max_candidate_proposals"] = max_proposals
    if "max_evals" in params:
        kwargs["max_evals"] = max_proposals
    if "reflection_lm" in params and reflection_lm:
        kwargs["reflection_lm"] = reflection_lm
    if "reflection" in params and reflection_lm:
        try:
            from gepa.optimize_anything import ReflectionConfig  # type: ignore

            kwargs["reflection"] = ReflectionConfig(reflection_lm=reflection_lm)
        except Exception:  # noqa: BLE001
            pass

    try:
        return Cfg(**kwargs)
    except Exception:  # noqa: BLE001
        return None


def optimize_unit(
    ledger: Ledger,
    evaluator: SkillEvaluator,
    unit_id: str,
    *,
    objective: str,
    background: str,
    max_proposals: int = 20,
    reflection_lm: str | None = None,
    run_dir: str = "part4/runs",
    trainset: list | None = None,
    valset: list | None = None,
) -> UnitRun:
    """让 GEPA 在单个单元的文本空间里搜一轮，返回它找到的最佳候选。"""
    ok, detail = gepa_available()
    if not ok:
        raise RuntimeError(
            "没有可用的 gepa。安装后再跑：\n"
            "  <你的 python> -m pip install gepa\n"
            f"（当前导入失败原因：{detail}）"
        )

    from gepa.optimize_anything import optimize_anything  # type: ignore

    seed_text = evaluator.baseline.texts.get(unit_id, "")
    seed = {unit_id: seed_text}
    cfg = _build_config(run_dir=run_dir, max_proposals=max_proposals, reflection_lm=reflection_lm)

    kwargs: dict[str, Any] = {
        "seed_candidate": seed,
        "evaluator": evaluator,
        "objective": objective,
        "background": background,
        "dataset": trainset,
        "valset": valset,
        "config": cfg,
    }

    # 不同版本对 dataset/trainset 的命名不同，按签名过滤，别硬塞。
    try:
        params = set(inspect.signature(optimize_anything).parameters)
    except (TypeError, ValueError):
        params = set(kwargs)
    if "trainset" in params and "trainset" not in kwargs:
        kwargs["trainset"] = trainset
    filtered = {k: v for k, v in kwargs.items() if k in params}
    dropped = sorted(set(kwargs) - set(filtered))

    result = optimize_anything(**filtered)

    best = getattr(result, "best_candidate", None) or getattr(result, "best", None) or seed
    if isinstance(best, str):
        best_text = best
    elif isinstance(best, dict):
        best_text = best.get(unit_id) or next(iter(best.values()), seed_text)
    else:
        best_text = seed_text

    score = float(getattr(result, "best_score", 0.0) or 0.0)
    info: dict[str, Any] = {"dropped_kwargs": dropped}

    # 用最终候选再算一次 scorecard，拿到可读的闸门结论
    card = None
    verdict = None
    if best_text != seed_text:
        _, eval_info = evaluator({unit_id: best_text})
        info.update({k: v for k, v in eval_info.items() if k != "feedback"})
        info["feedback"] = eval_info.get("feedback", "")

    return UnitRun(unit_id=unit_id, best_text=best_text, score=score, card=card, verdict=verdict, info=info, raw=result)
