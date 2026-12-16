"""part4 · GEPA 接入层。

把 agent-skills-eval 的判分链路包成 GEPA 的 evaluator，同时保留三样东西：
  1. 编辑单元粒度（GEPA 的 component = 一个单元，不是整份 SKILL.md）
  2. 一次只改一个单元（evaluator 里做 diff 校验，改多了直接判 0）
  3. 数值门禁（G1—G5 在 evaluator 里先于分数生效）

这里不绑定任何具体 skill。--skill 指哪个目录，就读哪个目录的 SKILL.md，
配置按 skill 名落到 config/<skill-name>/。换 skill 不需要改代码。
一次要给多个 skill，用 multi.collect_targets（--skill 可重复、--skills-root 可扫描）。

入口见 gepa_opt.cli。
"""

__all__ = [
    "units",
    "ledger",
    "scoring",
    "gates",
    "evaluator",
    "runner",
    "repo",
    "state",
    "multi",
]
