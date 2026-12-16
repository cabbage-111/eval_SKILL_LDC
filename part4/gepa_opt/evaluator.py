"""GEPA evaluator：把「候选单元文本」变成一个分数 + 一段可反思的诊断。

接口对齐 gepa.optimize_anything：
    evaluator(candidate, example) -> (score, info)

三件 GEPA 本身不管、但这里必须管的事：
  1. 一次只改一个单元。候选相对 baseline 改了 ≥2 个块 → 直接 -1，不跑模型。
  2. 字符预算先于打分。超预算的候选不进评测队列，省掉一次 target+judge 调用。
  3. 闸门结论写进 info，但不让 G5 的 blocked 把分数压成常数 0 ——
     否则 GEPA 拿不到任何可比较的信号，整个搜索退化成随机游走。
     `score` 只对 G1/G2/G4 负责；`info["verdict"]` 才是接受与否的完整依据。
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .gates import Budget, Verdict, check_gates
from .ledger import Ledger
from .runner import Runner
from .scoring import Scorecard, asi_block, score_gradings
from .units import Artifact, headings_of

REJECT_SCORE = -1.0


@dataclass
class Baseline:
    texts: dict[str, str]  # unit_id -> 原文
    card: Scorecard
    total_chars: int
    dimensions: dict[str, float] = field(default_factory=dict)
    rate_source: str = "assertions"  # benchmark | assertions，告诉人这个基线分是哪来的


@dataclass
class SkillEvaluator:
    ledger: Ledger
    artifact: Artifact
    runner: Runner
    baseline: Baseline
    target_unit: str
    budget: Budget
    n_sample: int = 3
    holdout_before: float | None = None
    _calls: int = field(default=0, init=False)
    _history: list[dict] = field(default_factory=list, init=False)

    # ── 候选校验 ──────────────────────────────────────────────────────────

    def _normalize(self, candidate) -> tuple[dict[str, str] | None, str | None]:
        """接受 {unit_id: 文本}；整段字符串一律拒绝（没法归因到单元）。"""
        if isinstance(candidate, str):
            return None, (
                "候选是整份文本而非单元字典。请用 seed_candidate={unit_id: 段落文本}，"
                "否则无法定位改动位置，归因与回滚都会失效。"
            )
        if not isinstance(candidate, dict):
            return None, f"候选类型不支持：{type(candidate).__name__}"
        unknown = [k for k in candidate if k not in {u.id for u in self.ledger.units}]
        if unknown:
            return None, f"候选里出现台账外的单元 id：{', '.join(unknown[:5])}"
        return {k: str(v) for k, v in candidate.items()}, None

    def _diff_units(self, texts: dict[str, str]) -> list[str]:
        changed = []
        for uid, text in texts.items():
            if text != self.baseline.texts.get(uid):
                changed.append(uid)
        return changed

    def _splice(self, texts: dict[str, str]) -> dict[str, str]:
        replacements: dict[str, dict[int, str]] = {}
        for unit in self.ledger.units:
            if unit.id not in texts or unit.block_index is None:
                continue
            if texts[unit.id] == self.baseline.texts.get(unit.id):
                continue
            replacements.setdefault(unit.file, {})[unit.block_index] = texts[unit.id]
        return self.artifact.splice(replacements)

    def _heading_guard(self, texts: dict[str, str]) -> str | None:
        """候选不许动标题行 —— 与 revise.self_check 的第一条同一条判据。

        小节粒度的块区间是由标题位置定义的：候选把某个标题增删改，
        下一轮切出来的单元就跟台账对不上，归因与回滚同时失效。
        revise 那边是靠自检拦下来的，optimize 这边必须在跑模型之前拦。
        """
        for unit in self.ledger.units:
            if unit.id not in texts or unit.block_index is None:
                continue
            if texts[unit.id] == self.baseline.texts.get(unit.id):
                continue
            block = self.artifact.blocks(unit.file)[unit.block_index]
            old, new = headings_of(block.text), headings_of(texts[unit.id])
            if old != new:
                return (
                    f"{unit.id} 的候选改动了标题行（{len(old)} → {len(new)} 个）。"
                    "标题是分节的骨架，改了下一轮就切不出同样的单元，归因和回滚都会失效。"
                )
        return None

    # ── 主入口 ────────────────────────────────────────────────────────────

    def __call__(self, candidate, example=None) -> tuple[float, dict]:
        self._calls += 1
        texts, problem = self._normalize(candidate)
        if problem:
            self._record(REJECT_SCORE, problem)
            return REJECT_SCORE, {"rejected": problem, "feedback": problem}

        assert texts is not None
        merged = {**self.baseline.texts, **texts}
        changed = self._diff_units(merged)

        if len(changed) > 1:
            msg = (
                f"一次改了 {len(changed)} 个单元（{', '.join(changed[:4])}）。"
                "本轮规格要求单轮只动一个判断点，否则涨了无法归因。"
            )
            self._record(REJECT_SCORE, msg)
            return REJECT_SCORE, {"rejected": msg, "feedback": msg, "changed": changed}

        heading_problem = self._heading_guard(merged)
        if heading_problem:
            self._record(REJECT_SCORE, heading_problem)
            return REJECT_SCORE, {"rejected": heading_problem, "feedback": heading_problem}

        new_texts = self._splice(merged)
        chars_after = sum(len(t) for t in new_texts.values())

        # 预算预检：省掉一次模型调用
        if self.budget.max_chars is not None and chars_after > self.budget.max_chars:
            msg = f"字符 {chars_after} 超过硬上限 {self.budget.max_chars}，未提交评测。"
            self._record(REJECT_SCORE, msg)
            return REJECT_SCORE, {"rejected": msg, "feedback": msg}

        gradings = self.runner.run(new_texts)
        card = score_gradings(
            self.ledger,
            gradings,
            chars_before=self.baseline.total_chars,
            chars_after=chars_after,
            # 全局分一律取仓库口径（benchmark.json 的 pass_rate.mean），
            # 不再按断言数自己加权，否则与主流程的报告不可比。
            benchmark_rate=getattr(self.runner, "last_benchmark_rate", None),
        )
        if not card.units:
            msg = "评测没有产生可用的断言结果（judge 全部失效或 pack 为空）。"
            self._record(REJECT_SCORE, msg)
            return REJECT_SCORE, {"rejected": msg, "feedback": msg}

        verdict = self._verdict(card)
        score = self._score(card, verdict, changed)
        info = {
            "score": score,
            "changed_units": changed,
            "scores": card.as_dict(),
            "verdict": verdict.as_dict(),
            "feedback": self._feedback(card, verdict, changed),
        }
        self._record(score, "; ".join(f"{g.id}={g.status}" for g in verdict.gates), info)
        return score, info

    # ── 打分 ──────────────────────────────────────────────────────────────

    def _verdict(self, card: Scorecard) -> Verdict:
        unit = next((u for u in self.ledger.units if u.id == self.target_unit), None)
        if unit is None:
            raise KeyError(f"台账里没有单元 {self.target_unit}")
        return check_gates(
            before=self.baseline.card,
            after=card,
            target_unit=self.target_unit,
            budget=self.budget,
            asserts_in_target=len(unit.asserts),
            n_sample=self.n_sample,
            dimensions_before=self.baseline.dimensions or None,
            dimensions_after=None,  # 维度分要等 judge 产出，当前 grading 里未必有
            holdout_before=self.holdout_before,
            holdout_after=None,
        )

    def _score(self, card: Scorecard, verdict: Verdict, changed: list[str]) -> float:
        """连续分数，只在 G1/G2/G4 上扣分。G3/G5 的 blocked 不影响排序。"""
        base = card.unit_rate(self.target_unit)
        if base is None:
            base = card.global_rate

        penalties = 0.0
        for g in verdict.gates:
            if g.id == "G1" and g.status == "fail":
                penalties += 0.2
            elif g.id == "G2" and g.status == "fail":
                n_drop = max(1, g.detail.count("→"))
                penalties += 0.1 * n_drop
            elif g.id == "G4" and g.status == "fail":
                penalties += 0.5

        # 同分时偏好更省字符的候选：你的失效方向是膨胀，不是不够
        brevity = 0.0
        if card.delta_chars <= 0:
            brevity = 0.01
        elif card.delta_chars < self.budget.max_delta:
            brevity = 0.005 * (1 - card.delta_chars / self.budget.max_delta)

        return round(max(0.0, base - penalties) + brevity, 4)

    def _feedback(self, card: Scorecard, verdict: Verdict, changed: list[str]) -> str:
        head = []
        if changed:
            head.append(f"本轮改动的单元：{', '.join(changed)}")
        head.append(f"字符：{card.chars_before} → {card.chars_after}（Δ{card.delta_chars:+d}）")
        for g in verdict.gates:
            head.append(f"{g.id} {g.name}：{g.status} — {g.detail}")
        if verdict.gates and any(g.id == "G5" and g.status == "blocked" for g in verdict.gates):
            head.append(
                "注意：G5 因为没有 holdout 数据处于 blocked。本轮分数只用于搜索排序，"
                "不能当作「可以接受」的依据。"
            )
        return "\n".join(head) + "\n\n" + asi_block(self.ledger, card)

    def _record(self, score: float, note: str, info: dict | None = None) -> None:
        self._history.append({"call": self._calls, "score": score, "note": note})

    # ── 对外 ──────────────────────────────────────────────────────────────

    @property
    def history(self) -> list[dict]:
        return list(self._history)


def _unit_texts(ledger: Ledger, artifact: Artifact) -> dict[str, str]:
    texts: dict[str, str] = {}
    for unit in ledger.units:
        if unit.block_index is None:
            continue
        texts[unit.id] = artifact.blocks(unit.file)[unit.block_index].text
    return texts


def build_baseline_from(
    ledger: Ledger,
    artifact: Artifact,
    gradings: dict[str, list[dict]],
    dimensions: dict[str, float] | None = None,
    benchmark_rate: float | None = None,
) -> Baseline:
    """用一份已有的 grading 建 before 侧。

    这是「接在测试后面」的关键：上一轮评测的结果直接当基线，
    不再为了拿基线而重跑一遍。optimize 的第一步因此是零模型调用。

    benchmark_rate 传同一轮产物里的 benchmark.json 通过率；
    给了就和主流程同源，没给则退回断言加权（输出里会标出来）。
    """
    if not gradings:
        raise RuntimeError(
            "这份测试产物里没有 with_skill 的 grading.json。"
            "检查路径是否指到了 workspace / iteration-N，以及那一轮是否真的跑完。"
        )
    card = score_gradings(
        ledger,
        gradings,
        chars_before=artifact.total_chars(),
        chars_after=artifact.total_chars(),
        benchmark_rate=benchmark_rate,
    )
    return Baseline(
        texts=_unit_texts(ledger, artifact),
        card=card,
        total_chars=artifact.total_chars(),
        dimensions=dimensions or {},
        rate_source=card.rate_source,
    )


def build_baseline(
    ledger: Ledger,
    artifact: Artifact,
    runner: Runner,
    dimensions: dict[str, float] | None = None,
) -> Baseline:
    """没有历史产物时，用未改动的原文实跑一遍。runner 不可用时抛错，不伪造基线。"""
    gradings = runner.run({})
    return build_baseline_from(
        ledger,
        artifact,
        gradings,
        dimensions=dimensions,
        benchmark_rate=getattr(runner, "last_benchmark_rate", None),
    )
