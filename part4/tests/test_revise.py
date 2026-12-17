"""revise 的离线测试：不需要 yaml、不需要模型、不需要 dist/cli.js。

覆盖的点都是「会静默改坏文件」的地方：模块边界、拼接保真、自检拦截。
"""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from gepa_opt import revise
from gepa_opt.revise import (
    Module,
    Section,
    attribute,
    pick_module,
    self_check,
    splice,
    split_file_modules,
    split_modules,
    strip_fence,
)

SKILL = """---
name: demo-skill
description: 演示用 skill，用来验证模块切分
---

# 演示

前言段落。

## 1. 核心任务

核心任务正文。

- 要点 A
- 要点 B

## 2. 目标设计判断

目标判断正文第一段。

### 2.1 三层结果

三层的正文。

### 2.2 表达与证据

表达的正文。

## 3. 交付与状态

交付正文。
"""

NAMES = ["首段", "核心任务", "目标设计判断", "交付与状态"]

# references 里的小节故意放在 ### —— 真实 case 就是这样：
# 合并到 ## 会一次吃掉大半个文件，归因就废了。
REF = """# 交接与审查

交接说明导语。

## 1. 背景

背景合并说明。

### 1.1 背景、对象与约束

背景正文。

### 1.2 已取得资料

资料正文。

### 1.3 目标与证据表

证据表正文。

## 2. 审查

审查正文。
"""

REF_SECTIONS = [
    Section(file="SKILL.md", name="首段"),
    Section(file="SKILL.md", name="核心任务"),
    Section(file="SKILL.md", name="目标设计判断"),
    Section(file="SKILL.md", name="交付与状态"),
    Section(file="references/handoff.md", name="首段"),
    Section(file="references/handoff.md", name="1.1 背景、对象与约束"),
    Section(file="references/handoff.md", name="1.2 已取得资料"),
    Section(file="references/handoff.md", name="1.3 目标与证据表"),
    Section(file="references/handoff.md", name="2. 审查"),
]



def _doc() -> dict:
    return {
        "cases": [
            {
                "id": "c1",
                "assertions": [
                    {
                        "label": "a1",
                        "text": "目标要区分三层结果",
                        "refs": [
                            {
                                "file": "SKILL.md",
                                "section": "目标设计判断",
                                "quote": "目标判断正文第一段",
                            }
                        ],
                        "_passed": False,
                        "_evidence": "答卷没有分开写",
                    },
                    {
                        "label": "a2",
                        "text": "表达要含对象与情境",
                        "refs": [
                            {
                                "file": "SKILL.md",
                                "section": "目标设计判断",
                                "quote": "表达的正文",
                            }
                        ],
                        "_passed": False,
                        "_evidence": "只写了动词",
                    },
                    {
                        "label": "a3",
                        "text": "证据表七列",
                        "refs": [
                            {
                                "file": "references/handoff.md",
                                "section": "1.3 目标与证据表",
                                "quote": "证据表正文",
                            }
                        ],
                        "_passed": False,
                        "_evidence": "少两列",
                    },
                    {
                        "label": "a4",
                        "text": "交付前留确认点",
                        "refs": [
                            {
                                "file": "SKILL.md",
                                "section": "交付与状态",
                                "quote": "交付正文",
                            }
                        ],
                        "_passed": True,
                        "_evidence": "有",
                    },
                ],
            }
        ]
    }


class TestModuleSplit(unittest.TestCase):
    def test_boundaries(self):
        mods = {m.name: m for m in split_modules(SKILL, NAMES)}
        self.assertTrue(all(m.found for m in mods.values()))

        self.assertIn("核心任务正文", mods["核心任务"].body)
        self.assertIn("目标判断正文第一段", mods["目标设计判断"].body)
        self.assertNotIn("交付正文", mods["目标设计判断"].body)
        self.assertIn("表达与证据", mods["目标设计判断"].body)

    def test_first_section_is_under_h1(self):
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["首段"]
        self.assertEqual(m.level, 1)
        # start 已在 H1 行之后，heading 必须留空：否则 splice 会把 H1 拼两遍
        self.assertEqual(m.heading, "")
        self.assertIn("前言段落", m.body)
        self.assertNotIn("核心任务", m.body)
        self.assertNotIn("name: demo-skill", m.body)

    def test_first_section_splice_keeps_single_h1(self):
        """回归：首段改写后 H1 只能有一个。"""
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["首段"]
        out = splice(SKILL, m, "改写后的前言。\n")
        self.assertEqual(out.count("# 演示"), 1)
        self.assertIn("改写后的前言。", out)
        self.assertIn("## 1. 核心任务", out)

    def test_missing_module_marked(self):
        mods = split_modules(SKILL, ["不存在的模块"])
        self.assertFalse(mods[0].found)

    def test_number_prefix_tolerated(self):
        mods = split_modules(SKILL, ["1. 核心任务"])
        self.assertTrue(mods[0].found)
        self.assertEqual(mods[0].level, 2)

    def test_h2_swallows_child_h3(self):
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["目标设计判断"]
        self.assertIn("### 2.1", m.body)
        self.assertIn("### 2.2", m.body)


class TestMultiFileSplit(unittest.TestCase):
    def test_leaf_heading_stays_leaf(self):
        """case 按最小标题分：命中 ### 就不能退到 ##。"""
        mods = {m.name: m for m in split_file_modules(REF, "references/handoff.md", ["1.1 背景、对象与约束"])}
        m = mods["1.1 背景、对象与约束"]
        self.assertEqual(m.level, 3)
        self.assertIn("背景正文", m.body)
        self.assertNotIn("资料正文", m.body)
        self.assertNotIn("背景合并说明", m.body)

    def test_parent_not_swallowed(self):
        mods = {m.name: m for m in split_file_modules(REF, "references/handoff.md", ["2. 审查"])}
        m = mods["2. 审查"]
        self.assertEqual(m.level, 2)
        self.assertNotIn("资料正文", m.body)

    def test_exact_beats_substring(self):
        """`2. 审查` 不该被 `# 交接与审查` 抢走。"""
        mods = split_file_modules(REF, "references/handoff.md", ["2. 审查"])
        self.assertIn("## 2. 审查", mods[0].heading)
        self.assertEqual(mods[0].level, 2)

    def test_same_name_in_two_files(self):
        """两个文件都有「首段」，必须各切各的，不能互相覆盖。"""
        skill = split_file_modules(SKILL, "SKILL.md", ["首段"])[0]
        ref = split_file_modules(REF, "references/handoff.md", ["首段"])[0]
        self.assertIn("前言段落", skill.body)
        self.assertIn("交接说明导语", ref.body)
        self.assertNotEqual(skill.body, ref.body)

    def test_module_carries_file(self):
        m = split_file_modules(REF, "references/handoff.md", ["1.2 已取得资料"])[0]
        self.assertEqual(m.file, "references/handoff.md")
        self.assertEqual(m.as_dict()["file"], "references/handoff.md")

    def test_missing_marked_with_file(self):
        m = split_file_modules(REF, "references/handoff.md", ["不存在的小节"])[0]
        self.assertFalse(m.found)
        self.assertEqual(m.file, "references/handoff.md")


class TestSplice(unittest.TestCase):
    def test_only_target_changes(self):
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["目标设计判断"]
        new_body = m.body.replace("目标判断正文第一段。", "目标判断正文第一段（改写）。")
        out = splice(SKILL, m, new_body)

        self.assertIn("目标判断正文第一段（改写）", out)
        self.assertEqual(out[: m.start], SKILL[: m.start])
        self.assertEqual(out[m.start + len(m.heading) + len(new_body) :], SKILL[m.end :])

    def test_heading_preserved(self):
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["目标设计判断"]
        out = splice(SKILL, m, "全新正文。\n")
        self.assertIn("## 2. 目标设计判断\n", out)

    def test_idempotent(self):
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["目标设计判断"]
        self.assertEqual(splice(SKILL, m, m.body), SKILL)

    def test_preserves_leading_blank(self):
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["目标设计判断"]
        out = splice(SKILL, m, m.body.lstrip("\n"))
        self.assertEqual(out, SKILL)
        self.assertIn("## 2. 目标设计判断\n\n", out)

    def test_preserves_trailing_blank(self):
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["目标设计判断"]
        out = splice(SKILL, m, m.body.rstrip("\n"))
        self.assertIn("\n\n## 3. 交付与状态", out)

    def test_model_output_without_leading_newline(self):
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["目标设计判断"]
        out = splice(SKILL, m, "### 2.1 三层结果\n\n改写后的正文。")
        self.assertIn("## 2. 目标设计判断\n\n### 2.1", out)
        self.assertIn("改写后的正文。\n\n## 3. 交付与状态", out)


class TestSelfCheck(unittest.TestCase):
    def setUp(self):
        self.m = {x.name: x for x in split_modules(SKILL, NAMES)}["目标设计判断"]

    def test_accepts_normal_edit(self):
        body = self.m.body + "\n补充：三层结果须分列。\n"
        self.assertEqual(self_check(SKILL, self.m, body, 300), [])

    def test_rejects_same_level_heading(self):
        body = self.m.body + "\n## 偷偷加的一级\n正文\n"
        problems = self_check(SKILL, self.m, body, 300)
        self.assertTrue(any("标题行有变动" in p for p in problems))

    def test_rejects_new_child_heading(self):
        body = self.m.body + "\n#### 更细的一层\n细节\n"
        problems = self_check(SKILL, self.m, body, 300)
        self.assertTrue(any("标题行有变动" in p for p in problems))

    def test_rejects_budget(self):
        body = self.m.body + "扩" * 400
        problems = self_check(SKILL, self.m, body, 300)
        self.assertTrue(any("超出预算" in p for p in problems))

    def test_rejects_empty(self):
        self.assertTrue(self_check(SKILL, self.m, "   ", 300))

    def test_rejects_unclosed_fence(self):
        body = self.m.body + "\n```\n没闭合\n"
        self.assertTrue(any("围栏" in p for p in self_check(SKILL, self.m, body, 300)))

    def test_rejects_child_heading_rewrite(self):
        body = self.m.body.replace("### 2.2 表达与证据", "### 2.2 表达与证据（改）")
        problems = self_check(SKILL, self.m, body, 300)
        self.assertTrue(any("标题行有变动" in p for p in problems))

    def test_child_heading_paragraph_edit_ok(self):
        body = self.m.body.replace("表达的正文。", "表达的正文（补充判据）。")
        self.assertEqual(self_check(SKILL, self.m, body, 300), [])


def _all_modules() -> list[Module]:
    out: list[Module] = []
    for s in REF_SECTIONS:
        text = SKILL if s.file == "SKILL.md" else REF
        out.extend(split_file_modules(text, s.file, [s.name]))
    return out


class TestAttribute(unittest.TestCase):
    def test_failures_land_on_module(self):
        mods = split_modules(SKILL, NAMES)
        mods, unowned = attribute(_doc(), mods)
        by = {m.name: m for m in mods}

        self.assertEqual(len(by["目标设计判断"].failed), 2)
        self.assertEqual(len(by["交付与状态"].failed), 0)
        self.assertEqual(by["交付与状态"].covered, 1)
        self.assertEqual([a["label"] for a in unowned], ["a3"])

    def test_failure_lands_in_reference_file(self):
        """声明了 references 小节之后，a3 就不该再是 unowned。"""
        mods, unowned = attribute(_doc(), _all_modules())
        by = {(m.file, m.name): m for m in mods}
        target = by[("references/handoff.md", "1.3 目标与证据表")]
        self.assertEqual([a["label"] for a in target.failed], ["a3"])
        self.assertEqual(unowned, [])

    def test_same_section_name_in_two_files_kept_apart(self):
        doc = {
            "cases": [
                {
                    "assertions": [
                        {
                            "label": "r1",
                            "text": "交接要写清对象",
                            "refs": [
                                {
                                    "file": "references/handoff.md",
                                    "section": "1.2 已取得资料",
                                    "quote": "资料正文",
                                }
                            ],
                            "_passed": False,
                            "_evidence": "没写",
                        }
                    ]
                }
            ]
        }
        mods, _ = attribute(doc, _all_modules())
        hit = [(m.file, m.name) for m in mods if m.failed]
        self.assertEqual(hit, [("references/handoff.md", "1.2 已取得资料")])

    def test_pick_worst(self):
        mods, _ = attribute(_doc(), split_modules(SKILL, NAMES))
        self.assertEqual(pick_module(mods).name, "目标设计判断")

    def test_pick_worst_can_be_in_references(self):
        """一轮只改一处：哪个小节挂得多就改哪个，不分文件。"""
        doc = {
            "cases": [
                {
                    "assertions": [
                        {
                            "label": f"r{i}",
                            "text": "证据表要七列",
                            "refs": [
                                {
                                    "file": "references/handoff.md",
                                    "section": "1.3 目标与证据表",
                                    "quote": "证据表正文",
                                }
                            ],
                            "_passed": False,
                            "_evidence": "少列",
                        }
                        for i in range(3)
                    ]
                }
            ]
        }
        mods, _ = attribute(doc, _all_modules())
        picked = pick_module(mods)
        self.assertEqual(picked.file, "references/handoff.md")
        self.assertEqual(picked.name, "1.3 目标与证据表")

    def test_pick_returns_none_when_nothing_failed(self):
        doc = _doc()
        for a in doc["cases"][0]["assertions"]:
            a["_passed"] = True
        mods, _ = attribute(doc, split_modules(SKILL, NAMES))
        self.assertIsNone(pick_module(mods))

    def test_pick_by_explicit_name(self):
        mods, _ = attribute(_doc(), split_modules(SKILL, NAMES))
        self.assertEqual(pick_module(mods, "交付").name, "交付与状态")

    def test_pick_by_file(self):
        mods, _ = attribute(_doc(), _all_modules())
        self.assertEqual(pick_module(mods, "handoff").file, "references/handoff.md")


class TestStripFence(unittest.TestCase):
    def test_plain(self):
        self.assertEqual(strip_fence("正文\n"), "正文")

    def test_fenced(self):
        self.assertEqual(strip_fence("```markdown\n正文\n```"), "正文")

    def test_fenced_no_lang(self):
        self.assertEqual(strip_fence("```\n正文\n```"), "正文")


SKILL_GRADINGS = {
    "c1": [
        {
            "assertion_results": [
                {
                    "label": "a1",
                    "text": "目标要区分三层结果",
                    "passed": False,
                    "evidence": "答卷没有分开写",
                    "refs": [
                        {
                            "file": "SKILL.md",
                            "section": "目标设计判断",
                            "quote": "目标判断正文第一段",
                        }
                    ],
                },
                {
                    "label": "a2",
                    "text": "表达要含对象与情境",
                    "passed": False,
                    "evidence": "只写了动词",
                    "refs": [
                        {
                            "file": "SKILL.md",
                            "section": "目标设计判断",
                            "quote": "表达的正文",
                        }
                    ],
                },
                {
                    "label": "a3",
                    "text": "证据表七列",
                    "passed": False,
                    "evidence": "少两列",
                    "refs": [
                        {
                            "file": "references/handoff.md",
                            "section": "2. 目标与证据表",
                            "quote": "目标编号",
                        }
                    ],
                },
                {
                    "label": "a4",
                    "text": "交付前留确认点",
                    "passed": True,
                    "evidence": "有",
                    "refs": [
                        {
                            "file": "SKILL.md",
                            "section": "交付与状态",
                            "quote": "交付正文",
                        }
                    ],
                },
            ]
        }
    ]
}


class TestRunEndToEnd(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "demo-skill"
        self.root.mkdir()
        (self.root / "SKILL.md").write_text(SKILL, encoding="utf-8")
        (self.root / "references").mkdir()
        (self.root / "references" / "handoff.md").write_text(REF, encoding="utf-8")
        (self.root / "references" / "x.md").write_text("参考\n", encoding="utf-8")
        self.pack = Path(self.tmp.name) / "pack"
        self.pack.mkdir()
        (self.pack / "case.yaml").write_text("static_cases: []\n", encoding="utf-8")

        self._orig_load = revise.load_sections_from_pack
        self._orig_call = revise.call_reflection
        revise.load_sections_from_pack = lambda p: REF_SECTIONS

    def tearDown(self):
        revise.load_sections_from_pack = self._orig_load
        revise.call_reflection = self._orig_call
        self.tmp.cleanup()

    def _run(self, reply: str, gradings=None, **kw):
        revise.call_reflection = lambda *a, **k: reply
        return revise.run(
            skill_root=self.root,
            pack=self.pack,
            iteration_dir=Path("/tmp/fake-iteration"),
            gradings=gradings if gradings is not None else SKILL_GRADINGS,
            out_root=Path(self.tmp.name) / "demo-skill-v2",
            model="fake",
            base_url="http://localhost:1/v1",
            api_key="x",
            **kw,
        )

    def test_ok_writes_copy_and_keeps_original(self):
        m = {x.name: x for x in split_modules(SKILL, NAMES)}["目标设计判断"]
        reply = m.body + "\n补充：三层结果须分列。\n"
        result = self._run(reply)

        self.assertEqual(result["status"], "ok")
        out = Path(result["out"]) / "SKILL.md"
        self.assertTrue(out.exists())
        self.assertIn("补充：三层结果须分列", out.read_text(encoding="utf-8"))
        self.assertEqual((self.root / "SKILL.md").read_text(encoding="utf-8"), SKILL)
        self.assertTrue((Path(result["out"]) / "references" / "x.md").exists())

    def test_writes_reference_file_when_that_is_the_target(self):
        """目标小节在 references 里时，改的就是那个文件，SKILL.md 一个字节不动。"""
        gradings = {
            "c1": [
                {
                    "assertion_results": [
                        {
                            "label": "r1",
                            "text": "证据表要七列",
                            "passed": False,
                            "evidence": "少列",
                            "refs": [
                                {
                                    "file": "references/handoff.md",
                                    "section": "1.3 目标与证据表",
                                    "quote": "证据表正文",
                                }
                            ],
                        }
                    ]
                }
            ]
        }
        m = {x.name: x for x in split_file_modules(REF, "references/handoff.md", ["1.3 目标与证据表"])}[
            "1.3 目标与证据表"
        ]
        result = self._run(m.body + "\n补一条：列名须逐列可核对。\n", gradings=gradings)

        self.assertEqual(result["status"], "ok")
        self.assertEqual(result["module"]["file"], "references/handoff.md")
        out_dir = Path(result["out"])
        self.assertIn(
            "列名须逐列可核对", (out_dir / "references" / "handoff.md").read_text(encoding="utf-8")
        )
        self.assertEqual((out_dir / "SKILL.md").read_text(encoding="utf-8"), SKILL)
        self.assertEqual(
            (self.root / "references" / "handoff.md").read_text(encoding="utf-8"), REF
        )

    def test_rejected_does_not_write(self):
        result = self._run("## 伪造的标题\n正文\n")
        self.assertEqual(result["status"], "rejected")
        self.assertFalse((Path(self.tmp.name) / "demo-skill-v2").exists())

    def test_noop_when_nothing_failed(self):
        all_pass = {
            "c1": [
                {
                    "assertion_results": [
                        {"label": "a1", "text": "x", "passed": True, "evidence": "ok"}
                    ]
                }
            ]
        }
        result = self._run("任意", gradings=all_pass)
        self.assertEqual(result["status"], "noop")

    def test_scope_skill_ignores_references(self):
        gradings = {
            "c1": [
                {
                    "assertion_results": [
                        {
                            "label": "r1",
                            "text": "证据表要七列",
                            "passed": False,
                            "evidence": "少列",
                            "refs": [
                                {
                                    "file": "references/handoff.md",
                                    "section": "1.3 目标与证据表",
                                    "quote": "证据表正文",
                                }
                            ],
                        }
                    ]
                }
            ]
        }
        result = self._run("任意", gradings=gradings, scope="skill")
        self.assertEqual(result["status"], "noop")
        self.assertEqual(result["unowned"], 1)


if __name__ == "__main__":
    unittest.main()
