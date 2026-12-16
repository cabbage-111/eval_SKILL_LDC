"""part4 命令行入口。

接在仓库原有评测链路的**后面**：先用 dist/cli.js 跑出一轮 iteration-N，
这里读那份产物做归因与优化；优化时再用同一个 dist/cli.js 复评，
保证优化前后的分数出自同一段判分代码。

不绑定任何具体 skill。目标用三种方式给，可混用：
  --skill <目录>          可重复，前端最常用
  --skills a,b,c          逗号分隔
  --skills-root <目录>    给一个装着很多 skill 的文件夹，自动往下找含 SKILL.md 的目录

  scan      列出可编辑单元（待填充物），不写文件、不需要断言
  batch     一次处理一批 skill，输出可给前端渲染的 JSON 索引
  ledger    生成 / 刷新单元台账；--runs 指向测试产物时带断言归属
  diagnose  只看 per-unit 失败率，不调模型（单 skill）；--runs 读已有产物
  optimize  对单个单元跑一轮 GEPA（单 skill；--from 复用已有产物当基线）
  selftest  离线自检：拆合、拒绝规则、闸门，全不用模型

约定：所有会写文件的动作默认 dry-run，加 --apply 才落盘。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

from .evaluator import SkillEvaluator, build_baseline, build_baseline_from
from .gates import Budget
from .ledger import build_ledger, dump_yaml, load_assertions, load_yaml, reattach
from .multi import SkillTarget, build_index, collect_targets, scan_target
from .optimize import gepa_available, materialize_candidate, optimize_unit
from .repo import (
    RepoCliRunner,
    assertions_from_gradings,
    check_environment,
    list_iterations,
    read_benchmark_rate,
    repo_root,
    resolve_iteration,
)
from .runner import MockRunner, load_gradings
from .scoring import score_gradings
from .state import (
    default_assertions_path,
    default_ledger_path,
    default_runs_dir,
    resolve_existing,
    state_dir,
)
from .units import Artifact, discover_files, skill_name_of, structural_units


# ── 目标解析 ──────────────────────────────────────────────────────────────


def _targets(args) -> list[SkillTarget]:
    return collect_targets(
        skills=getattr(args, "skill", None),
        skills_csv=getattr(args, "skills", None),
        skills_root=getattr(args, "skills_root", None),
        files=getattr(args, "files", None),
        editable=getattr(args, "editable", None),
        include_references=getattr(args, "include_references", False),
    )


def _one_target(args, cmd: str) -> SkillTarget:
    """单条流水线的命令（diagnose / optimize）必须收敛到一个目标。"""
    targets = _targets(args)
    good = [t for t in targets if t.ok]
    if not good:
        raise ValueError(f"{cmd} 需要至少一个可读的 skill 目录；" + "；".join(
            f"{t.root}: {t.error}" for t in targets
        ))
    if len(good) > 1:
        raise ValueError(
            f"{cmd} 一次只处理一个 skill，收到 {len(good)} 个："
            + ", ".join(t.name for t in good)
        )
    return good[0]


def _files_of(target: SkillTarget) -> list[str]:
    return list(target.files)


def _ledger_path(args, target: SkillTarget) -> Path:
    return resolve_existing(
        getattr(args, "ledger", None),
        skill_root=target.root,
        kind="ledger",
        name=target.name,
    )


def _load_ledger(
    path: Path,
    root: Path | None,
    files: list[str] | None,
    granularity: str = "section",
):
    ledger, _ = load_yaml(path)
    skill_root = (root or ledger.skill_root).expanduser().resolve()
    artifact = Artifact(skill_root, files or ledger.files, granularity=granularity)
    stale = reattach(ledger, artifact)
    if stale:
        print(f"台账有 {len(stale)} 个单元定位失败：{', '.join(stale[:5])}", file=sys.stderr)
        print("这些单元本轮不参与优化。要么重新生成台账，要么接受它们被跳过。", file=sys.stderr)
    return ledger, artifact, skill_root


# ── scan ──────────────────────────────────────────────────────────────────


def cmd_scan(args) -> int:
    """只看「这些 skill 里有哪些块可以改」。不需要断言，也不读台账。

    默认按小节汇总——大型 skill 动辄两三百个块，全列出来没法看。
    要看具体块加 --full；要给前端消费加 --json。
    """
    targets = _targets(args)
    rows = [
        scan_target(t, min_chars=args.min_chars, granularity=args.granularity)
        for t in targets
    ]

    if args.json:
        payload = {
            "skill_count": len(rows),
            "total_units": sum(r["unit_count"] for r in rows if r["error"] is None),
            "skills": rows,
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    for r in rows:
        if r["error"]:
            print(f"✗ {r['name']}  {r['root']}")
            print(f"  {r['error']}\n")
            continue
        print(f"skill       {r['name']}")
        print(f"目录        {r['root']}")
        print(f"文件        {', '.join(r['files'])}")
        print(f"可编辑      {', '.join(r['editable'])}")
        print(f"配置落点    {r['state_dir']}")
        print()
        cur_file = None
        for sec in r["sections"]:
            if sec["file"] != cur_file:
                cur_file = sec["file"]
                print(f"[{cur_file}]")
            if args.full:
                print(f"  ## {sec['name']}  （{sec['unit_count']} 块 / {sec['chars']} 字符）")
                for u in sec["units"]:
                    print(f"    {u['id']:40s} {u['chars']:4d}ch  {u['preview'][:44]}")
            else:
                print(f"  ## {sec['name']}  （{sec['unit_count']} 块 / {sec['chars']} 字符）")
        print(f"共 {r['unit_count']} 个可编辑单元。\n")

    ok = [r for r in rows if r["error"] is None]
    if len(rows) > 1:
        print(f"合计 {len(ok)}/{len(rows)} 个 skill 可读，{sum(r['unit_count'] for r in ok)} 个可编辑单元。")
    total_units = sum(r["unit_count"] for r in ok)
    if not args.full and total_units > 12:
        print("块太多不好挑：加 --full 看逐块清单，或先按小节收敛到一两个 ## 再动手。")
    if not args.include_references and any(
        (Path(r["root"]) / "references").is_dir() for r in ok
    ):
        print("有 skill 的 references/ 没纳入；要一起改加 --include-references。")
    return 0 if ok else 2


# ── batch ─────────────────────────────────────────────────────────────────


def cmd_batch(args) -> int:
    """一次处理一批：出索引，可选顺手给每个 skill 落台账。"""
    targets = _targets(args)
    index = build_index(
        targets, min_chars=args.min_chars, include_units=args.with_units,
        granularity=args.granularity,
    )

    if args.apply:
        for t in targets:
            if not t.ok:
                continue
            try:
                doc = load_assertions(default_assertions_path(t.root, name=t.name)) if default_assertions_path(t.root, name=t.name).exists() else None
                ledger, artifact = build_ledger(
                    t.root, doc, files=t.files, editable_files=t.editable,
                    min_chars=args.min_chars, name=t.name,
                    granularity=args.granularity,
                )
                out = dump_yaml(ledger, artifact, default_ledger_path(t.root, name=t.name))
                row = next(r for r in index["skills"] if r["root"] == str(t.root))
                row["ledger_written"] = str(out)
                row["units_written"] = len(ledger.units)
            except Exception as e:  # noqa: BLE001 — 单个失败不拖垮整批
                row = next(r for r in index["skills"] if r["root"] == str(t.root))
                row["error"] = f"{type(e).__name__}: {e}"

    if args.out:
        out = Path(args.out).expanduser()
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"索引已写入 {out}", file=sys.stderr)

    if args.json:
        print(json.dumps(index, ensure_ascii=False, indent=2))
    else:
        print(f"{index['ok_count']}/{index['skill_count']} 个 skill 可读，"
              f"共 {index['total_units']} 个可编辑单元，{index['with_assertions']} 个带断言")
        print()
        print(f"{'skill':32s} {'单元':>5s} {'字符':>7s}  断言  台账")
        for r in index["skills"]:
            if r["error"]:
                print(f"{r['name'][:32]:32s} {'—':>5s} {'—':>7s}   —    ✗ {r['error'][:40]}")
                continue
            print(
                f"{r['name'][:32]:32s} {r['unit_count']:>5d} {r['chars']:>7d}  "
                f"{('有' if r['has_assertions'] else '—'):4s}  "
                f"{('已写' if r.get('ledger_written') else ('有' if r['ledger_exists'] else '—'))}"
            )
        if not args.apply:
            print("\n(dry-run) 加 --apply 会给每个 skill 生成 config/<name>/units.yaml")
    return 0 if index["error_count"] == 0 else 2


# ── ledger ────────────────────────────────────────────────────────────────


def cmd_ledger(args) -> int:
    targets = _targets(args)
    results: list[dict] = []

    for t in targets:
        if not t.ok:
            print(f"✗ {t.name}: {t.error}", file=sys.stderr)
            results.append({"name": t.name, "root": str(t.root), "error": t.error})
            continue
        try:
            apath = Path(args.assertions).expanduser() if args.assertions else default_assertions_path(t.root, name=t.name)
            if args.assertions and not apath.exists():
                raise FileNotFoundError(f"--assertions 指向的文件不存在：{apath}")
            doc = load_assertions(apath) if apath.exists() else None

            # --runs 优先：测试产物里的 label / refs 是判分时真正用到的元数据，
            # 比预先导出的快照更贴近事实，也少一步手工导出。
            if getattr(args, "runs", None):
                gradings = load_gradings(Path(args.runs), skill_slug=t.name)
                if not gradings:
                    print(f"✗ {t.name}: {args.runs} 里没有 with_skill 的 grading.json", file=sys.stderr)
                    results.append({"name": t.name, "root": str(t.root), "error": "产物里没有 grading"})
                    continue
                doc = assertions_from_gradings(
                    gradings,
                    skill=t.name,
                    pack=Path(args.pack).expanduser() if getattr(args, "pack", None) else None,
                )
                st = doc.get("stats", {})
                print(
                    f"断言来源   {doc.get('generated_from')}"
                    f"（{st.get('cases', 0)} 个 case / {st.get('assertions', 0)} 条断言）"
                )
                if st.get("from_grading") or st.get("from_pack"):
                    print(
                        f"          元数据：产物自带 {st.get('from_grading', 0)} 条，"
                        f"从 case.yaml 补回 {st.get('from_pack', 0)} 条"
                    )
                if st.get("without_refs"):
                    print(
                        f"          ⚠ {st['without_refs']} 条没有 refs，无法归因到单元，只计入全局分。"
                    )
                    if not getattr(args, "pack", None):
                        print("            这些 case 的断言大概没写 refs；加 --pack <eval-pack> 再试一次会按原文匹配。")
                if st.get("without_label"):
                    print(f"          ⚠ 还有 {st['without_label']} 条连 label 都取不到，已跳过")

            ledger, artifact = build_ledger(
                t.root,
                doc,
                files=t.files,
                editable_files=t.editable,
                min_chars=args.min_chars,
                name=t.name,
                granularity=args.granularity,
            )
            out = Path(args.out).expanduser() if args.out else default_ledger_path(t.root, name=t.name)

            entry = {
                "name": ledger.skill,
                "root": str(t.root),
                "error": None,
                "units": len(ledger.units),
                "chars": artifact.total_chars(),
                "assertions": len(ledger.assertions),
                "unresolved": len(ledger.unresolved),
                "context_refs": len(ledger.context_refs),
                "out": str(out),
                "units_detail": [
                    {
                        "id": u.id,
                        "file": u.file,
                        "section": u.section,
                        "chars": len(artifact.blocks(u.file)[u.block_index].text)
                        if u.block_index is not None
                        else 0,
                        "asserts": list(u.asserts),
                        "preview": (artifact.blocks(u.file)[u.block_index].text.strip().splitlines()[0][:80]
                                    if u.block_index is not None else ""),
                    }
                    for u in ledger.units
                ],
            }
            if args.apply:
                dump_yaml(ledger, artifact, out)
                entry["written"] = True

            if not args.json:
                print(f"skill      {ledger.skill}")
                print(f"断言       {'有，' + str(len(ledger.assertions)) + ' 条' if doc else '无（结构模式）'}")
                print(f"单元       {len(ledger.units)}")
                if doc:
                    print(f"未定位引用 {len(ledger.unresolved)}")
                    print(f"旁证引用   {len(ledger.context_refs)}")
                print(f"注入字符   {artifact.total_chars()}")
                for u in ledger.units:
                    block = artifact.blocks(u.file)[u.block_index] if u.block_index is not None else None
                    n = len(block.text) if block else 0
                    head = block.text.strip().splitlines()[0][:38] if block else ""
                    marks = f"{len(u.asserts)} 断言" if u.asserts else "—"
                    print(f"  {u.id:44s} {n:4d}ch  {marks:6s}  {head}")
                if args.apply:
                    print(f"\n已写入 {out}")
                else:
                    print(f"\n(dry-run) 加 --apply 才会写入 {out}")
                print()
            results.append(entry)
        except Exception as e:  # noqa: BLE001
            print(f"✗ {t.name}: {type(e).__name__}: {e}", file=sys.stderr)
            results.append({"name": t.name, "root": str(t.root), "error": str(e)})

    if args.json:
        print(json.dumps({"skill_count": len(results), "skills": results}, ensure_ascii=False, indent=2))
    if len(targets) > 1 and not args.json:
        bad = [r for r in results if r["error"]]
        print(f"共 {len(results)} 个 skill，{len(results) - len(bad)} 个成功。")
    return 0 if all(r["error"] is None for r in results) else 2



# ── diagnose ──────────────────────────────────────────────────────────────


def cmd_diagnose(args) -> int:
    t = _one_target(args, "diagnose")
    ledger, artifact, _ = _load_ledger(_ledger_path(args, t), t.root, None, granularity=args.granularity)

    runs = getattr(args, "runs", None) or getattr(args, "gradings", None)
    bench_rate = None
    if runs:
        it = resolve_iteration(Path(runs))
        gradings = load_gradings(it, skill_slug=t.name)
        if not gradings:
            print(f"{it} 里没有 with_skill 的 grading.json", file=sys.stderr)
            print("确认这轮评测跑完了，且不是只跑了 without_skill。", file=sys.stderr)
            return 2
        print(f"测试产物    {it}")
        bench_rate = read_benchmark_rate(it, skill_slug=t.name)
        if bench_rate is not None:
            print(f"仓库口径    with_skill pass_rate = {bench_rate:.3f}（按用例等权）")
        else:
            print("仓库口径    没读到 benchmark.json，本轮只能用断言加权做参考")
        print()
    elif args.grading:
        docs = [json.loads(Path(p).read_text(encoding="utf-8")) for p in args.grading]
        gradings = {"case": docs}
    else:
        print("需要 --runs <workspace 或 iteration-N 目录>", file=sys.stderr)
        print("这就是前面那轮评测的产物目录，不用重新跑。", file=sys.stderr)
        return 2

    card = score_gradings(
        ledger,
        gradings,
        chars_before=artifact.total_chars(),
        chars_after=artifact.total_chars(),
        benchmark_rate=bench_rate,
    )
    rows = []
    for uid, u in card.units.items():
        rows.append((u.rate if u.rate is not None else 1.0, uid, u.passed, u.total, u.invalid))
    rows.sort()

    if card.rate_source == "benchmark":
        print(f"全局通过率 {card.global_rate:.3f}（仓库口径，按用例等权），采样 {card.n_sample} 份")
        print(f"断言加权参考 {card.global_passed}/{card.global_total} = {card.assertion_rate:.3f}")
    else:
        print(f"全局通过率 {card.global_rate:.3f}"
              f"（断言加权 {card.global_passed}/{card.global_total}，缺 benchmark.json，"
              f"与仓库报告不是同一口径），采样 {card.n_sample} 份")
    print(f"失效采样 {len(card.invalid_runs)} 个\n")
    print(f"{'单元':44s} {'通过':>8s} {'失效':>6s}  优先级")
    marked = False
    for rate, uid, passed, total, invalid in rows:
        flag = ""
        if not marked and rate < 1.0:
            flag = "← 先改这个"
            marked = True
        print(f"{uid:44s} {passed}/{total:<6d} {invalid:>6d}  {flag}")
    untestable = [u.id for u in ledger.units if not u.asserts]
    if untestable:
        print(f"\n无断言、不可作候选：{len(untestable)} 个（结构模式下全部如此，需要 assertions.json 才有归因）")
    print(f"\n共 {len(ledger.units)} 个单元；只有带断言的才能进编辑池。")
    return 0


# ── optimize ──────────────────────────────────────────────────────────────


def cmd_optimize(args) -> int:
    # 三层前置（台账 / gepa / 原链路）一次查完再报，不让人跑一轮补一个。
    t = _one_target(args, "optimize")
    ledger, artifact, root = _load_ledger(_ledger_path(args, t), t.root, None, granularity=args.granularity)
    budget = Budget.from_artifact(artifact.total_chars(), slack=args.slack_chars)

    base_url = args.base_url or os.environ.get("OPENAI_BASE_URL")
    problems: list[str] = []

    if not any(u.asserts for u in ledger.units):
        problems.append(
            "台账里没有任何带断言的单元 —— 没有 per-unit 分数，搜索等于空转。\n"
            f"    补一层归因：python -m gepa_opt.cli ledger --skill {root} "
            "--runs <workspace 或 iteration-N> --apply"
        )

    ok, detail = gepa_available()
    if not ok:
        problems.append(f"gepa 不可用：{detail}\n    安装：<python> -m pip install gepa")

    try:
        repo = repo_root()
    except FileNotFoundError as e:
        problems.append(str(e))
        repo = None

    if repo is not None:
        problems.extend(
            "原评测链路：" + p
            for p in check_environment(
                repo=repo,
                pack=Path(args.pack),
                base_url=base_url,
                api_key_env=args.api_key_env,
            )
        )

    if problems:
        print(f"optimize 还缺 {len(problems)} 项前置：", file=sys.stderr)
        for p in problems:
            print(f"  - {p}", file=sys.stderr)
        return 2

    assert repo is not None

    work_root = Path(args.work).expanduser() if args.work else default_runs_dir(root, name=t.name)
    runner = RepoCliRunner(
        skill_root=root,
        pack=Path(args.pack).expanduser(),
        work_root=work_root,
        repo=repo,
        target_model=args.target_model,
        judge_model=args.judge_model,
        base_url=base_url,
        api_key_env=args.api_key_env,
        n_sample=args.n,
        concurrency=args.concurrency,
    )

    baseline_source = ""
    if args.from_runs:
        it = resolve_iteration(Path(args.from_runs))
        gradings = load_gradings(it, skill_slug=t.name)
        bench_rate = read_benchmark_rate(it, skill_slug=t.name)
        baseline = build_baseline_from(ledger, artifact, gradings, benchmark_rate=bench_rate)
        baseline_source = f"已有产物 {it}"
    else:
        print("没给 --from：现场跑一轮原评测拿基线（这一步会调用模型）。")
        baseline = build_baseline(ledger, artifact, runner)
        baseline_source = "现场跑的一轮"
    if baseline.rate_source == "benchmark":
        print(f"基线：仓库口径 pass_rate {baseline.card.global_rate:.3f}"
              f"（断言加权参考 {baseline.card.global_passed}/{baseline.card.global_total}），"
              f"字符 {baseline.total_chars}，来源 {baseline_source}")
    else:
        print(f"基线：断言加权 {baseline.card.global_passed}/{baseline.card.global_total}"
              f" = {baseline.card.global_rate:.3f}"
              f"（没读到 benchmark.json，与仓库报告不同口径），"
              f"字符 {baseline.total_chars}，来源 {baseline_source}")

    unit_id = args.unit
    if unit_id == "auto":
        ranked = sorted(
            ((u.rate if u.rate is not None else 1.0), uid)
            for uid, u in baseline.card.units.items()
        )
        if not ranked:
            print("基线没有产出任何单元分数，无法自动选目标。用 --unit 显式指定。", file=sys.stderr)
            return 2
        unit_id = ranked[0][1]
        print(f"自动选择失败率最高的单元：{unit_id}（{ranked[0][0]:.2f}）")

    if unit_id not in {u.id for u in ledger.units}:
        print(f"台账里没有单元 {unit_id}", file=sys.stderr)
        return 2

    ev = SkillEvaluator(
        ledger=ledger,
        artifact=artifact,
        runner=runner,
        baseline=baseline,
        target_unit=unit_id,
        budget=budget,
        n_sample=args.n,
    )
    run = optimize_unit(
        ledger,
        ev,
        unit_id,
        objective=args.objective,
        background=args.background,
        max_proposals=args.max_proposals,
        reflection_lm=args.reflection_lm,
        run_dir=str(work_root),
    )
    out = {
        "unit": unit_id,
        "score": run.score,
        "changed": run.best_text != baseline.texts.get(unit_id),
        "new_text": run.best_text,
        "baseline_from": baseline_source,
        "work_dir": str(work_root),
        "info": run.info,
        "history": ev.history,
        "budget": {
            "max_chars": budget.max_chars,
            "max_delta": budget.max_delta,
            "min_delta": budget.min_delta,
        },
    }

    if args.out:
        unit = next(u for u in ledger.units if u.id == unit_id)
        try:
            written = materialize_candidate(artifact, unit, run.best_text, Path(args.out).expanduser())
            out["written"] = str(written)
            print(f"\n最优候选已写成副本：{written}", file=sys.stderr)
        except (RuntimeError, ValueError) as e:
            print(f"\n没写出副本：{e}", file=sys.stderr)

    print(json.dumps(out, ensure_ascii=False, indent=2)[:4000])
    if args.apply and run.best_text != baseline.texts.get(unit_id):
        print("\n--apply 写回尚未实现：先人工看 new_text，确认后再改。")
    return 0


# ── selftest ──────────────────────────────────────────────────────────────


def cmd_selftest(args) -> int:
    """离线自检：不需要 gepa、不需要模型。验证拆合与拒绝规则。

    多 skill 时逐个跑，任一失败整体返回非 0。
    """
    targets = [t for t in _targets(args) if t.ok]
    if not targets:
        print("没有可读的 skill 目录", file=sys.stderr)
        return 2

    all_ok = True
    for t in targets:
        ledger, artifact, _ = _load_ledger(_ledger_path(args, t), t.root, None, granularity=args.granularity)
        if len(targets) > 1:
            print(f"\n=== {ledger.skill} ===")
        all_ok = _selftest_one(
            ledger, artifact, unit=args.unit if len(targets) == 1 else None, quiet=len(targets) > 1
        ) and all_ok

    if len(targets) > 1:
        print(f"\n{len(targets)} 个 skill：{'全部通过' if all_ok else '有失败项'}")
    return 0 if all_ok else 1


def _selftest_one(ledger, artifact, unit: str | None, quiet: bool = False) -> bool:
    ok = True

    def check(name: str, cond: bool, extra: str = "") -> None:
        nonlocal ok
        ok = ok and cond
        print(f"  {'PASS' if cond else 'FAIL'}  {name}{(' — ' + extra) if extra else ''}")

    if not ledger.units:
        check("台账非空", False, "这个 skill 没有可编辑单元，先看 scan")
        return False

    if not quiet:
        print("1) 拆合保真")
    texts = {u.id: artifact.blocks(u.file)[u.block_index].text for u in ledger.units if u.block_index is not None}
    table: dict[str, list[str]] = {}
    for u in ledger.units:
        for label in u.asserts:
            table.setdefault(label, []).append(u.id)
    runner = MockRunner(ledger_asserts=table)

    has_asserts = bool(table)
    if has_asserts:
        base = build_baseline(ledger, artifact, runner)
        check("基线可建立", base.card.global_total > 0, f"{base.card.global_passed}/{base.card.global_total}")
    else:
        base = None
        check("结构模式识别", True, "台账无断言，跳过基线打分检查")

    ev = SkillEvaluator(
        ledger=ledger,
        artifact=artifact,
        runner=runner,
        baseline=base,
        target_unit=unit or ledger.units[0].id,
        budget=Budget.from_artifact(artifact.total_chars()),
        n_sample=1,
    )

    first = ledger.units[0].id
    changed_one = {first: texts[first] + "\n追加一句用于自检的话。"}
    if has_asserts:
        score_one, info_one = ev(changed_one)
        check("单单元改动被接受", not info_one.get("rejected"), info_one.get("rejected", ""))
        check("分数是有限数", isinstance(score_one, float) and score_one > -1, f"score={score_one}")

        if len(ledger.units) > 1:
            two = dict(changed_one)
            second = ledger.units[1].id
            two[second] = texts[second] + "\n再改一处。"
            score_two, info_two = ev(two)
            check("两单元同改被拒绝", score_two == -1.0, info_two.get("rejected", ""))

        _, info_big = ev({first: "长" * (artifact.total_chars() + 1000)})
        check("超字符上限被拒绝", "超过硬上限" in str(info_big.get("rejected", "")))

        _, info_str = ev("整份 SKILL.md 文本")
        check("整段字符串被拒绝", "单元字典" in str(info_str.get("rejected", "")))

    if not quiet:
        print("\n2) 拼回后未改动部分不变")
    first_unit = ledger.units[0]
    new_texts = artifact.splice({first_unit.file: {first_unit.block_index: changed_one[first]}})
    diff = artifact.changed_units(new_texts)
    check("只报告一个块变化", len(diff) == 1, str(diff))

    identity = artifact.splice(
        {
            f: {u.block_index: texts[u.id] for u in ledger.units if u.file == f and u.id in texts}
            for f in ledger.files
        }
    )
    check(
        "原文替换后逐字节一致",
        all(identity[f] == artifact.text(f) for f in ledger.files),
    )

    if not quiet:
        print(f"\n{'全部通过' if ok else '有失败项'}")
    return ok


# ── revise：读判分，改一个模块，写一份副本 ────────────────────────────────


def cmd_revise(args) -> int:
    """不跑 target、不跑 judge。只读上一轮 grading，改一个模块，写副本。"""
    from .revise import run as run_revise

    t = _one_target(args, "revise")

    if not args.from_runs:
        print("revise 需要 --from：指向上一轮评测产物（workspace 或 iteration-N）", file=sys.stderr)
        return 2
    if not args.pack:
        print("revise 需要 --pack：指向含 case.yaml 的 eval-pack，模块清单从里面读", file=sys.stderr)
        return 2

    it = resolve_iteration(Path(args.from_runs).expanduser())
    gradings = load_gradings(it, skill_slug=t.name)
    if not gradings:
        print(f"{it} 里没有 with_skill 的 grading.json", file=sys.stderr)
        print("确认这轮评测跑完了，且不是只跑了 without_skill。", file=sys.stderr)
        return 2

    model = args.reflection or os.environ.get("REFLECTION_MODEL")
    base_url = args.reflection_base_url or os.environ.get("OPENAI_BASE_URL")
    api_key = os.environ.get(args.api_key_env) or "not-needed"

    if not args.dry_run:
        if not model:
            print("没给改写模型：--reflection <model> 或 export REFLECTION_MODEL=...", file=sys.stderr)
            return 2
        if not base_url:
            print("没给改写端点：--reflection-base-url <url> 或 export OPENAI_BASE_URL=...", file=sys.stderr)
            return 2

    out_root = (
        Path(args.out).expanduser()
        if args.out
        else t.root.parent / f"{t.root.name}-v2"
    )

    print(f"skill       {t.root}")
    print(f"判分产物    {it}")
    print(f"模块清单    {Path(args.pack).expanduser() / 'case.yaml'}")
    print(f"输出        {out_root}{'（dry-run，不落盘）' if args.dry_run else ''}")
    print()

    try:
        result = run_revise(
            skill_root=t.root,
            pack=Path(args.pack).expanduser(),
            iteration_dir=it,
            gradings=gradings,
            out_root=out_root,
            model=model or "",
            base_url=base_url or "",
            api_key=api_key,
            budget_chars=args.budget_chars,
            only_unit=args.unit,
            scope=args.scope,
            dry_run=args.dry_run,
            force=args.force,
            note_dir=state_dir(t.root, name=t.name) / "revisions" if not args.dry_run else None,
            name=t.name,
        )
    except (RuntimeError, FileNotFoundError) as e:
        print(f"\n{e}", file=sys.stderr)
        return 2

    _print_revise(result, args)
    return 0 if result["status"] in ("ok", "dry-run", "noop") else 1


def _print_revise(result: dict, args) -> None:
    modules = result.get("modules") or []
    if modules:
        print(f"{'文件 › 小节':<52}{'级':>3}{'字数':>6}{'失败':>5}{'覆盖':>5}")
        chosen = result.get("module", {})
        for m in sorted(modules, key=lambda x: (-x["failed"], x["file"], x["name"])):
            where = f"{m['file']} › {m['name']}"
            mark = "  ← 本轮改这里" if (m["file"], m["name"]) == (
                chosen.get("file"), chosen.get("name")
            ) else ""
            print(
                f"{where[:50]:<52}{m['level']:>3}{m['chars']:>6}"
                f"{m['failed']:>5}{m['covered']:>5}{mark}"
            )
        print()

    status = result["status"]
    if status == "noop":
        print(f"没有可改的小节：{result.get('reason')}")
        for u in result.get("unowned_detail") or []:
            print(f"  · {u['label']}  {u['text']}  →  {' / '.join(u['refs'])}")
        return

    if status == "dry-run":
        print("── 改写提示词（dry-run，不调用模型）──\n")
        print(result["prompt"])
        return

    if status == "rejected":
        print("改写结果没通过自检，未落盘：", file=sys.stderr)
        for p in result["problems"]:
            print(f"  - {p}", file=sys.stderr)
        print("\n模型原始输出（前 2000 字，供排查）：", file=sys.stderr)
        print(result.get("raw", ""), file=sys.stderr)
        return

    m = result["module"]
    print(f"已改      {m['file']} › {m['name']}（{m['level']} 级标题）")
    print(f"字符差    {result['delta']:+d}")
    print(f"输出      {result['out']}")
    if result.get("note"):
        print(f"记录      {result['note']}")
    if result.get("unowned"):
        print(f"\n另有 {result['unowned']} 条失败断言的 refs 对不上任何已声明小节，本轮没动：")
        for u in result.get("unowned_detail") or []:
            print(f"  · {u['label']}  {u['text']}  →  {' / '.join(u['refs'])}")
    print("\n未验证：改完是否更好，要你下一轮手写答卷 + 主流程判分才能确认。")


# ── 参数 ──────────────────────────────────────────────────────────────────


def _add_skill(p: argparse.ArgumentParser, *, required: bool = True) -> None:
    """三种指路方式，可混用。前端用 --skill 重复传，脚本用 --skills-root 一次扫。

    注意：这里不给 --skill 设 argparse 的 required——只给 --skills-root 也是合法的，
    真正的"至少给一个"由 collect_targets 统一校验。
    """
    p.add_argument(
        "--skill",
        action="append",
        default=None,
        metavar="DIR",
        help="skill 目录，可重复：--skill a --skill b",
    )
    p.add_argument("--skills", metavar="A,B,C", help="逗号分隔的多个 skill 目录")
    p.add_argument("--skills-root", metavar="DIR", help="装着很多 skill 的目录，自动往下找 SKILL.md")


def _add_granularity(p: argparse.ArgumentParser) -> None:
    """单元粒度。默认 section：一个标题小节 = 一个单元，与 revise 的模块同构，
    这样 optimize 改出来的 best_text 能直接按小节拼回去（也能被 revise 接着改）。
    para 是旧行为（段落 / 列表项），只在要兼容老台账时用。
    """
    p.add_argument(
        "--granularity",
        choices=["section", "para"],
        default="section",
        help="单元粒度：section=标题小节（默认，与 revise 对齐）；para=段落/列表项（旧行为）",
    )


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="gepa_opt", description="GEPA × 编辑单元 接入层")
    sub = p.add_subparsers(dest="cmd", required=True)

    s0 = sub.add_parser("scan", help="列出可编辑单元，零配置")
    _add_skill(s0)
    _add_granularity(s0)
    s0.add_argument("--files", help="逗号分隔，默认自动发现")
    s0.add_argument("--editable", help="逗号分隔，默认等于 files")
    s0.add_argument("--include-references", action="store_true", help="把 references/*.md 也算进来")
    s0.add_argument("--full", action="store_true", help="列出每一块，默认只按小节汇总")
    s0.add_argument("--min-chars", type=int, default=8, help="短于这个长度的块跳过")
    s0.add_argument("--json", action="store_true", help="输出 JSON（前端用）")
    s0.set_defaults(func=cmd_scan)

    b = sub.add_parser("batch", help="批量处理一批 skill，输出索引 JSON")
    _add_skill(b)
    _add_granularity(b)
    b.add_argument("--out", help="把索引写到文件")
    b.add_argument("--files")
    b.add_argument("--editable")
    b.add_argument("--include-references", action="store_true")
    b.add_argument("--min-chars", type=int, default=8)
    b.add_argument("--json", action="store_true")
    b.add_argument("--with-units", action="store_true", help="索引里带每个单元的明细（体积大）")
    b.add_argument("--apply", action="store_true", help="同时给每个 skill 生成 units.yaml")
    b.set_defaults(func=cmd_batch)

    a = sub.add_parser("ledger", help="生成单元台账")
    _add_skill(a)
    _add_granularity(a)
    a.add_argument("--assertions", help="断言快照 json；不给她就按结构切块")
    a.add_argument("--runs", metavar="DIR", help="直接用一轮评测产物（workspace / iteration-N）里的 label+refs 建归一")
    a.add_argument("--pack", metavar="DIR", help="eval-pack 目录；产物里没带 refs 时按断言原文回补")
    a.add_argument("--out", help="默认 config/<skill>/units.yaml；多 skill 时忽略")
    a.add_argument("--files", help="逗号分隔，默认自动发现")
    a.add_argument("--editable", help="逗号分隔，默认可编辑全部 files")
    a.add_argument("--include-references", action="store_true")
    a.add_argument("--min-chars", type=int, default=8)
    a.add_argument("--json", action="store_true")
    a.add_argument("--apply", action="store_true")
    a.set_defaults(func=cmd_ledger)

    d = sub.add_parser("diagnose", help="per-unit 失败率，不调模型")
    _add_skill(d)
    _add_granularity(d)
    d.add_argument("--ledger", help="默认 config/<skill>/units.yaml")
    d.add_argument("--runs", "--gradings", dest="runs", metavar="DIR",
                   help="上一轮评测产物（workspace 或 iteration-N）；--gradings 是同一个参数")
    d.add_argument("--grading", nargs="*", help="一个或多个 grading.json")
    d.set_defaults(func=cmd_diagnose)

    o = sub.add_parser("optimize", help="对单个单元跑一轮 GEPA")
    _add_skill(o)
    _add_granularity(o)
    o.add_argument("--ledger", help="默认 config/<skill>/units.yaml")
    o.add_argument("--pack", required=True, help="eval-pack 目录（含 case.yaml），与原 CLI 的 --eval-pack 同一个")
    o.add_argument("--from", dest="from_runs", metavar="DIR",
                   help="上一轮评测产物（workspace 或 iteration-N）。给了就不重跑基线")
    o.add_argument("--work", help="新跑评测的工作目录，默认 config/<skill>/runs")
    o.add_argument(
        "--out",
        metavar="DIR",
        help="把最优候选写成一份 skill 副本（与 revise 同一条拼接/写盘路径），"
        "方便下一步接着改或复评。目录已存在时报错，不会覆盖。",
    )
    o.add_argument("--unit", default="auto")
    o.add_argument("--n", type=int, default=3, help="每个 case 的采样次数（= 跑几轮原 CLI）")
    o.add_argument("--max-proposals", type=int, default=20)
    o.add_argument("--concurrency", type=int, default=1)
    o.add_argument("--slack-chars", type=int, default=300)
    o.add_argument("--target", dest="target_model", help="target 模型，透传给原 CLI")
    o.add_argument("--judge", dest="judge_model", help="judge 模型，透传给原 CLI")
    o.add_argument("--base-url", help="OpenAI 兼容端点，透传给原 CLI")
    o.add_argument("--api-key-env", default="OPENAI_API_KEY")
    o.add_argument("--reflection-lm")
    o.add_argument("--objective", default="让这个单元里的规则更容易被判定为已执行，同时不增加字符。")
    o.add_argument("--background", default="")
    o.add_argument("--apply", action="store_true")
    o.set_defaults(func=cmd_optimize)

    r = sub.add_parser(
        "revise",
        help="读判分，改一个模块，写一份副本（不跑 target / judge）",
    )
    _add_skill(r)
    r.add_argument("--from", dest="from_runs", required=True, metavar="DIR",
                   help="上一轮评测产物（workspace 或 iteration-N）")
    r.add_argument("--pack", required=True, metavar="DIR",
                   help="含 case.yaml 的 eval-pack；模块清单取自 skill_sections")
    r.add_argument("--out", metavar="DIR", help="输出目录，默认 <skill>-v2")
    r.add_argument("--unit", help="指定改哪个小节：名字、文件名或 `文件 › 小节`；默认挑失败最多的")
    r.add_argument(
        "--scope",
        choices=["all", "skill"],
        default="all",
        help="all=case 里声明的所有文件（含 references，默认）；skill=只改 SKILL.md",
    )
    r.add_argument("--reflection", help="改写模型；也可 export REFLECTION_MODEL")
    r.add_argument("--reflection-base-url", help="改写端点；也可 export OPENAI_BASE_URL")
    r.add_argument("--api-key-env", default="OPENAI_API_KEY")
    r.add_argument("--budget-chars", type=int, default=300, help="正文允许增加的字数")
    r.add_argument("--dry-run", action="store_true", help="只打印提示词，不调模型、不落盘")
    r.add_argument("--force", action="store_true", help="输出目录已存在时覆盖")
    r.set_defaults(func=cmd_revise)

    t = sub.add_parser("selftest", help="离线自检（不需要 gepa / 模型）")
    _add_skill(t)
    _add_granularity(t)
    t.add_argument("--ledger", help="默认 config/<skill>/units.yaml")
    t.add_argument("--unit")
    t.set_defaults(func=cmd_selftest)

    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except (FileNotFoundError, NotADirectoryError) as e:
        print(str(e), file=sys.stderr)
        return 2
    except ValueError as e:
        print(str(e), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
