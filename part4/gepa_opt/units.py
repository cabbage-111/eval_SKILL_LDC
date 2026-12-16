"""可编辑单元：把 SKILL.md 拆成块，改完再拼回去。

设计约束（来自 skill-self-iteration-design.md §4）：
  - GEPA 一次只允许改一个单元。所以单元必须是"可单独替换的连续文本块"。
  - 未改动部分必须字节级不变。拼回去只做区间替换，不做重排、不做格式化。

两种粒度，用 `granularity` 选：

  section（默认）—— 一个块 = 一个标题小节，块文本是**不含标题行的正文**，
                   区间是 [标题行末, 下一个同级或更高级标题的行首)。
                   这与 revise.split_file_modules 的 Module 完全同构：
                   同一个 `(file, section)` 在两边切出来的字节一模一样，
                   所以 optimize 的 best_text 可以直接当 revise 的 new_body 用，
                   revise 的改稿也能直接喂回 optimize —— 这是两个模块能接上的前提。

  para —— 段落 / 列表项。切得更细，但和 revise 的模块对不上，
          改出来的文本没法按小节拼回去。保留它只为兼容旧台账。

早期版本只做 para，理由是"小节里常塞着互不相干的几条判断"（§1.4）。
代价是 optimize 与 revise 的「一个单元」不是同一个东西（README 的断口 A）。
现在默认走 section：宁可少切几刀，也要让两条路操作同一批字节。
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
LIST_ITEM = re.compile(r"^(\s*)([-*+]|\d+\.)\s+")
FENCE = re.compile(r"^\s*```")
BLANK = re.compile(r"^\s*$")


@dataclass(frozen=True)
class Block:
    """一个可独立替换的文本块，带原文区间。"""

    index: int
    start: int
    end: int
    text: str
    section: str  # 所属的最近一、二级标题，形如 "选择工作方式"
    kind: str  # heading | list_item | para | fence | section | frontmatter
    level: int = 0  # 仅 section 块：这个块挂在第几级标题下；「首段」为 0
    title: str = ""  # 仅 section 块：标题原文（不含 #）

    @property
    def hash(self) -> str:
        return _sha(self.text)


@dataclass
class Unit:
    """一个编辑单元 = 一个块 + 它的归属与说明。"""

    id: str
    file: str
    section: str
    locate: str  # 定位用的唯一子串（来自断言 refs.quote）
    rationale: str  # 这个单元管什么，写给反思模型看
    asserts: list[str] = field(default_factory=list)  # 覆盖它的断言 label
    block_index: int | None = None

    @property
    def is_resolved(self) -> bool:
        return self.block_index is not None


def _sha(text: str) -> str:
    import hashlib

    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:12]


def split_blocks(text: str) -> list[Block]:
    """按 markdown 语义切块。空行分块，标题独占一块，列表项各自成块。

    YAML frontmatter 整体成一个 kind="frontmatter" 的块：它决定 skill 能否被加载，
    结构化切单元时要跳过它，但它仍占字符预算。
    """
    lines = text.splitlines(keepends=True)
    offsets: list[int] = []
    pos = 0
    for line in lines:
        offsets.append(pos)
        pos += len(line)

    blocks: list[Block] = []
    section = ""
    buf_start: int | None = None
    buf: list[str] = []
    kind = "para"
    start_i = 0

    # 文件开头的 --- ... --- 是 frontmatter，整块吃掉
    if lines and lines[0].strip() == "---":
        end_i = None
        for j in range(1, len(lines)):
            if lines[j].strip() == "---":
                end_i = j
                break
        if end_i is not None:
            fm_end = offsets[end_i] + len(lines[end_i])
            blocks.append(
                Block(
                    index=0,
                    start=0,
                    end=fm_end,
                    text="".join(lines[: end_i + 1]),
                    section="frontmatter",
                    kind="frontmatter",
                )
            )
            start_i = end_i + 1

    def flush(end_offset: int) -> None:
        nonlocal buf_start, buf, kind
        if buf_start is None:
            return
        body = "".join(buf)
        if body.strip():
            blocks.append(
                Block(
                    index=len(blocks),
                    start=buf_start,
                    end=end_offset,
                    text=body,
                    section=section,
                    kind=kind,
                )
            )
        buf_start = None
        buf = []

    i = start_i
    while i < len(lines):
        line = lines[i]
        line_start = offsets[i]

        # 代码块整体成一块，内部空行不切
        if FENCE.match(line):
            flush(line_start)
            fence_start = line_start
            fence_buf = [line]
            i += 1
            while i < len(lines):
                fence_buf.append(lines[i])
                if FENCE.match(lines[i]) and i > 0:
                    i += 1
                    break
                i += 1
            end = offsets[i] if i < len(lines) else len(text)
            blocks.append(
                Block(
                    index=len(blocks),
                    start=fence_start,
                    end=end,
                    text="".join(fence_buf),
                    section=section,
                    kind="fence",
                )
            )
            continue

        if BLANK.match(line):
            flush(line_start)
            i += 1
            continue

        hm = HEADING.match(line)
        if hm:
            flush(line_start)
            section = hm.group(2).strip()
            blocks.append(
                Block(
                    index=len(blocks),
                    start=line_start,
                    end=line_start + len(line),
                    text=line,
                    section=section,
                    kind="heading",
                )
            )
            i += 1
            continue

        lm = LIST_ITEM.match(line)
        if lm:
            flush(line_start)
            buf_start = line_start
            buf = [line]
            kind = "list_item"
            i += 1
            # 列表项的缩进续行归入同一块
            while i < len(lines) and not BLANK.match(lines[i]):
                if LIST_ITEM.match(lines[i]) or HEADING.match(lines[i]) or FENCE.match(lines[i]):
                    break
                if lines[i].startswith((" ", "\t")):
                    buf.append(lines[i])
                    i += 1
                    continue
                break
            continue

        if buf_start is None:
            buf_start = line_start
            buf = [line]
            kind = "para"
        else:
            buf.append(line)
        i += 1

    flush(len(text))
    return blocks


# ── 标题小节粒度 ──────────────────────────────────────────────────────────


def _scan_headings(text: str) -> tuple[list[dict], int, int]:
    """扫出所有标题行（跳过 frontmatter 与围栏代码块里的 #）。

    返回 (标题列表, 文件总长, frontmatter 结束偏移)。
    每条标题带 start（行首）与 line_end（行末），正文区间从这里起算。
    """
    lines = text.splitlines(keepends=True)
    heads: list[dict] = []
    pos = 0
    in_fence = False
    in_front = False
    fm_end = 0

    for i, line in enumerate(lines):
        stripped = line.strip()
        if i == 0 and stripped == "---":
            in_front = True
            pos += len(line)
            continue
        if in_front:
            if stripped == "---":
                in_front = False
                fm_end = pos + len(line)
            pos += len(line)
            continue
        if FENCE.match(line):
            in_fence = not in_fence
            pos += len(line)
            continue
        if not in_fence:
            m = HEADING.match(line.rstrip("\r\n"))
            if m:
                heads.append(
                    {
                        "level": len(m.group(1)),
                        "title": m.group(2).strip(),
                        "start": pos,
                        "line_end": pos + len(line),
                    }
                )
        pos += len(line)
    return heads, len(text), fm_end


def split_sections(text: str) -> list[Block]:
    """按「标题小节」切块：一个块 = 一个标题下的正文，**不含标题行本身**。

    区间定义与 revise.split_file_modules 逐字节一致：
      start = 标题行的下一个字符（首段则是 H1 行末 / frontmatter 结束）
      end   = 下一个同级或更高级标题的行首；文件末尾则为总长
      text  = text[start:end]

    因此 `block.text` 就是 revise 的 `Module.body`，两边可以直接互换。
    标题行不在任何块里，所以「改正文顺手改标题」这件事在这层根本不可能发生。

    H1 当文档标题处理（正文归入「首段」），不再单独成块——否则首段的区间会和它重叠。
    嵌套小节（## 里套 ###）各自成块，区间天然包含子节；一次只替换一块的约束由
    evaluator 保证，所以重叠不会造成拼接歧义。
    """
    heads, total, fm_end = _scan_headings(text)
    blocks: list[Block] = []

    if fm_end:
        blocks.append(
            Block(
                index=0,
                start=0,
                end=fm_end,
                text=text[:fm_end],
                section="frontmatter",
                kind="frontmatter",
            )
        )

    # 首段：H1 之下、第一个真小节之前；没有 H1 时退回 frontmatter 之后
    if heads and heads[0]["level"] == 1:
        p_start = heads[0]["line_end"]
        p_end = heads[1]["start"] if len(heads) > 1 else total
    else:
        p_start = fm_end
        p_end = heads[0]["start"] if heads else total
    preamble = text[p_start:p_end]
    if preamble.strip():
        blocks.append(
            Block(
                index=len(blocks),
                start=p_start,
                end=p_end,
                text=preamble,
                section="首段",
                kind="section",
                level=0,
                title="首段",
            )
        )

    for i, h in enumerate(heads):
        if h["level"] < 2:
            continue  # H1 的正文已归入「首段」
        end = total
        for later in heads[i + 1 :]:
            if later["level"] <= h["level"]:
                end = later["start"]
                break
        body = text[h["line_end"] : end]
        if not body.strip():
            continue  # 只有标题没有正文，没有可改的东西
        blocks.append(
            Block(
                index=len(blocks),
                start=h["line_end"],
                end=end,
                text=body,
                section=h["title"],
                kind="section",
                level=h["level"],
                title=h["title"],
            )
        )

    return blocks


def _norm_section(name: str) -> str:
    """去掉 `1. ` `2、` `3)` 这类编号，只比标题正文。"""
    return re.sub(r"^[0-9]+[.、)）]\s*", "", (name or "").strip()).strip()


def headings_of(text: str) -> list[str]:
    """按出现顺序取出所有标题行（跳过围栏代码块里的 #）。

    标题是骨架：小节粒度的块区间由标题位置定义，一旦候选把某个标题增删改，
    下一轮就切不出同样的单元，归因和回滚同时失效。revise 的 self_check 和
    evaluator 的候选预检都用它来守这一条。
    """
    out: list[str] = []
    in_fence = False
    for line in text.splitlines():
        if FENCE.match(line):
            in_fence = not in_fence
            continue
        if not in_fence and HEADING.match(line):
            out.append(line.rstrip())
    return out


def _section_matches(block_section: str, wanted: str) -> bool:
    """小节名匹配：完全一致，或一方包含另一方（越具体的那个优先由调用方挑）。"""
    a, b = _norm_section(block_section), _norm_section(wanted)
    if not a or not b:
        return False
    return a == b or b in a or a in b


# 这些小节里的块改了对行为没影响，列出来只会淹没真正的判断点。
SKIP_SECTIONS = {
    "目录",
    "目 录",
    "table of contents",
    "contents",
    "changelog",
    "更新日志",
    "版本记录",
}


def structural_units(
    artifact: "Artifact",
    rel: str,
    *,
    min_chars: int = 8,
) -> list[Unit]:
    """不依赖任何断言，直接按结构把文件切成可编辑单元。

    这是「手动拉入一个 skill 文件夹就能跑」的入口：不需要 case.yaml，
    不需要预先导出的断言快照，只看文件本身。

    规则：
      - frontmatter 与孤立的标题行不成单元（改它们收益低、风险高）
      - 目录 / 更新日志类小节整体跳过（改了不影响行为）
      - 去空白后短于 min_chars 的块跳过（"---"、单字列表项之类）
      - 代码围栏成单元（改规则里的示例代码是合法编辑）

    section 粒度下每节一个单元，id 变成 `SKILL.目标设计判断.01` 这种形状；
    para 粒度下同一节会被切成 01/02/03…。两种 id 在旧台账里都会出现，
    reattach 靠 locate 原文重定位，不依赖 id 形态。
    """
    units: list[Unit] = []
    counter: dict[str, int] = {}
    stem = _slug_of(Path(rel).stem)
    for block in artifact.blocks(rel):
        if block.kind in {"heading", "frontmatter"}:
            continue
        body = block.text.strip()
        if len(body) < min_chars:
            continue
        section = block.section or "head"
        if section.strip().lower() in SKIP_SECTIONS:
            continue
        counter[section] = counter.get(section, 0) + 1
        first_line = next((ln.strip() for ln in body.splitlines() if ln.strip()), "")
        units.append(
            Unit(
                id=f"{stem}.{_slug_of(section)}.{counter[section]:02d}",
                file=rel,
                section=section,
                locate=body,
                rationale=first_line[:120],
                asserts=[],
                block_index=block.index,
            )
        )
    return units


def _slug_of(text: str) -> str:
    """把中文小节名压成可读 id 片段：去标点，保留汉字与字母数字。"""
    cleaned = re.sub(r"[^\w\u4e00-\u9fff]+", "", text or "")
    return cleaned[:20] or "sec"


def discover_files(skill_root: Path, include_references: bool = False) -> list[str]:
    """扫描一个 skill 目录，返回可以当编辑载体的相对路径。

    只认 .md：SKILL.md 打头，其余根目录 md 在 include_references 时一并纳入，
    references/*.md 同理。别的扩展名不碰——它们的语义不是「写给模型看的指令」。
    """
    root = Path(skill_root).expanduser().resolve()
    if not root.is_dir():
        raise NotADirectoryError(f"不是目录：{root}")

    out: list[str] = []
    if (root / "SKILL.md").is_file():
        out.append("SKILL.md")
    if include_references:
        for p in sorted(root.glob("*.md")):
            if p.name != "SKILL.md" and p.name.lower() not in {"readme.md", "changelog.md"}:
                out.append(p.name)
        for p in sorted(root.glob("references/*.md")):
            out.append(str(p.relative_to(root)))
    if not out:
        raise FileNotFoundError(
            f"{root} 下没有找到 SKILL.md。"
            "如果这个 skill 的主文件叫别的名字，用 --files 显式指定。"
        )
    return out


def discover_skills(root: Path, max_depth: int = 4) -> list[Path]:
    """在一个「装着很多 skill 的文件夹」里找出所有 skill 目录。

    判定：含 SKILL.md 的目录算一个 skill，且不再往里找——
    避免把 `skill-x/examples/SKILL.md` 当成两个不同的 skill。

    前端一次丢进来几十个包时，这是入口。找不到就返回空，由调用方决定报不报错。
    """
    root = Path(root).expanduser().resolve()
    if not root.is_dir():
        return []

    found: list[Path] = []
    seen: set[Path] = set()

    def walk(d: Path, depth: int) -> None:
        if depth > max_depth:
            return
        real = d.resolve()
        if real in seen:
            return
        seen.add(real)
        if (d / "SKILL.md").is_file():
            found.append(d)
            return  # 命中即停，不往下钻
        try:
            children = sorted(p for p in d.iterdir() if p.is_dir() and not p.name.startswith("."))
        except PermissionError:
            return
        for child in children:
            if child.name in {"node_modules", "__pycache__", ".git", "venv", ".venv"}:
                continue
            walk(child, depth + 1)

    walk(root, 0)
    return found


def skill_name_of(skill_root: Path) -> str:
    return Path(skill_root).expanduser().resolve().name


class Artifact:
    """一份可以用 blocks 拆合的 skill 文件集合。

    granularity="section"（默认）时，block 就是标题小节，与 revise 的 Module 同构；
    granularity="para" 时退回段落 / 列表项，只为兼容旧台账。
    两种粒度下 `splice` 的接口不变（按 block index 替换区间），
    所以下游 evaluator / selftest 不需要知道自己跑在哪一种上。
    """

    def __init__(
        self,
        skill_root: Path,
        files: list[str] | None = None,
        granularity: str = "section",
    ) -> None:
        self.root = Path(skill_root)
        self.files = files or ["SKILL.md"]
        self.granularity = granularity if granularity in {"section", "para"} else "section"
        self._blocks: dict[str, list[Block]] = {}
        self._texts: dict[str, str] = {}
        for rel in self.files:
            p = self.root / rel
            text = p.read_text(encoding="utf-8")
            self._texts[rel] = text
            self._blocks[rel] = self._split(text)

    def _split(self, text: str) -> list[Block]:
        return split_sections(text) if self.granularity == "section" else split_blocks(text)

    # ── 读 ────────────────────────────────────────────────────────────────

    def blocks(self, rel: str) -> list[Block]:
        return self._blocks[rel]

    def text(self, rel: str) -> str:
        return self._texts[rel]

    def find_block(self, rel: str, needle: str) -> Block | None:
        """返回包含 needle 的块。命中多个块时视为定位失败（返回 None）。"""
        hits = [b for b in self._blocks[rel] if needle in b.text]
        if len(hits) != 1:
            return None
        return hits[0]

    def locate(self, rel: str, needle: str, section: str | None = None) -> Block | None:
        """先按 section 收窄，再按 needle 定位；收窄后仍不唯一就报 None。

        小节名允许编号差异（`2. 目标与证据表` 与 `目标与证据表` 视为同一节）：
        refs 里的名字和标题原文经常差一个序号，而 section 粒度下块区间是重叠的，
        收窄失败会让引用同时命中父子两节、直接变成"未定位"。
        """
        pool = self._blocks[rel]
        if section:
            narrowed = self._narrow(pool, section)
            if narrowed:
                pool = narrowed
        hits = [b for b in pool if needle in b.text]
        return hits[0] if len(hits) == 1 else None

    @staticmethod
    def _narrow(pool: list[Block], section: str) -> list[Block]:
        """按小节名收窄。先试编号归一后的完全一致，再退到包含关系。"""
        want = _norm_section(section)
        if not want:
            return []
        exact = [b for b in pool if _norm_section(b.section) == want]
        if exact:
            return exact
        return [b for b in pool if _section_matches(b.section, section)]

    def total_chars(self) -> int:
        return sum(len(t) for t in self._texts.values())

    # ── 写 ────────────────────────────────────────────────────────────────

    def splice(self, replacements: dict[str, dict[int, str]]) -> dict[str, str]:
        """按 block index 替换文本，返回每个文件的新内容。

        只替换指定区间，其余字节原样保留——这是"未改动部分不变"的唯一保证方式。
        """
        out: dict[str, str] = {}
        for rel, text in self._texts.items():
            repl = replacements.get(rel) or {}
            if not repl:
                out[rel] = text
                continue
            blocks = self._blocks[rel]
            pieces: list[str] = []
            cursor = 0
            for idx in sorted(repl):
                block = blocks[idx]
                pieces.append(text[cursor : block.start])
                body = repl[idx]
                if block.kind == "section":
                    # 与 revise.splice 用同一套首尾空行归一：
                    # 模型只看到 strip 过的正文，返回的也不带首尾空行；
                    # 直接拼回去会把标题后的空行吃掉、让下一节紧贴正文。
                    lead = block.text[: len(block.text) - len(block.text.lstrip("\n"))]
                    if lead:
                        body = lead + body.lstrip("\n")
                    trail = block.text[len(block.text.rstrip("\n")) :]
                    body = body.rstrip("\n") + (trail or "\n")
                else:
                    # 块尾的空行不属于块本身，但替换文本若吞掉它，拼回后会少一个段落间隔。
                    # 这里按原块的换行数补齐，保证 markdown 结构不因编辑而变形。
                    trailing = len(block.text) - len(block.text.rstrip("\n"))
                    if trailing and not body.endswith("\n" * trailing):
                        body = body.rstrip("\n") + "\n" * trailing
                pieces.append(body)
                cursor = block.end
            pieces.append(text[cursor:])
            out[rel] = "".join(pieces)
        return out

    def changed_units(self, new_texts: dict[str, str]) -> list[int | str]:
        """对比新旧文本，返回发生变化的 block 列表（用于"一次只改一个单元"校验）。"""
        changed: list[str] = []
        for rel, text in new_texts.items():
            if text == self._texts[rel]:
                continue
            new_blocks = self._split(text)
            old = {b.text.strip(): b.index for b in self._blocks[rel]}
            for b in new_blocks:
                if b.kind in {"heading", "frontmatter"}:
                    continue
                if b.text.strip() not in old:
                    changed.append(f"{rel}#{b.index}")
        return changed
