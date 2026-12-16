#!/usr/bin/env python3
"""
new_pack.py —— 为 skill 生成 / 复用 eval case。

规则：
  1. 目录名固定为 <skillname>_case，skillname 取自 SKILL.md frontmatter 的 name
     （不是中文目录名），顺带满足 agentskills.io 的「父目录名 = name」要求。
  2. 先在 eval/cases/ 下搜索：先读各包 case.* 的 skill: 字段，读不到再比目录名。
     找到就复用，绝不覆盖 —— 手写的东西最怕被冲掉。
  3. 找不到才建：eval/cases/<name>_case/case.yaml。
     骨架里预填 skill_sections（该 skill 的全部标题小节），题面和断言留空给人写。
     断言不预生成：没有出题模型，也不该凭空造判据。
  4. 默认 dry-run，只打印计划；要落盘必须显式加 --apply。

用法：
  # 看一个 skill 的情况（不落盘）
  python3 eval/new_pack.py "/path/to/Skill之教学内容开发"

  # 真建
  python3 eval/new_pack.py "/path/to/Skill之教学内容开发" --apply

  # 批量扫描某个目录下所有 skill
  python3 eval/new_pack.py --all ~/Desktop --apply

  # 只出机器可读结果（工作台导入后调用）
  python3 eval/new_pack.py "<skill 目录>" --apply --json
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
CASES = HERE / "cases"
CASE_FILES = ("case.yaml", "case.yml", "case.json")
CASE_DIR_SUFFIX = "_case"

NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*$")
FENCE_RE = re.compile(r"^\s*(```|~~~)")

CASE_TEMPLATE = """\
# {name}{suffix} —— {name} 的评测 case（可编辑）
#
# 这份文件归你维护：题面、断言、refs 都能直接改。
# 再导入同名 skill 只会命中「复用」，不会覆盖这里。
#
#   skill:             这份 case 测哪个 skill
#   static_cases[].id  这张答卷叫什么（= 答卷文件名，不是 skill 名）；
#                      只能用英文小写 + 数字 + 短横线，不能带下划线
#                      （目录名可以带下划线，id 不行，否则 loadEvalPack 会直接报错）
#   skill_sections     revise 的候选模块清单；不想让它动的小节，从这里删掉
#   prompt             这一次任务怎么问（跑一次，产出一张答卷）
#   assertions         多条判定题，全部判同一张答卷；refs 指到原文
#
# 预检：node eval/run-judge.mjs --skill "<skill 目录>" \\
#         --pack eval/cases/{name}{suffix} --check-only
# 判分：node eval/run-judge.mjs --skill "<skill 目录>" \\
#         --pack eval/cases/{name}{suffix} --outputs eval/answers
#       答卷放 eval/answers/{case_id}.md

skill: {name}

static_cases:
  - id: {case_id}
    name: {name} 基础评测

    # revise 只在这几个小节里挑一个改；删掉的不参与归因。
{section_block}

    # 用户会原样说出口的那句话；不要写「根据 SKILL.md」这类元话语。
    prompt: |
      在这里写题面。

    # 仅供人读：有 assertions 时判分不读它。
    # 但断言留空时，SDK 会把这段提升成「唯一断言」，占位文字就被当成判分标准，
    # pass_rate 会退化成一句没有意义的话。所以判分前必须把下面的 assertions 填好。
    expected_output: |
      在这里写期望产出（人读；判分前请填好下面的 assertions）。

    # 判分标准只有这几条，写什么判什么，不预生成。
    # 每条点名可验证锚点：章节名、表头列名、标记词、数字、产出物名称。
    # 每条都要带 label 与 refs：refs[].section 用上面 skill_sections 的「模块名称」
    # （去掉「文件 ›」前缀），refs[].quote 必须是该模块正文里逐字可找到的原句；
    # revise 靠 (file, section) 把失败断言挂回模块，没有 refs 就归因不了。
    assertions: []
    #  - label: 模块名称这一列真的写了具体名称
    #    text: "主表 C 列（Topic / Content）每行写出模块或内容主题的具体名称，出现口号式主题名或留空的判 FAIL"
    #    refs:
    #      - file: SKILL.md
    #        section: {first_section}
    #        quote: "把上面那一节里最相关的一句原文逐字抄在这里"
"""


def read_frontmatter_name(skill_dir: Path) -> str | None:
    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file():
        return None
    text = skill_md.read_text(encoding="utf-8", errors="replace")
    match = re.match(r"^---\r?\n(.*?)\r?\n---", text, re.S)
    if not match:
        return None
    for line in match.group(1).splitlines():
        found = re.match(r"^name:\s*(.+?)\s*$", line)
        if found:
            return found.group(1).strip("'\"")
    return None


def headings_of(path: Path) -> list[str]:
    """标题行，跳过代码围栏里的伪标题。"""
    out: list[str] = []
    fence: str | None = None
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        f = FENCE_RE.match(line)
        if f:
            if fence is None:
                fence = f.group(1)
            elif f.group(1) == fence:
                fence = None
            continue
        if fence is not None:
            continue
        m = HEADING_RE.match(line)
        if m:
            out.append(m.group(2))
    return out


def collect_sections(skill_dir: Path) -> list[str]:
    """该 skill 的可编辑小节，格式与 revise 的 case.yaml 一致：文件 › 小节。"""
    files = ["SKILL.md"] if (skill_dir / "SKILL.md").is_file() else []
    refs = skill_dir / "references"
    if refs.is_dir():
        files += [f"references/{p.name}" for p in sorted(refs.glob("*.md"))]

    out: list[str] = []
    for rel in files:
        for title in headings_of(skill_dir / rel):
            entry = f"{rel} › {title}"
            if entry not in out:
                out.append(entry)
    return out


def section_block(sections: list[str]) -> str:
    if not sections:
        return "    skill_sections: []"
    lines = ["    skill_sections:"]
    lines += [f"      - {json.dumps(s, ensure_ascii=False)}" for s in sections]
    return "\n".join(lines)


def pack_skill_of(case_path: Path) -> str | None:
    """读包内 case.* 的 skill: 字段。"""
    try:
        text = case_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    found = re.search(r"^skill:\s*(.+?)\s*$", text, re.M)
    return found.group(1).strip("'\"") if found else None


def case_file_in(folder: Path) -> Path | None:
    for filename in CASE_FILES:
        path = folder / filename
        if path.is_file():
            return path
    return None


def find_pack(skill_name: str) -> tuple[Path | None, str]:
    """返回 (已有 case 目录, 命中方式)。先查 skill: 字段，再查目录名。"""
    if not CASES.is_dir():
        return None, ""

    folders = [p for p in sorted(CASES.iterdir()) if p.is_dir()]
    # 也看 eval/cases 根下直接放的 case.yaml
    if case_file_in(CASES):
        folders.insert(0, CASES)

    for folder in folders:
        path = case_file_in(folder)
        declared = pack_skill_of(path) if path else None
        if declared and declared == skill_name:
            return folder, "case.yaml 的 skill 字段"

    for folder in folders:
        if folder.name in (skill_name, skill_name + CASE_DIR_SUFFIX):
            return folder, "目录名"

    return None, ""


def process(skill_dir: Path, apply: bool, seen: dict[str, Path]) -> dict:
    row = {"skill": str(skill_dir), "name": "", "status": "", "detail": "", "case": ""}

    if not (skill_dir / "SKILL.md").is_file():
        row["status"] = "跳过"
        row["detail"] = "没有 SKILL.md"
        return row

    name = read_frontmatter_name(skill_dir)
    if not name:
        row["status"] = "跳过"
        row["detail"] = "frontmatter 缺 name 字段"
        return row

    row["name"] = name

    if not NAME_RE.match(name):
        row["status"] = "跳过"
        row["detail"] = f"name 不合规（需小写字母数字短横线）：{name}"
        return row

    if name in seen and seen[name] != skill_dir:
        row["status"] = "冲突"
        row["detail"] = f"与 {seen[name]} 同名，只能有一个 case；先改其中一个的 frontmatter name"
        return row
    seen.setdefault(name, skill_dir)

    pack_dir, how = find_pack(name)
    if pack_dir is not None:
        row["status"] = "复用"
        rel = pack_dir.relative_to(REPO) if pack_dir != CASES else Path("eval/cases")
        row["detail"] = f"{rel}（靠{how}匹配）"
        row["case"] = str(case_file_in(pack_dir) or "")
        return row

    target = CASES / f"{name}{CASE_DIR_SUFFIX}"
    if target.exists():
        row["status"] = "跳过"
        row["detail"] = f"{target.relative_to(REPO)} 已存在但读不到 skill 标记，检查 case.yaml 的 skill: 字段"
        row["case"] = str(case_file_in(target) or "")
        return row

    sections = collect_sections(skill_dir)
    body = CASE_TEMPLATE.format(
        name=name,
        suffix=CASE_DIR_SUFFIX,
        case_id=f"{name}-case",
        section_block=section_block(sections),
        first_section=sections[0].split(" › ", 1)[-1] if sections else "第一节目录名",
    )

    actions = [f"建目录 {target.relative_to(REPO)}"]
    if apply:
        target.mkdir(parents=True, exist_ok=True)
        (target / "case.yaml").write_text(body, encoding="utf-8")
    actions.append(f"写 case.yaml（{len(sections)} 个 skill_sections 待删改，断言待写）")

    row["status"] = "新建" if apply else "将新建"
    row["detail"] = "；".join(actions)
    row["case"] = str(target / "case.yaml")
    return row


def collect(args) -> list[Path]:
    if args.all:
        roots = [Path(p).expanduser().resolve() for p in args.all]
        found: list[Path] = []
        for root in roots:
            if not root.is_dir():
                continue
            for current, dirnames, filenames in os.walk(root):
                depth = len(Path(current).relative_to(root).parts)
                if depth > 2:
                    dirnames[:] = []
                    continue
                dirnames[:] = [d for d in sorted(dirnames) if not d.startswith(".")]
                if "SKILL.md" in filenames:
                    found.append(Path(current))
                    dirnames[:] = []
        return found
    return [Path(p).expanduser().resolve() for p in args.skills]


def main() -> int:
    parser = argparse.ArgumentParser(
        description="为 skill 生成/复用 eval case（默认 dry-run）",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument("skills", nargs="*", help="skill 目录路径，可多个")
    parser.add_argument("--all", nargs="+", metavar="DIR", help="扫描这些目录下所有 skill")
    parser.add_argument("--apply", action="store_true", help="真的落盘（默认只打印计划）")
    parser.add_argument("--force", action="store_true", help="保留参数：当前不会覆盖已有 case.yaml（避免冲掉手写断言）")
    parser.add_argument("--list", action="store_true", help="只输出清单，等同于 dry-run")
    parser.add_argument("--json", action="store_true", help="只输出 JSON（给工作台导入后调用）")
    args = parser.parse_args()

    if not args.skills and not args.all:
        parser.print_help()
        return 2

    skill_dirs = collect(args)
    if not skill_dirs:
        if args.json:
            print(json.dumps({"ok": False, "error": "no-skill", "rows": []}, ensure_ascii=False))
        else:
            print("没有找到任何含 SKILL.md 的目录。", file=sys.stderr)
        return 1

    apply = args.apply and not args.list
    seen: dict[str, Path] = {}
    rows = [process(d, apply, seen) for d in skill_dirs]

    if args.json:
        print(json.dumps({"ok": True, "apply": apply, "cases": str(CASES), "rows": rows}, ensure_ascii=False))
        return 0

    mode = "APPLY（会落盘）" if apply else "DRY-RUN（不落盘）"
    print(f"\n模式：{mode}    cases：{CASES.relative_to(REPO)}\n")

    width = max([len(Path(r["skill"]).name) for r in rows] + [4])
    for r in rows:
        print(f"  {r['status']:<5} {Path(r['skill']).name:<{width}}  {r['name']}")
        if r["detail"]:
            print(f"        └─ {r['detail']}")

    def count(*statuses: str) -> int:
        return sum(1 for r in rows if r["status"] in statuses)

    print(
        f"\n合计：新建 {count('新建', '将新建')}，复用 {count('复用')}，"
        f"跳过 {count('跳过')}，冲突 {count('冲突')}"
    )
    if not apply:
        print("这是 dry-run。确认无误后加 --apply 才会真正建目录。\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
