"""把 grading.json 收敛成 scorecard：单元 × 严格通过率。

三个约定，都来自 skill-iteration-scoring.md：
  1. invalid 不是失败。judge 崩溃/漏判要先剔除，否则会把模型抖动记成 skill 退化。
  2. 通过采用 k-of-n 严格口径（n 次全过才算过），不做单次判定。
  3. 目标单元和守卫单元分开算。合成一个全局分，就回答不了"是谁起的作用"。

**全局分只有一个来源：benchmark.json 的 with_skill.pass_rate.mean。**
docs/artifact-contract.md 规定 "Means weight each completed eval run equally,
not each assertion equally"。自己按断言数加权算出来的数是另一个量：用例 A 挂 30 条、
用例 B 挂 3 条时，断言加权会让 A 主导 10 倍，run 等权各占 50%。
两个都叫「通过率」就会在跨轮比较时打架，所以这里只留仓库口径，
断言加权降级成参考值（assertion_rate），并且输出里标明 source。
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .ledger import Ledger

INVALID_MARKERS = (
    "judge returned unparseable response",
    "judge omitted this assertion result",
)
WEAK_MARKERS = ("judge did not provide concrete evidence",)


def classify_evidence(evidence: str) -> str:
    """valid / weak / invalid。"""
    text = (evidence or "").strip()
    for marker in INVALID_MARKERS:
        if marker in text:
            return "invalid"
    for marker in WEAK_MARKERS:
        if marker in text:
            return "weak"
    return "valid"


@dataclass
class UnitScore:
    unit_id: str
    passed: int = 0
    total: int = 0
    invalid: int = 0
    unstable: int = 0  # 采样里出现过 invalid，严格口径不再成立

    @property
    def rate(self) -> float | None:
        if self.total == 0:
            return None
        return self.passed / self.total

    def as_dict(self) -> dict:
        return {
            "unit": self.unit_id,
            "passed": self.passed,
            "total": self.total,
            "invalid": self.invalid,
            "unstable": self.unstable,
            "rate": None if self.rate is None else round(self.rate, 4),
        }


@dataclass
class Scorecard:
    units: dict[str, UnitScore] = field(default_factory=dict)
    # 没有落到任何 SKILL.md 单元的断言（refs 全指向 references/）。
    # 它们仍计入全局通过率，但不作为编辑候选，也不参与 G2 守卫。
    orphan: UnitScore = field(default_factory=lambda: UnitScore(unit_id="__unowned__"))
    global_passed: int = 0
    global_total: int = 0
    chars_before: int = 0
    chars_after: int = 0
    n_sample: int = 0
    invalid_runs: list[str] = field(default_factory=list)
    weak_asserts: list[str] = field(default_factory=list)
    details: dict[str, list[dict]] = field(default_factory=dict)  # label -> [{passed, evidence}]
    # 仓库口径：benchmark.json 的 run_summary.with_skill.pass_rate.mean（按 run 等权）。
    # 有值时它就是唯一的「全局通过率」；没有才退回断言加权，并在输出里标明来源。
    benchmark_rate: float | None = None
    rate_source: str = "assertions"  # benchmark | assertions

    @property
    def assertion_rate(self) -> float:
        """参考值：按断言等权。保留它是为了看单元级细节，不作为对外分数。"""
        return 0.0 if self.global_total == 0 else self.global_passed / self.global_total

    @property
    def global_rate(self) -> float:
        if self.benchmark_rate is not None:
            return self.benchmark_rate
        return self.assertion_rate

    @property
    def delta_chars(self) -> int:
        return self.chars_after - self.chars_before

    def unit_rate(self, unit_id: str) -> float | None:
        u = self.units.get(unit_id)
        return None if u is None else u.rate

    def as_dict(self) -> dict:
        return {
            "global": {
                "rate": round(self.global_rate, 4),
                "source": self.rate_source,
                "benchmark": None if self.benchmark_rate is None else round(self.benchmark_rate, 4),
                "assertion_weighted": {
                    "passed": self.global_passed,
                    "total": self.global_total,
                    "rate": round(self.assertion_rate, 4),
                },
            },
            "units": {k: v.as_dict() for k, v in sorted(self.units.items())},
            "orphan": self.orphan.as_dict(),
            "chars": {
                "before": self.chars_before,
                "after": self.chars_after,
                "delta": self.delta_chars,
            },
            "n_sample": self.n_sample,
            "invalid_runs": self.invalid_runs,
            "weak_asserts": self.weak_asserts,
        }


def _label_of(result: dict, ledger: Ledger) -> str | None:
    """优先用 grading 里回填的 label；没有就按断言原文反查。

    known 取台账里挂过的断言，而不是 assertions 字典——从 YAML 读回的台账
    不带断言全文，只有 label 列表，不能因此把整批断言丢掉。
    """
    label = result.get("label")
    # 有 label 就用 label。不在 known 里的归 orphan（只挂 references 的断言，
    # 或者台账还没覆盖的新断言）——它们仍要计入全局通过率，不能静默丢掉。
    if label:
        return label
    text = (result.get("text") or "").strip()
    if text:
        for lbl, a in ledger.assertions.items():
            if (a.get("text") or "").strip() == text:
                return lbl
    return None


def score_gradings(
    ledger: Ledger,
    gradings: dict[str, list[dict]],
    chars_before: int,
    chars_after: int,
    benchmark_rate: float | None = None,
) -> Scorecard:
    """gradings: case_id -> 该 case 的 n 份 grading.json（n 次采样）。

    benchmark_rate: 同一轮产物里 benchmark.json 的 with_skill.pass_rate.mean。
    给了就以它为准（仓库契约口径），没给才退回断言加权并在输出里标 source=assertions。
    """
    # 断言 -> 每份采样的 (passed, validity)
    observed: dict[str, list[tuple[bool, str, str]]] = {}
    invalid_runs: list[str] = []
    n_sample = 0

    for case_id, runs in gradings.items():
        n_sample = max(n_sample, len(runs))
        for ri, grading in enumerate(runs):
            results = grading.get("assertion_results") or []
            any_invalid = False
            for r in results:
                label = _label_of(r, ledger)
                if label is None:
                    continue
                validity = classify_evidence(str(r.get("evidence") or ""))
                if validity == "invalid":
                    any_invalid = True
                observed.setdefault(label, []).append(
                    (bool(r.get("passed")), validity, str(r.get("evidence") or ""))
                )
            if any_invalid:
                invalid_runs.append(f"{case_id}#{ri + 1}")

    card = Scorecard(chars_before=chars_before, chars_after=chars_after, n_sample=n_sample)
    card.invalid_runs = invalid_runs
    if benchmark_rate is not None:
        card.benchmark_rate = float(benchmark_rate)
        card.rate_source = "benchmark"

    # 逐单元、逐断言做严格通过
    for unit in ledger.units:
        us = UnitScore(unit_id=unit.id)
        for label in unit.asserts:
            samples = observed.get(label)
            card.details.setdefault(label, [])
            if not samples:
                continue
            valid = [s for s in samples if s[1] != "invalid"]
            us.invalid += len(samples) - len(valid)
            if len(valid) < len(samples):
                us.unstable += 1
            if not valid:
                continue
            strict_pass = all(s[0] for s in valid)
            us.total += 1
            us.passed += 1 if strict_pass else 0
            card.global_total += 1
            card.global_passed += 1 if strict_pass else 0
            for passed, validity, evidence in samples:
                if validity == "weak":
                    card.weak_asserts.append(label)
                card.details[label].append(
                    {"passed": passed, "validity": validity, "evidence": evidence[:300]}
                )
        if us.total > 0:
            card.units[unit.id] = us

    # 无归属断言：只算全局，不归属单元
    known = {label for unit in ledger.units for label in unit.asserts}
    for label, samples in observed.items():
        if label in known:
            continue
        valid = [s for s in samples if s[1] != "invalid"]
        card.orphan.invalid += len(samples) - len(valid)
        if not valid:
            continue
        strict_pass = all(s[0] for s in valid)
        card.orphan.total += 1
        card.orphan.passed += 1 if strict_pass else 0
        card.global_total += 1
        card.global_passed += 1 if strict_pass else 0

    return card


def asi_block(ledger: Ledger, card: Scorecard, limit: int = 8) -> str:
    """给反思模型的诊断文本：只给失败的断言和 judge 的原话，不给结论。"""
    lines: list[str] = []
    failures: list[tuple[str, list[dict]]] = []
    for label, samples in card.details.items():
        if not samples:
            continue
        if all(s["passed"] for s in samples if s["validity"] != "invalid"):
            continue
        units = ledger.unit_for_label(label)
        unit_id = units[0].id if units else "?"
        lines.append(f"[{unit_id}] {label}")
        for s in samples[:2]:
            lines.append(
                f"  - judge 判定 passed={s['passed']}｜证据：{s['evidence']}"
            )
        failures.append((label, samples))
        if len(failures) >= limit:
            break

    if not lines:
        if card.global_total == 0 and card.orphan.total == 0:
            return (
                "本轮没有任何可判断言（grading 里缺 label/refs，或 pack 为空），"
                "这一轮无法判断改动好坏——不要拿它做接受决定。"
            )
        return "本轮所有可判断言均通过；不要为了再涨一点而改动任何单元。"

    if card.rate_source == "benchmark":
        head = (
            f"全局通过率 {card.global_rate:.3f}（仓库口径 = benchmark.json 的 pass_rate.mean，"
            f"按用例等权）；断言加权参考 {card.global_passed}/{card.global_total}"
            f"={card.assertion_rate:.3f}。"
            f"失效采样 {len(card.invalid_runs)} 个（judge 崩溃或漏判，不计入失败）。\n"
        )
    else:
        head = (
            f"全局通过率 {card.global_rate:.3f}（断言加权：{card.global_passed}/{card.global_total}）。"
            "没读到同一轮的 benchmark.json，这个数和仓库报告的 pass_rate 不是同一口径，"
            "跨轮比较前请先确认产物完整。"
            f"失效采样 {len(card.invalid_runs)} 个。\n"
        )
    return head + "\n".join(lines)
