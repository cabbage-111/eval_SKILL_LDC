"""五道闸门。闸门先于比较：任一道不过，候选直接丢，不参与排名。

阈值不是拍的，是从分辨率倒推的：
  G1 的最小可辨增益 = 1 / (n_sample × 该单元的断言数)。
  n=3、单元挂 1 条断言时是 0.33，意味着"至少看到一次真实的 0→1 翻转"。
"""

from __future__ import annotations

from dataclasses import dataclass

from .scoring import Scorecard


@dataclass
class Budget:
    """字符预算。max_chars 为 None 表示不设绝对上限（只守单轮 Δ）。"""

    max_chars: int | None = None
    max_delta: int = 300
    min_delta: int = -400

    @classmethod
    def from_artifact(cls, total_chars: int, slack: int = 300) -> "Budget":
        """按这次实际注入的字符数定上限。不同 skill 体量差很多，不能共用一个常数。"""
        return cls(max_chars=total_chars + slack)


@dataclass
class GateResult:
    id: str
    name: str
    status: str  # pass | fail | blocked
    detail: str

    @property
    def ok(self) -> bool:
        return self.status == "pass"

    def as_dict(self) -> dict:
        return {"id": self.id, "name": self.name, "status": self.status, "detail": self.detail}


@dataclass
class Verdict:
    gates: list[GateResult]
    target_unit: str

    @property
    def accepted(self) -> bool:
        """blocked 不算过。没数据就是没数据，不能默认成通过。"""
        return all(g.ok for g in self.gates)

    @property
    def failed(self) -> list[GateResult]:
        return [g for g in self.gates if g.status != "pass"]

    def as_dict(self) -> dict:
        return {
            "target_unit": self.target_unit,
            "accepted": self.accepted,
            "failed_gate": self.failed[0].id if self.failed else None,
            "gates": [g.as_dict() for g in self.gates],
        }


def check_gates(
    before: Scorecard,
    after: Scorecard,
    target_unit: str,
    budget: Budget,
    asserts_in_target: int,
    n_sample: int,
    dimensions_before: dict[str, float] | None = None,
    dimensions_after: dict[str, float] | None = None,
    holdout_before: float | None = None,
    holdout_after: float | None = None,
) -> Verdict:
    gates: list[GateResult] = []

    # ── G1 目标单元必须有可辨增益 ──────────────────────────────────────
    b = before.unit_rate(target_unit)
    a = after.unit_rate(target_unit)
    if b is None or a is None:
        gates.append(
            GateResult("G1", "目标单元可辨增益", "blocked", f"{target_unit} 没有有效断言结果")
        )
    else:
        need = 1.0 / max(1, n_sample * max(1, asserts_in_target))
        gain = a - b
        gates.append(
            GateResult(
                "G1",
                "目标单元可辨增益",
                "pass" if gain >= need else "fail",
                f"{target_unit}: {b:.2f} → {a:.2f}（增益 {gain:+.2f}，门槛 +{need:.2f}）",
            )
        )

    # ── G2 其余单元严格不降 ────────────────────────────────────────────
    dropped: list[str] = []
    for uid, ua in after.units.items():
        if uid == target_unit:
            continue
        ub = before.units.get(uid)
        if ub is None or ub.rate is None or ua.rate is None:
            continue
        if ua.rate < ub.rate:
            dropped.append(f"{uid} {ub.rate:.2f}→{ua.rate:.2f}")
    gates.append(
        GateResult(
            "G2",
            "守卫单元不降",
            "pass" if not dropped else "fail",
            "全部持平或上升" if not dropped else "下降：" + "；".join(dropped[:5]),
        )
    )

    # ── G3 维度不降（0.3 缓冲）─────────────────────────────────────────
    if not dimensions_before or not dimensions_after:
        gates.append(GateResult("G3", "维度守卫", "blocked", "本轮没有 dimension_results"))
    else:
        bad = []
        for dim, vb in dimensions_before.items():
            va = dimensions_after.get(dim)
            if va is None:
                continue
            if va < vb - 0.3:
                bad.append(f"{dim} {vb:.1f}→{va:.1f}")
        gates.append(
            GateResult(
                "G3",
                "维度守卫",
                "pass" if not bad else "fail",
                "无维度跌破 0.3 缓冲" if not bad else "跌破：" + "；".join(bad),
            )
        )

    # ── G4 字符预算 ────────────────────────────────────────────────────
    delta = after.delta_chars
    over = budget.max_chars is not None and after.chars_after > budget.max_chars
    too_big = delta > budget.max_delta
    too_small = delta < budget.min_delta
    limit = "未设" if budget.max_chars is None else str(budget.max_chars)
    detail = (
        f"{after.chars_before} → {after.chars_after}（Δ{delta:+d}，"
        f"上限 {limit}，单轮 Δ∈[{budget.min_delta:+d}, {budget.max_delta:+d}]）"
    )
    gates.append(
        GateResult(
            "G4",
            "字符预算",
            "fail" if (over or too_big or too_small) else "pass",
            detail,
        )
    )

    # ── G5 留出集不降 ──────────────────────────────────────────────────
    if holdout_before is None or holdout_after is None:
        gates.append(
            GateResult(
                "G5",
                "留出集不降",
                "blocked",
                "没有 holdout 数据。按现有规格，这一道永远 blocked，候选只能产出 undecided",
            )
        )
    else:
        gates.append(
            GateResult(
                "G5",
                "留出集不降",
                "pass" if holdout_after >= holdout_before else "fail",
                f"holdout {holdout_before:.2f} → {holdout_after:.2f}",
            )
        )

    return Verdict(gates=gates, target_unit=target_unit)
