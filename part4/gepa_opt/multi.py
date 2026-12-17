"""批量入口：前端一次丢进来很多个 skill 文件夹时用。

单个 skill 的命令（diagnose / optimize）仍然只认一个目标——它们要指定
pack、目标单元、采样次数，天然是单条流水线。但「列出所有待填充物」
「给每个 skill 出台账」这种动作必须能一次吃下 N 个目录，否则前端得
自己循环调命令行。

这里的约定：
  - 一个 skill 出错不拖垮整批，错误记进该条目的 error，整批照跑。
  - 结果是一份可以 JSON 序列化的索引，前端直接渲染成列表。
  - 不写任何文件；要不要落盘由调用方（cli）决定。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

from .state import default_assertions_path, default_ledger_path, state_dir
from .units import Artifact, discover_files, discover_skills, skill_name_of, structural_units


@dataclass
class SkillTarget:
    """一个待处理的 skill 目录。构造时不做 IO，失败信息放进 error。"""

    root: Path
    name: str = ""
    rel: str = ""  # 相对 skills-root 的路径，重名时用来区分
    files: list[str] = field(default_factory=list)
    editable: list[str] = field(default_factory=list)
    error: str | None = None

    def __post_init__(self) -> None:
        if not self.name:
            self.name = self.root.name

    @property
    def ok(self) -> bool:
        return self.error is None


def _slug(text: str) -> str:
    import re

    cleaned = re.sub(r"[^\w\u4e00-\u9fff]+", "-", text or "").strip("-")
    return cleaned or "skill"


def frontmatter_name(root: Path) -> str | None:
    """读 SKILL.md 开头 frontmatter 的 `name:`。

    skill 自己声明的名字比目录名可信：用户从别处拷来的包常常叫
    `xxx-main`、`skill(1)` 这种，frontmatter 里才是真名。
    """
    p = Path(root) / "SKILL.md"
    if not p.is_file():
        return None
    try:
        lines = p.read_text(encoding="utf-8").splitlines()[:40]
    except OSError:
        return None
    if not lines or lines[0].strip() != "---":
        return None
    for line in lines[1:]:
        if line.strip() == "---":
            break
        if line.strip().startswith("name:"):
            v = line.split(":", 1)[1].strip().strip("'\"")
            if v:
                return v
    return None


def _dedupe_names(targets: list[SkillTarget]) -> None:
    """重名时用相对路径兜底，再重名就加序号。配置目录不能撞。"""
    counts: dict[str, int] = {}
    for t in targets:
        counts[t.name] = counts.get(t.name, 0) + 1

    final: dict[str, int] = {}
    for t in targets:
        if counts[t.name] > 1:
            base = _slug(t.rel.replace("/", "-")) if t.rel else t.name
            if base != t.name:
                t.name = base
        n = final.get(t.name, 0) + 1
        final[t.name] = n
        if n > 1:
            t.name = f"{t.name}-{n}"


def _split_csv(value: str | None) -> list[str]:
    if not value:
        return []
    return [p.strip() for p in value.split(",") if p.strip()]


def collect_targets(
    *,
    skills: list[str] | None = None,
    skills_csv: str | None = None,
    skills_root: str | None = None,
    files: str | None = None,
    editable: str | None = None,
    include_references: bool = False,
) -> list[SkillTarget]:
    """把三种给法合并成一份去重后的目标列表。

    优先级不重要——它们只是三种指路方式，最终都归一到绝对路径：
      --skill a --skill b      重复参数，前端最常用（不用自己拼逗号）
      --skills a,b,c           一次给一串
      --skills-root dir        给一个装着很多 skill 的目录，自动往下找
    """
    raw: list[tuple[Path, str]] = []

    for s in skills or []:
        raw.append((Path(s).expanduser(), ""))
    for s in _split_csv(skills_csv):
        raw.append((Path(s).expanduser(), ""))

    if skills_root:
        root = Path(skills_root).expanduser().resolve()
        if not root.is_dir():
            return [SkillTarget(root=root, error=f"--skills-root 不是目录：{root}")]
        found = discover_skills(root)
        if not found:
            return [
                SkillTarget(
                    root=root,
                    error=f"{root} 下没有找到任何含 SKILL.md 的目录（往下找了 4 层）",
                )
            ]
        raw.extend((f, str(f.relative_to(root))) for f in found)

    if not raw:
        raise ValueError("没有指定任何 skill：用 --skill / --skills / --skills-root")

    targets: list[SkillTarget] = []
    seen: set[Path] = set()
    for p, rel in raw:
        try:
            root = p.resolve()
        except OSError as e:  # 路径损坏
            targets.append(SkillTarget(root=p, error=f"无法解析路径：{e}"))
            continue
        if root in seen:
            continue
        seen.add(root)

        t = SkillTarget(root=root, rel=rel)
        if not root.is_dir():
            t.error = "不是目录"
            targets.append(t)
            continue
        try:
            t.files = [f.strip() for f in _split_csv(files)] or discover_files(
                root, include_references=include_references
            )
            t.editable = [f.strip() for f in _split_csv(editable)] or list(t.files)
            t.editable = [f for f in t.editable if f in t.files] or list(t.files)
            # 扫描出来的嵌套目录（skills-root/a/b）光看末级目录名会重义，
            # 用相对路径拼一个能自解释的名字：c-skill-sub。
            fallback = _slug(rel.replace("/", "-")) if "/" in rel else root.name
            t.name = frontmatter_name(root) or fallback
        except (FileNotFoundError, NotADirectoryError, OSError) as e:
            t.error = str(e)
        targets.append(t)

    _dedupe_names(targets)
    return targets


def scan_target(
    target: SkillTarget,
    min_chars: int = 8,
    include_units: bool = True,
    granularity: str = "section",
) -> dict:
    """把一个 skill 的待填充物整理成 JSON 友好的结构。"""
    if not target.ok:
        return {
            "name": target.name,
            "root": str(target.root),
            "error": target.error,
            "files": [],
            "chars": 0,
            "unit_count": 0,
            "sections": [],
            "has_assertions": False,
            "assertion_count": 0,
            "ledger_path": str(default_ledger_path(target.root, name=target.name)),
            "ledger_exists": default_ledger_path(target.root, name=target.name).exists(),
            "state_dir": str(state_dir(target.root, name=target.name)),
        }

    artifact = Artifact(target.root, target.files, granularity=granularity)

    sections: list[dict] = []
    total = 0
    for rel in target.editable:
        units = structural_units(artifact, rel, min_chars=min_chars)
        total += len(units)
        by_section: dict[str, list] = {}
        for u in units:
            by_section.setdefault(u.section, []).append(u)
        for name, group in by_section.items():
            blocks = artifact.blocks(rel)
            entry = {
                "file": rel,
                "name": name,
                "unit_count": len(group),
                "chars": sum(len(blocks[u.block_index].text) for u in group),
            }
            if include_units:
                entry["units"] = [
                    {
                        "id": u.id,
                        "chars": len(blocks[u.block_index].text),
                        "kind": blocks[u.block_index].kind,
                        "preview": blocks[u.block_index].text.strip().splitlines()[0][:80],
                    }
                    for u in group
                ]
            sections.append(entry)

    apath = default_assertions_path(target.root, name=target.name)
    assertion_count = 0
    if apath.exists():
        try:
            doc = json.loads(apath.read_text(encoding="utf-8"))
            assertion_count = sum(len(c.get("assertions") or []) for c in doc.get("cases", []))
        except (json.JSONDecodeError, OSError):
            assertion_count = 0

    return {
        "name": target.name,
        "root": str(target.root),
        "error": None,
        "files": target.files,
        "editable": target.editable,
        "chars": artifact.total_chars(),
        "unit_count": total,
        "sections": sections,
        "has_assertions": assertion_count > 0,
        "assertion_count": assertion_count,
        "ledger_path": str(default_ledger_path(target.root, name=target.name)),
        "ledger_exists": default_ledger_path(target.root, name=target.name).exists(),
        "state_dir": str(state_dir(target.root, name=target.name)),
    }


def build_index(
    targets: list[SkillTarget],
    *,
    min_chars: int = 8,
    config_root: Path | None = None,
    include_units: bool = False,
    granularity: str = "section",
) -> dict:
    """整批 skill 的索引。前端拿这一份就够渲染列表页。

    include_units=False 时只到小节级：几十个 skill 的逐块明细能把 JSON 撑到几 MB，
    列表页用不上。要看某个 skill 的块，再单独 scan 那一个。
    """
    rows = [
        scan_target(t, min_chars=min_chars, include_units=include_units, granularity=granularity)
        for t in targets
    ]
    ok = [r for r in rows if r["error"] is None]
    return {
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "config_root": str(config_root or state_dir(targets[0].root, name=targets[0].name).parent),
        "skill_count": len(rows),
        "ok_count": len(ok),
        "error_count": len(rows) - len(ok),
        "total_units": sum(r["unit_count"] for r in ok),
        "total_chars": sum(r["chars"] for r in ok),
        "with_assertions": sum(1 for r in ok if r["has_assertions"]),
        "skills": rows,
    }
