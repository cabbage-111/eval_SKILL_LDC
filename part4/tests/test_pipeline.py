"""离线测试：不装 gepa、不连模型，只验证拆合 / 归属 / 闸门。

  python -m unittest discover -s part4/tests -v
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from gepa_opt.gates import Budget, check_gates  # noqa: E402
from gepa_opt.ledger import build_ledger, load_yaml, reattach  # noqa: E402
from gepa_opt.scoring import Scorecard, UnitScore, classify_evidence, score_gradings  # noqa: E402
from gepa_opt.units import Artifact, discover_files, split_blocks, structural_units  # noqa: E402

SKILL = ROOT.parent / ".build" / "tests-fixture" / "skill"


def _has_yaml() -> bool:
    try:
        import yaml  # noqa: F401

        return True
    except ImportError:
        return False


def make_skill(tmp: Path) -> Path:
    (tmp / "references").mkdir(parents=True, exist_ok=True)
    (tmp / "SKILL.md").write_text(
        "# 测试技能\n\n"
        "## 第一节\n\n"
        "第一段说明，包含锚点 A。\n\n"
        "第二段说明，包含锚点 B。\n\n"
        "## 第二节\n\n"
        "- 列表项一，包含锚点 C。\n"
        "- 列表项二，包含锚点 D。\n",
        encoding="utf-8",
    )
    (tmp / "references" / "ref.md").write_text("## 参考\n\n锚点 E 在这里。\n", encoding="utf-8")
    return tmp


def make_assertions() -> dict:
    return {
        "skill": "fixture",
        "cases": [
            {
                "id": "c1",
                "assertions": [
                    {"index": 0, "label": "A", "text": "A", "refs": [{"file": "SKILL.md", "section": "第一节", "quote": "锚点 A"}]},
                    {"index": 1, "label": "B", "text": "B", "refs": [{"file": "SKILL.md", "section": "第一节", "quote": "锚点 B"}]},
                    {"index": 2, "label": "C", "text": "C", "refs": [{"file": "SKILL.md", "section": "第二节", "quote": "锚点 C"}]},
                    {"index": 3, "label": "D", "text": "D", "refs": [{"file": "SKILL.md", "section": "第二节", "quote": "锚点 D"}]},
                    # 只指向 references：应成为 orphan，不建单元
                    {"index": 4, "label": "E", "text": "E", "refs": [{"file": "references/ref.md", "section": "参考", "quote": "锚点 E"}]},
                ],
            }
        ],
    }


class TestBlocks(unittest.TestCase):
    def test_split_keeps_list_items_apart(self):
        blocks = split_blocks("- 一\n- 二\n")
        kinds = [b.kind for b in blocks]
        self.assertEqual(kinds, ["list_item", "list_item"])

    def test_split_keeps_fence_whole(self):
        text = "前言\n\n```\na\n\nb\n```\n\n后记\n"
        blocks = split_blocks(text)
        fenced = [b for b in blocks if b.kind == "fence"]
        self.assertEqual(len(fenced), 1)
        self.assertIn("b", fenced[0].text)

    def test_join_is_byte_exact_outside_changed_block(self):
        text = "## 一\n\n段落甲。\n\n段落乙。\n"
        art = Artifact.__new__(Artifact)  # 不走文件系统，直接测 splice
        blocks = split_blocks(text)
        blocks = [b for b in blocks]
        # 手工构造一个最小 Artifact
        from gepa_opt.units import Block

        art.root = Path(".")
        art.files = ["SKILL.md"]
        art._texts = {"SKILL.md": text}
        art._blocks = {"SKILL.md": blocks}

        target = [b for b in blocks if "段落甲" in b.text][0]
        out = art.splice({"SKILL.md": {target.index: "段落甲改。"}})
        self.assertEqual(out["SKILL.md"], "## 一\n\n段落甲改。\n\n段落乙。\n")
        self.assertTrue(out["SKILL.md"].endswith("段落乙。\n"))


class TestStructural(unittest.TestCase):
    """结构模式：不给断言、只给一个 skill 目录也能产出单元。"""

    @classmethod
    def setUpClass(cls):
        import tempfile

        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name) / "any-skill"
        cls.root.mkdir()
        (cls.root / "SKILL.md").write_text(
            "---\nname: any-skill\ndescription: 随便一个 skill\n---\n\n"
            "# 标题\n\n"
            "## 判断\n\n"
            "这一段是正文，长度足够成为一个可编辑单元。\n\n"
            "- 短项一\n"
            "- 短项二，这一条也够长了可以单独成块\n",
            encoding="utf-8",
        )

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_frontmatter_is_a_block_but_not_a_unit(self):
        art = Artifact(self.root, ["SKILL.md"])
        fm = [b for b in art.blocks("SKILL.md") if b.kind == "frontmatter"]
        self.assertEqual(len(fm), 1)
        units = structural_units(art, "SKILL.md")
        self.assertTrue(all("name: any-skill" not in u.locate for u in units))

    def test_structure_only_ledger_has_no_asserts(self):
        ledger, art = build_ledger(self.root)
        self.assertGreater(len(ledger.units), 0)
        self.assertTrue(all(u.asserts == [] for u in ledger.units))
        self.assertEqual(ledger.primary, {})
        self.assertEqual(ledger.skill, "any-skill")

    def test_discover_files_only_skill_md_by_default(self):
        self.assertEqual(discover_files(self.root), ["SKILL.md"])

    def test_discover_files_rejects_dir_without_skill_md(self):
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(FileNotFoundError):
                discover_files(Path(d))


class TestMulti(unittest.TestCase):
    """批量入口：一个装着很多 skill 的文件夹。"""

    @classmethod
    def setUpClass(cls):
        import tempfile

        cls.tmp = tempfile.TemporaryDirectory()
        root = Path(cls.tmp.name).resolve() / "pack"
        cls.pack = root

        (root / "alpha").mkdir(parents=True)
        (root / "alpha" / "SKILL.md").write_text(
            "# Alpha\n\n## 规则\n\n这一段是 alpha 的正文，长度够成一块。\n", encoding="utf-8"
        )

        (root / "beta").mkdir(parents=True)
        (root / "beta" / "SKILL.md").write_text(
            "---\nname: beta-real-name\ndescription: x\n---\n\n"
            "# Beta\n\n## 规则\n\nbeta 的正文，frontmatter 里有真名。\n",
            encoding="utf-8",
        )

        # 嵌套两层：不能用末级目录名当身份
        (root / "gamma" / "inner").mkdir(parents=True)
        (root / "gamma" / "inner" / "SKILL.md").write_text(
            "# Gamma\n\n## 规则\n\n嵌套目录里的正文，也要算一个 skill。\n", encoding="utf-8"
        )

        # 没有 SKILL.md 的目录不算 skill
        (root / "empty").mkdir()
        (root / "empty" / "readme.txt").write_text("no skill here", encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_discover_skills_finds_nested_and_skips_empty(self):
        from gepa_opt.units import discover_skills

        found = {p.relative_to(self.pack).as_posix() for p in discover_skills(self.pack)}
        self.assertEqual(found, {"alpha", "beta", "gamma/inner"})

    def test_frontmatter_name_wins(self):
        from gepa_opt.multi import collect_targets

        targets = collect_targets(skills=[str(self.pack / "beta")])
        self.assertEqual(targets[0].name, "beta-real-name")

    def test_nested_gets_path_name(self):
        from gepa_opt.multi import collect_targets

        targets = collect_targets(skills_root=str(self.pack))
        names = sorted(t.name for t in targets)
        self.assertIn("gamma-inner", names)
        self.assertIn("alpha", names)

    def test_three_ways_dedupe(self):
        from gepa_opt.multi import collect_targets

        a = str(self.pack / "alpha")
        targets = collect_targets(
            skills=[a, a],
            skills_csv=f"{a},{self.pack / 'beta'}",
            skills_root=str(self.pack),
        )
        self.assertEqual(len(targets), 3, [t.name for t in targets])

    def test_bad_target_does_not_kill_batch(self):
        from gepa_opt.multi import collect_targets

        targets = collect_targets(
            skills=[str(self.pack / "alpha"), str(self.pack / "empty"), str(self.pack / "nope")]
        )
        self.assertEqual(sum(1 for t in targets if t.ok), 1)
        self.assertEqual(sum(1 for t in targets if not t.ok), 2)

    def test_index_shape(self):
        from gepa_opt.multi import build_index, collect_targets

        index = build_index(collect_targets(skills_root=str(self.pack)), include_units=True)
        self.assertEqual(index["skill_count"], 3)
        self.assertEqual(index["error_count"], 0)
        self.assertGreater(index["total_units"], 0)
        for row in index["skills"]:
            for key in ("name", "root", "unit_count", "sections", "ledger_path", "state_dir"):
                self.assertIn(key, row)
            for sec in row["sections"]:
                self.assertIn("units", sec)
                for u in sec["units"]:
                    self.assertIn("id", u)

    def test_index_default_omits_unit_detail(self):
        from gepa_opt.multi import build_index, collect_targets

        index = build_index(collect_targets(skills_root=str(self.pack)))
        for row in index["skills"]:
            for sec in row["sections"]:
                self.assertNotIn("units", sec, "列表页不该带逐块明细")
                self.assertIn("unit_count", sec)

    def test_no_target_raises(self):
        from gepa_opt.multi import collect_targets

        with self.assertRaises(ValueError):
            collect_targets()


class TestLedger(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import tempfile

        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = make_skill(Path(cls.tmp.name))
        cls.ledger, cls.artifact = build_ledger(cls.root, make_assertions(), editable_files=["SKILL.md"])

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_only_skill_md_becomes_units(self):
        self.assertTrue(all(u.file == "SKILL.md" for u in self.ledger.units))
        # 默认 section 粒度：两个标题小节 = 两个单元（A/B 归第一节，C/D 归第二节）
        self.assertEqual(len(self.ledger.units), 2)
        self.assertEqual(
            sorted(u.section for u in self.ledger.units), ["第一节", "第二节"]
        )

    def test_para_granularity_keeps_old_shape(self):
        """显式退回 para 时还是旧行为：段落/列表项各自成单元。"""
        ledger, _ = build_ledger(
            self.root, make_assertions(), editable_files=["SKILL.md"], granularity="para"
        )
        self.assertEqual(len(ledger.units), 4)

    def test_reference_only_assertion_is_context(self):
        owned = {label for u in self.ledger.units for label in u.asserts}
        self.assertIn("D", owned)
        self.assertNotIn("E", owned)
        self.assertEqual(len(self.ledger.context_refs), 1)

    def test_each_assertion_belongs_to_exactly_one_unit(self):
        counts: dict[str, int] = {}
        for u in self.ledger.units:
            for label in u.asserts:
                counts[label] = counts.get(label, 0) + 1
        self.assertTrue(all(v == 1 for v in counts.values()), counts)

    def test_reattach_after_edit(self):
        artifact = Artifact(self.root, self.ledger.files)
        stale = reattach(self.ledger, artifact)
        self.assertEqual(stale, [])


class TestScoring(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import tempfile

        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = make_skill(Path(cls.tmp.name))
        cls.ledger, _ = build_ledger(cls.root, make_assertions(), editable_files=["SKILL.md"])

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_evidence_kinds(self):
        self.assertEqual(classify_evidence("judge omitted this assertion result"), "invalid")
        self.assertEqual(classify_evidence("judge returned unparseable response: ..."), "invalid")
        self.assertEqual(classify_evidence("judge did not provide concrete evidence"), "weak")
        self.assertEqual(classify_evidence("输出第二段写了「客户」"), "valid")

    def test_strict_k_of_n(self):
        gradings = {
            "c1": [
                {"assertion_results": [{"label": "A", "passed": True, "evidence": "ok"}]},
                {"assertion_results": [{"label": "A", "passed": False, "evidence": "无"}]},
            ]
        }
        card = score_gradings(self.ledger, gradings, 100, 100)
        self.assertEqual(card.unit_rate(self.ledger.primary["A"]), 0.0)

    def test_invalid_sample_is_not_a_failure(self):
        gradings = {
            "c1": [
                {"assertion_results": [{"label": "A", "passed": True, "evidence": "ok"}]},
                {
                    "assertion_results": [
                        {"label": "A", "passed": False, "evidence": "judge omitted this assertion result"}
                    ]
                },
            ]
        }
        card = score_gradings(self.ledger, gradings, 100, 100)
        self.assertEqual(card.unit_rate(self.ledger.primary["A"]), 1.0)
        self.assertEqual(len(card.invalid_runs), 1)

    def test_orphan_assertion_counts_globally_only(self):
        gradings = {
            "c1": [
                {
                    "assertion_results": [
                        {"label": "A", "passed": True, "evidence": "ok"},
                        {"label": "E", "passed": True, "evidence": "references 里有"},
                    ]
                }
            ]
        }
        card = score_gradings(self.ledger, gradings, 100, 100)
        self.assertEqual(card.orphan.total, 1)
        self.assertEqual(card.orphan.passed, 1)
        self.assertEqual(card.global_total, 2)

    def test_benchmark_rate_replaces_assertion_weighting(self):
        """全局分必须取仓库口径（每个 run 等权），不能按断言数加权。

        两个用例：c1 一条断言过、c2 三条断言全挂。
        断言加权 = 1/4 = 0.25，run 等权 = (1.0 + 0.0)/2 = 0.5。
        两个数都能算出来，但对外只能有一个。
        """
        gradings = {
            "c1": [{"assertion_results": [{"label": "X1", "passed": True, "evidence": "ok"}]}],
            "c2": [
                {
                    "assertion_results": [
                        {"label": "X2", "passed": False, "evidence": "无"},
                        {"label": "X3", "passed": False, "evidence": "无"},
                        {"label": "X4", "passed": False, "evidence": "无"},
                    ]
                }
            ],
        }
        card = score_gradings(self.ledger, gradings, 100, 100, benchmark_rate=0.5)
        self.assertEqual(card.rate_source, "benchmark")
        self.assertEqual(card.global_rate, 0.5)
        self.assertEqual(card.assertion_rate, 0.25)
        self.assertEqual(card.as_dict()["global"]["source"], "benchmark")

    def test_without_benchmark_falls_back_to_assertions(self):
        """没有 benchmark.json 时退回断言加权，但必须标出来源，不能冒充仓库口径。"""
        gradings = {"c1": [{"assertion_results": [{"label": "A", "passed": True, "evidence": "ok"}]}]}
        card = score_gradings(self.ledger, gradings, 100, 100)
        self.assertEqual(card.rate_source, "assertions")
        self.assertEqual(card.global_rate, card.assertion_rate)


class TestRepoBridge(unittest.TestCase):
    """接原评测链路的那一层：只读产物、不重造判分。"""

    def setUp(self):
        import json
        import tempfile

        self._tmp = tempfile.TemporaryDirectory()
        self.ws = Path(self._tmp.name) / "ws"
        it = self.ws / "iteration-1"
        for case, mode, passed in [
            ("case-a", "with_skill", True),
            ("case-a", "without_skill", False),
            ("case-b", "with_skill", False),
        ]:
            d = it / case / mode
            d.mkdir(parents=True, exist_ok=True)
            (d / "grading.json").write_text(
                json.dumps(
                    {
                        "assertion_results": [
                            {
                                "text": f"{case} 的规则",
                                "passed": passed,
                                "evidence": "引用：某处" if passed else "输出中无对应内容",
                                "label": f"{case}-L1",
                                "refs": [{"file": "SKILL.md", "section": "第一节", "quote": "第一段说明，包含锚点 A。"}],
                            }
                        ],
                        "summary": {"passed": int(passed), "failed": int(not passed), "total": 1, "pass_rate": 0.0},
                    }
                ),
                encoding="utf-8",
            )
        self.it = it

    def tearDown(self):
        self._tmp.cleanup()

    def test_resolve_latest_iteration(self):
        from gepa_opt.repo import resolve_iteration

        (self.ws / "iteration-2").mkdir()
        self.assertEqual(resolve_iteration(self.ws).name, "iteration-2")
        self.assertEqual(resolve_iteration(self.it).name, "iteration-1")

    def test_benchmark_rate_is_read_from_artifact(self):
        """仓库口径只从 benchmark.json 的 with_skill.pass_rate.mean 来。"""
        import json

        from gepa_opt.repo import read_benchmark_rate

        self.assertIsNone(read_benchmark_rate(self.it))
        d = self.it / "demo-skill"
        d.mkdir()
        (d / "benchmark.json").write_text(
            json.dumps({"run_summary": {"with_skill": {"pass_rate": {"mean": 0.875, "stddev": 0}}}}),
            encoding="utf-8",
        )
        self.assertEqual(read_benchmark_rate(self.it, skill_slug="demo-skill"), 0.875)
        self.assertEqual(read_benchmark_rate(self.it), 0.875)

    def test_only_with_skill_is_read(self):
        from gepa_opt.repo import collect_gradings

        g = collect_gradings(self.it)
        self.assertEqual(sorted(g), ["case-a", "case-b"])
        self.assertEqual(len(g["case-a"]), 1, "without_skill 不该被算进来")
        self.assertFalse(g["case-b"][0]["assertion_results"][0]["passed"])

    def test_assertions_carry_label_and_refs(self):
        from gepa_opt.repo import assertions_from_gradings, collect_gradings

        doc = assertions_from_gradings(collect_gradings(self.it))
        labels = [a["label"] for c in doc["cases"] for a in c["assertions"]]
        self.assertEqual(sorted(labels), ["case-a-L1", "case-b-L1"])
        self.assertEqual(doc["stats"]["without_refs"], 0)
        self.assertEqual(doc["stats"]["from_grading"], 2)

    @unittest.skipUnless(_has_yaml(), "需要 pyyaml 才能解析 case.yaml")
    def test_pack_fills_missing_refs(self):
        import json

        from gepa_opt.repo import assertions_from_gradings

        # 模拟老格式产物：没有 label / refs
        gradings = {
            "case-a": [
                {
                    "assertion_results": [
                        {"text": "缺输入时先出缺口报告", "passed": True, "evidence": "引用：x"}
                    ]
                }
            ]
        }
        pack = Path(self._tmp.name) / "pack"
        pack.mkdir()
        (pack / "case.yaml").write_text(
            "static_cases:\n"
            "  - id: case-a\n"
            "    assertions:\n"
            "      - label: 缺口先行\n"
            "        text: 缺输入时先出缺口报告\n"
            "        refs:\n"
            "          - file: SKILL.md\n"
            "            section: 第一节\n"
            "            quote: 第一段说明，包含锚点 A。\n",
            encoding="utf-8",
        )
        doc = assertions_from_gradings(gradings, pack=pack)
        a = doc["cases"][0]["assertions"][0]
        self.assertEqual(a["label"], "缺口先行")
        self.assertTrue(a["refs"])
        self.assertEqual(doc["stats"]["from_pack"], 1)

    def test_runner_command_targets_original_cli(self):
        from gepa_opt.repo import RepoCliRunner

        r = RepoCliRunner(
            skill_root=Path("/tmp/skill"),
            pack=Path("/tmp/pack"),
            work_root=Path("/tmp/work"),
            repo=ROOT.parent,
            base_url="http://x/v1",
            target_model="t",
            judge_model="j",
        )
        cmd = r.command(Path("/tmp/cand"), Path("/tmp/ws"))
        self.assertTrue(cmd[1].endswith("dist/cli.js"))
        self.assertIn("--eval-pack", cmd)
        self.assertIn("--workspace", cmd)
        self.assertIn("--no-report", cmd)
        self.assertIn("--layout", cmd)
        self.assertEqual(cmd[cmd.index("--base-url") + 1], "http://x/v1")


class TestGates(unittest.TestCase):
    def _card(self, rates: dict[str, float]) -> Scorecard:
        card = Scorecard()
        for uid, r in rates.items():
            card.units[uid] = UnitScore(unit_id=uid, passed=int(r * 10), total=10)
        card.global_total = 10 * len(rates)
        card.global_passed = sum(u.passed for u in card.units.values())
        return card

    def test_budget_gate_rejects_growth(self):
        before = self._card({"u1": 0.5})
        after = self._card({"u1": 0.9})
        after.chars_before, after.chars_after = 1000, 1400
        v = check_gates(before, after, "u1", Budget(max_chars=2000), 1, 3)
        g4 = [g for g in v.gates if g.id == "G4"][0]
        self.assertEqual(g4.status, "fail")

    def test_holdout_blocked_is_not_pass(self):
        before = self._card({"u1": 0.5})
        after = self._card({"u1": 0.9})
        after.chars_before, after.chars_after = 1000, 1000
        v = check_gates(before, after, "u1", Budget(max_chars=2000), 1, 3)
        g5 = [g for g in v.gates if g.id == "G5"][0]
        self.assertEqual(g5.status, "blocked")
        self.assertFalse(v.accepted)

    def test_guard_drop_blocks(self):
        before = self._card({"u1": 0.5, "u2": 0.9})
        after = self._card({"u1": 0.9, "u2": 0.6})
        after.chars_before, after.chars_after = 1000, 1000
        v = check_gates(before, after, "u1", Budget(max_chars=2000), 1, 3)
        self.assertEqual([g for g in v.gates if g.id == "G2"][0].status, "fail")


class TestSectionGranularity(unittest.TestCase):
    """断口 A 的验收：optimize 的单元与 revise 的模块是同一批字节。

    三条一起才叫"接上"：
      1. 同一个 (file, section)，两边切出来的正文逐字节相同；
      2. 同一份 new_body 拼回去，两边产出的文件逐字节相同；
      3. optimize 改出来的 best_text 可以直接交给 revise 接着改。
    """

    @classmethod
    def setUpClass(cls):
        import tempfile

        cls.tmp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.tmp.name) / "seam"
        cls.root.mkdir()
        cls.text = (
            "---\nname: seam\ndescription: 接缝测试\n---\n\n"
            "# 接缝\n\n"
            "前言这一段说明足够长，可以单独成为一个单元。\n\n"
            "## 判断顺序\n\n"
            "第一段说明。\n\n"
            "第二段说明。\n\n"
            "### 例外\n\n"
            "空输入直接返回，不做任何推断。\n\n"
            "## 证据表\n\n"
            "- 项 A 的取值\n- 项 B 的取值\n"
        )
        (cls.root / "SKILL.md").write_text(cls.text, encoding="utf-8")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def _sections(self):
        art = Artifact(self.root, ["SKILL.md"])
        return art, [b for b in art.blocks("SKILL.md") if b.kind == "section"]

    def test_every_section_body_matches_revise_module(self):
        from gepa_opt.revise import split_file_modules

        _, secs = self._sections()
        self.assertEqual([b.section for b in secs], ["首段", "判断顺序", "例外", "证据表"])
        for b in secs:
            m = split_file_modules(self.text, "SKILL.md", [b.section])[0]
            self.assertTrue(m.found, b.section)
            self.assertEqual(m.body, b.text, f"{b.section} 的正文与 revise 不一致")

    def test_splice_matches_revise_byte_for_byte(self):
        from gepa_opt.revise import splice, split_file_modules

        art, secs = self._sections()
        for b in secs:
            m = split_file_modules(self.text, "SKILL.md", [b.section])[0]
            new_body = "改写后的正文。\n"
            mine = art.splice({"SKILL.md": {b.index: new_body}})["SKILL.md"]
            theirs = splice(self.text, m, new_body)
            self.assertEqual(mine, theirs, f"{b.section} 拼接结果不一致")

    def test_block_starts_right_after_its_heading(self):
        """块里不含标题行：标题是小节粒度的骨架，不该被候选改到。"""
        _, secs = self._sections()
        for b in secs:
            if b.section == "首段":
                continue
            line = self.text[: b.start].rstrip("\n").splitlines()[-1]
            self.assertEqual(line.strip(), "#" * b.level + " " + b.section)

    def test_best_text_can_be_fed_back_to_revise(self):
        """optimize 的 best_text 就是 revise 的 new_body，可以互相接力。"""
        from gepa_opt.revise import splice, split_file_modules

        art, secs = self._sections()
        target = next(b for b in secs if b.section == "判断顺序")
        best_text = target.text.strip() + "\n\n补一条判断顺序。\n"

        written = art.splice({"SKILL.md": {target.index: best_text}})["SKILL.md"]
        m = split_file_modules(written, "SKILL.md", ["判断顺序"])[0]
        self.assertIn("补一条判断顺序。", m.body)
        again = splice(written, m, "再改一次。\n")
        self.assertIn("再改一次。", again)
        self.assertEqual(again.count("## 判断顺序"), 1)

    def test_structural_units_one_per_section(self):
        art, secs = self._sections()
        units = structural_units(art, "SKILL.md")
        self.assertEqual(sorted(u.id for u in units), sorted(
            f"SKILL.{s}.01" for s in ("首段", "判断顺序", "例外", "证据表")
        ))
        self.assertEqual(len(units), len(secs))

    def test_materialize_writes_same_bytes_as_revise(self):
        """optimize --out 写出来的副本，与 revise 改同一节的产物逐字节相同。"""
        from types import SimpleNamespace

        from gepa_opt.optimize import materialize_candidate
        from gepa_opt.revise import splice, split_file_modules

        art, secs = self._sections()
        target = next(b for b in secs if b.section == "证据表")
        best = "- 项 A 改成三种情况\n- 项 B 的取值和口径\n"
        out_dir = Path(self.tmp.name) / "variant"
        unit = SimpleNamespace(id="SKILL.证据表.01", file="SKILL.md", block_index=target.index)

        materialize_candidate(art, unit, best, out_dir)

        written = (out_dir / "SKILL.md").read_text(encoding="utf-8")
        m = split_file_modules(self.text, "SKILL.md", ["证据表"])[0]
        self.assertEqual(written, splice(self.text, m, best))
        # 原 skill 目录不动
        self.assertEqual((self.root / "SKILL.md").read_text(encoding="utf-8"), self.text)

    def test_evaluator_rejects_heading_edits(self):
        """候选动了标题行 → -1，且不跑模型（与 revise.self_check 同一条判据）。"""
        from gepa_opt.evaluator import SkillEvaluator, build_baseline
        from gepa_opt.ledger import build_ledger
        from gepa_opt.runner import MockRunner

        assertions = {
            "skill": "seam",
            "cases": [
                {
                    "id": "c1",
                    "assertions": [
                        {
                            "index": 0,
                            "label": "L1",
                            "text": "L1",
                            "refs": [
                                {"file": "SKILL.md", "section": "判断顺序", "quote": "第一段说明"}
                            ],
                        }
                    ],
                }
            ],
        }
        ledger, art = build_ledger(self.root, assertions, editable_files=["SKILL.md"])
        self.assertEqual(len(ledger.units), 1)
        unit = ledger.units[0]

        table: dict[str, list[str]] = {}
        for u in ledger.units:
            for label in u.asserts:
                table.setdefault(label, []).append(u.id)
        runner = MockRunner(ledger_asserts=table)
        base = build_baseline(ledger, art, runner)

        ev = SkillEvaluator(
            ledger=ledger,
            artifact=art,
            runner=runner,
            baseline=base,
            target_unit=unit.id,
            budget=Budget.from_artifact(art.total_chars()),
            n_sample=1,
        )
        bad = dict(base.texts)
        bad[unit.id] = "### 换了个标题\n\n正文。\n"
        score, info = ev(bad)
        self.assertEqual(score, -1.0)
        self.assertIn("标题", info["rejected"])


if __name__ == "__main__":
    unittest.main(verbosity=2)