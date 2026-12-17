"""编辑单元台账：把断言上的 refs 收敛成「单元」，并给出单元 ↔ 断言的映射。

台账是 part4 的唯一事实来源。它回答两个问题：
  1. GEPA 可以改哪些文本块（seed_candidate 的组件）；
  2. 每个块的分数由哪些断言决定（用来算 per-unit pass_rate）。

为什么不直接用 GEPA 的「整段 SKILL.md 当候选」：
  整段变异没法归因（改了 5 处，涨了不知道哪处起作用），也没法回滚。
  单元级组件让 GEPA 的 Pareto 前沿落在「判断点」这一层，而不是文件这一层。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from .units import Artifact, Block, Unit


def _slug(text: str, limit: int = 20) -> str:
    """把中文小节名压成可读的 id 片段：去掉标点，保留汉字与字母数字。"""
    cleaned = re.sub(r"[^\w\u4e00-\u9fff]+", "", text or "")
    return cleaned[:limit] or "sec"


@dataclass
class Ledger:
    skill: str
    skill_root: Path
    files: list[str]
    units: list[Unit]
    unresolved: list[dict] = field(default_factory=list)
    assertions: dict[str, dict] = field(default_factory=dict)  # label -> assertion
    # 断言的主归属单元：取它第一个 ref 落到的块。
    # 一个断言的其余 refs 是"旁证"，可能指向别的段，不能都算成该断言的归属单元，
    # 否则改一个单元会同时抬高三四个单元的分数，归因就废了。
    primary: dict[str, str] = field(default_factory=dict)  # label -> unit id
    # 落在不可编辑文件里的引用，只作旁证与字符预算，不建单元
    context_refs: list[dict] = field(default_factory=list)

    # ── 查询 ──────────────────────────────────────────────────────────────

    def unit_of_block(self, file: str, block_index: int) -> Unit | None:
        for u in self.units:
            if u.file == file and u.block_index == block_index:
                return u
        return None

    def asserts_for(self, unit: Unit) -> list[dict]:
        return [self.assertions[l] for l in unit.asserts if l in self.assertions]

    def unit_for_label(self, label: str) -> list[Unit]:
        return [u for u in self.units if label in u.asserts]

    def assert_unit_map(self) -> dict[str, list[str]]:
        """断言 label -> 单元 id 列表。一个断言可能被多个单元共同支撑。"""
        out: dict[str, list[str]] = {}
        for u in self.units:
            for label in u.asserts:
                out.setdefault(label, []).append(u.id)
        return out

    # ── 序列化 ────────────────────────────────────────────────────────────

    def to_dict(self, artifact: Artifact | None = None) -> dict:
        units = []
        for u in self.units:
            entry = {
                "id": u.id,
                "file": u.file,
                "section": u.section,
                "locate": u.locate,
                "asserts": list(u.asserts),
                "rationale": u.rationale,
            }
            if artifact and u.block_index is not None and u.file in artifact.files:
                block = artifact.blocks(u.file)[u.block_index]
                entry["chars"] = len(block.text)
                entry["preview"] = block.text.strip().splitlines()[0][:80]
            units.append(entry)
        return {
            "skill": self.skill,
            "skill_root": str(self.skill_root),
            "files": self.files,
            "units": units,
            "primary": self.primary,
            "context_ref_count": len(self.context_refs),
            "unresolved": self.unresolved,
        }


def load_assertions(path: Path) -> dict:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def collect_refs(assertions_doc: dict) -> list[dict]:
    """把 (label, ref) 拍平成一条条待定位记录，label 去重合并。"""
    seen: dict[tuple, dict] = {}
    for case in assertions_doc.get("cases", []):
        for a in case.get("assertions", []):
            label = a.get("label") or f"a{a.get('index')}"
            for ref in a.get("refs") or []:
                file = ref.get("file") or "SKILL.md"
                section = ref.get("section") or ""
                quote = (ref.get("quote") or "").strip()
                if not quote:
                    continue
                key = (file, section, quote)
                if key in seen:
                    if label not in seen[key]["labels"]:
                        seen[key]["labels"].append(label)
                else:
                    seen[key] = {
                        "file": file,
                        "section": section,
                        "quote": quote,
                        "labels": [label],
                    }
    return list(seen.values())


def _build_structural_ledger(
    skill_root: Path,
    files: list[str] | None,
    editable: set[str],
    min_chars: int,
    name: str | None = None,
    granularity: str = "section",
) -> tuple[Ledger, Artifact]:
    """没有断言时的台账：把可编辑文件按结构切块，每块一个单元。"""
    from .units import discover_files, skill_name_of, structural_units

    used_files = files or discover_files(skill_root, include_references=bool(editable - {"SKILL.md"}))
    missing = [f for f in used_files if not (skill_root / f).exists()]
    if missing:
        raise FileNotFoundError(f"skill 目录缺少这些文件：{', '.join(missing)}")

    artifact = Artifact(skill_root, used_files, granularity=granularity)

    units: list[Unit] = []
    for rel in used_files:
        if rel not in editable:
            continue
        units.extend(structural_units(artifact, rel, min_chars=min_chars))

    ledger = Ledger(
        skill=name or skill_name_of(skill_root),
        skill_root=skill_root,
        files=used_files,
        units=units,
        unresolved=[],
        assertions={},
        primary={},
        context_refs=[],
    )
    return ledger, artifact


def build_ledger(
    skill_root: Path,
    assertions_doc: dict | None = None,
    files: list[str] | None = None,
    editable_files: list[str] | None = None,
    min_chars: int = 8,
    name: str | None = None,
    granularity: str = "section",
) -> tuple[Ledger, Artifact]:
    """建台账。两条路，按有没有断言自动选：

    有断言（assertions_doc）→ 从 refs 反推单元，单元带 asserts，能算 per-unit 分数。
    没有断言（None）        → 纯结构切块，单元不带 asserts，只能跑「先看清单」和
                              人工指定目标单元；分数退化为全局通过率。

    第二条路是为了「手动拉一个 skill 文件夹进来就能开工」——不用先准备 case.yaml。
    代价写在 scoring 里：没有断言就没有归因，只有全局分。
    """
    skill_root = Path(skill_root).expanduser().resolve()
    editable = set(editable_files or ["SKILL.md"])

    if assertions_doc is None:
        return _build_structural_ledger(
            skill_root, files, editable, min_chars, name, granularity=granularity
        )

    refs = collect_refs(assertions_doc)

    used_files = files or sorted({r["file"] for r in refs}) or ["SKILL.md"]
    missing = [f for f in used_files if not (skill_root / f).exists()]
    if missing:
        raise FileNotFoundError(f"skill 目录缺少这些文件：{', '.join(missing)}")

    artifact = Artifact(skill_root, used_files, granularity=granularity)
    target_refs = [r for r in refs if r["file"] in editable]
    context_refs = [r for r in refs if r["file"] not in editable]

    # (file, block_index) -> 聚合信息
    buckets: dict[tuple[str, int], dict] = {}
    unresolved: list[dict] = []
    first_seen: dict[str, tuple[str, int]] = {}
    for ref in target_refs:
        block = artifact.locate(ref["file"], ref["quote"], ref["section"])
        if block is None:
            # 退一步：全文件唯一命中就算（refs 里的 section 名可能和标题略有出入）
            block = artifact.find_block(ref["file"], ref["quote"])
        if block is None:
            unresolved.append(ref)
            continue
        key = (ref["file"], block.index)
        for label in ref["labels"]:
            first_seen.setdefault(label, key)
        bucket = buckets.setdefault(
            key,
            {
                "file": ref["file"],
                "block": block,
                "locates": [],
                "labels": [],
                "sections": set(),
            },
        )
        bucket["locates"].append(ref["quote"])
        bucket["sections"].add(ref["section"])
        for label in ref["labels"]:
            # 一条断言只归到一个单元（它第一个 ref 落到的块）。
            # 其余 refs 是旁证：如果也塞进别的单元，改一处会同时抬高几个单元的分数。
            if first_seen[label] == key and label not in bucket["labels"]:
                bucket["labels"].append(label)

    # 按文件、块序生成稳定 id
    order = sorted(buckets.items(), key=lambda kv: (kv[0][0], kv[0][1]))
    per_section_counter: dict[tuple[str, str], int] = {}
    units: list[Unit] = []
    for (file, block_index), b in order:
        block: Block = b["block"]
        section = block.section or (sorted(b["sections"])[0] if b["sections"] else "")
        counter_key = (file, section)
        per_section_counter[counter_key] = per_section_counter.get(counter_key, 0) + 1
        uid = f"{_slug(Path(file).stem)}.{_slug(section)}.{per_section_counter[counter_key]:02d}"
        first_line = block.text.strip().splitlines()[0] if block.text.strip() else ""
        units.append(
            Unit(
                id=uid,
                file=file,
                section=section,
                locate=b["locates"][0],
                rationale=first_line[:120],
                asserts=list(b["labels"]),
                block_index=block_index,
            )
        )

    # 断言索引
    assertions: dict[str, dict] = {}
    for case in assertions_doc.get("cases", []):
        for a in case.get("assertions", []):
            label = a.get("label") or f"a{a.get('index')}"
            assertions[label] = {
                "label": label,
                "case": case.get("id"),
                "text": a.get("text", ""),
                "index": a.get("index"),
            }

    ledger = Ledger(
        skill=name or assertions_doc.get("skill") or skill_root.name,
        skill_root=skill_root,
        files=used_files,
        units=units,
        unresolved=unresolved,
        assertions=assertions,
        primary={
            label: next(
                (u.id for u in units if (u.file, u.block_index) == key),
                "",
            )
            for label, key in first_seen.items()
        },
        context_refs=context_refs,
    )
    return ledger, artifact


def dump_yaml(ledger: Ledger, artifact: Artifact, out: Path) -> Path:
    import yaml

    out = Path(out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(
        yaml.safe_dump(
            ledger.to_dict(artifact),
            allow_unicode=True,
            sort_keys=False,
            width=1000,
        ),
        encoding="utf-8",
    )
    return out


def load_yaml(path: Path) -> tuple[Ledger, dict]:
    """读回台账，返回 (Ledger, 原始 doc)。单元仍需重新定位到当前文件块。"""
    import yaml

    doc = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    units = [
        Unit(
            id=u["id"],
            file=u["file"],
            section=u.get("section", ""),
            locate=u["locate"],
            rationale=u.get("rationale", ""),
            asserts=list(u.get("asserts") or []),
        )
        for u in doc.get("units", [])
    ]
    ledger = Ledger(
        skill=doc.get("skill", ""),
        skill_root=Path(doc.get("skill_root", "")).expanduser(),
        files=list(doc.get("files") or []),
        units=units,
        unresolved=list(doc.get("unresolved") or []),
        assertions={},
        primary=dict(doc.get("primary") or {}),
        context_refs=[],  # 台账里只存计数，旁证引用不回读
    )
    return ledger, doc


def reattach(ledger: Ledger, artifact: Artifact) -> list[str]:
    """把台账里的单元重新定位到当前文件块（文件被改过之后必须做这一步）。

    返回定位失败的 unit id 列表——这些单元本轮不参与优化，也不许被 GEPA 改。
    """
    stale: list[str] = []
    for u in ledger.units:
        block = artifact.locate(u.file, u.locate, u.section)
        if block is None:
            block = artifact.find_block(u.file, u.locate)
        u.block_index = block.index if block else None
        if u.block_index is None:
            stale.append(u.id)
    return stale
