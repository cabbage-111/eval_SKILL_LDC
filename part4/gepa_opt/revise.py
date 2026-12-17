"""按 skill 的标题小节改写：读主流程判分，改一个小节，写一份副本。

与 units.py 的区别（这是本模块存在的理由）：
  units.py 切到「段落 / 列表项」，是给自动搜索用的——它需要一个能被单独替换、
  又能被单独打分的最小单位。本模块不做搜索，只做「出一版改稿」，
  所以单元应该跟人对齐：一个标题模块。

模块的边界不自己发明，来自 eval-pack 的 case.yaml：
  static_cases[].skill_sections  →  "SKILL.md › 目标设计判断"
                                 →  "references/handoff-and-review.md › 2. 目标与证据表"
  assertions[].refs[].section    →  "目标设计判断" / "2. 目标与证据表"
两边是同一套名字，逐个文件对齐。

**层级不写死。** case 是按「最小标题」分的：同一个 skill 里，SKILL.md 的小节可能落在
`##`，references 下某份文档的小节却落在 `###`（合并到 `##` 会一口气吃掉文件 2/3，
归因就废了）。所以匹配只认「标题文本」，命中哪一级就用哪一级，模块范围到下一个
同级或更高级标题为止。同名命中多个时取最深的那个——最小标题才是 case 的切法。

三条硬约束：
  1. 只改一个模块（失败最多的那个）。改多处就无法把下一轮分数变化归因到某一处。
  2. 标题行原样保留。骨架不动，下一轮才能按同样方式切出同样的模块。
  3. 只写副本，不碰原 skill 目录。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import urllib.request
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
FENCE = re.compile(r"^\s*```")


# ── 模块 ──────────────────────────────────────────────────────────────────


@dataclass
class Section:
    """case.yaml 声明的一个可改小节：属于哪个文件、标题叫什么。"""

    file: str  # skill 内相对路径，如 "SKILL.md" / "references/goal-judgments.md"
    name: str  # 标题文本，如 "目标设计判断" / "2. 目标与证据表"

    def as_str(self) -> str:
        return f"{self.file} › {self.name}"


@dataclass
class Module:
    """一个标题模块：标题行 + 其下正文。"""

    name: str  # case 里的名字，如 "目标设计判断"
    file: str  # 所属文件（skill 内相对路径）
    start: int  # 标题行首的字符偏移
    end: int  # 下一个同级/更高级标题的行首；文件末尾则等于总长
    level: int  # 标题层级；"首段" 为 0
    heading: str  # 标题整行（含换行）；"首段" 为空串
    body: str  # 标题之后的正文
    found: bool = True
    failed: list[dict] = field(default_factory=list)  # 落到本模块的失败断言
    covered: int = 0  # 本模块覆盖的断言总数（含通过）

    @property
    def chars(self) -> int:
        return len(self.body)

    def as_dict(self) -> dict:
        return {
            "name": self.name,
            "file": self.file,
            "level": self.level,
            "chars": self.chars,
            "failed": len(self.failed),
            "covered": self.covered,
        }



def _scan_headings(text: str) -> tuple[list[dict], int]:
    """扫出所有标题行，跳过 frontmatter 与围栏代码块里的 #。"""
    lines = text.splitlines(keepends=True)
    heads: list[dict] = []
    pos = 0
    in_fence = False
    in_front = False
    seen_body = False

    for i, line in enumerate(lines):
        stripped = line.strip()
        if i == 0 and stripped == "---":
            in_front = True
            pos += len(line)
            continue
        if in_front:
            if stripped == "---":
                in_front = False
                seen_body = True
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
                        "line": line,
                    }
                )
        pos += len(line)
    return heads, len(text)


def _frontmatter_end(text: str) -> int:
    lines = text.splitlines(keepends=True)
    if not lines or lines[0].strip() != "---":
        return 0
    pos = len(lines[0])
    for line in lines[1:]:
        pos += len(line)
        if line.strip() == "---":
            return pos
    return 0


def split_modules(text: str, names: list[str]) -> list[Module]:
    """按 case 给的模块名切 SKILL.md。保留这个入口给调用方和测试用。"""
    return split_file_modules(text, "SKILL.md", names)


def _norm_title(s: str) -> str:
    """去掉 `1. ` `1、` `1)` 这类编号，只比较标题正文。"""
    return re.sub(r"^[0-9]+[.、)）]\s*", "", s.strip()).strip()


def _match_heading(name: str, heads: list[dict]) -> int | None:
    """在标题列表里找 case 给的那个名字，返回下标。

    评分顺序：完全一致 > 名字被标题包含（越短的标题越具体）> 标题被名字包含。
    同分时取层级更深的——case 是按最小标题分的，命中 `###` 就不该退到 `##`。
    """
    want, want_n = name.strip(), _norm_title(name)
    best: tuple[tuple, int] | None = None

    for i, h in enumerate(heads):
        title = h["title"]
        t = _norm_title(title)
        if title == want or (want_n and t == want_n):
            score = (3, -len(title))
        elif want_n and want_n in t:
            score = (2, -len(title))
        elif t and t in want_n:
            score = (1, -len(title))
        else:
            continue
        key = (score[0], score[1], h["level"])  # 同分取更深
        if best is None or key > best[0]:
            best = (key, i)

    return None if best is None else best[1]


def split_file_modules(text: str, file: str, names: list[str]) -> list[Module]:
    """在单个文件里按标题名切模块。层级由命中的标题决定，不预设。"""
    heads, total = _scan_headings(text)
    out: list[Module] = []

    for name in names:
        if name in ("首段", "前言", "preamble"):
            # "首段" 指一级标题下的引言部分；没有 H1 时退回 frontmatter 之后。
            if heads and heads[0]["level"] == 1:
                start = heads[0]["line_end"]
                end = heads[1]["start"] if len(heads) > 1 else total
                out.append(
                    Module(
                        name=name,
                        file=file,
                        start=start,
                        end=end,
                        level=1,
                        # start 已经在 H1 行之后了，这里再留标题行的话，
                        # splice 会把它重复拼一遍（`# 标题` 出现两次）。
                        # 标题保持空白，H1 由 text[:start] 原样带过。
                        heading="",
                        body=text[start:end],
                        found=True,
                    )
                )
            else:
                start = _frontmatter_end(text)
                end = heads[0]["start"] if heads else total
                out.append(
                    Module(
                        name=name,
                        file=file,
                        start=start,
                        end=end,
                        level=0,
                        heading="",
                        body=text[start:end],
                        found=True,
                    )
                )
            continue

        idx = _match_heading(name, heads)
        if idx is None:
            out.append(
                Module(
                    name=name,
                    file=file,
                    start=0,
                    end=0,
                    level=0,
                    heading="",
                    body="",
                    found=False,
                )
            )
            continue

        h = heads[idx]
        end = total
        for later in heads[idx + 1 :]:
            if later["level"] <= h["level"]:
                end = later["start"]
                break

        out.append(
            Module(
                name=name,
                file=file,
                start=h["start"],
                end=end,
                level=h["level"],
                heading=h["line"],
                body=text[h["line_end"] : end],
                found=True,
            )
        )
    return out


def splice(text: str, m: Module, new_body: str) -> str:
    """只替换目标区间，其余字节天然不变。

    首尾空行跟原文对齐：模型只看到 strip 过的正文，返回的也不带首尾空行，
    直接拼回去会把标题后的空行吃掉、让下一个标题紧贴正文。
    """
    body = new_body
    lead = m.body[: len(m.body) - len(m.body.lstrip("\n"))]
    if lead:
        body = lead + body.lstrip("\n")
    trail = m.body[len(m.body.rstrip("\n")) :]
    body = body.rstrip("\n") + (trail or "\n")

    head = m.heading if m.level > 0 else ""
    return text[: m.start] + head + body + text[m.end :]


def self_check(src: str, m: Module, new_body: str, budget_chars: int) -> list[str]:
    """落盘前的自检。任何一条不过，就不该写出去。

    最严的一条是「标题行必须逐一相同」：标题是骨架，正文是肉。
    reflection 很爱顺手调结构，一旦放松，下一轮就切不出同样的模块了。
    """
    problems: list[str] = []

    if not new_body.strip():
        return ["改写结果为空"]

    old_h = _headings_of(m.body)
    new_h = _headings_of(new_body)
    if old_h != new_h:
        missing = list((Counter(old_h) - Counter(new_h)).elements())
        extra = list((Counter(new_h) - Counter(old_h)).elements())
        detail = []
        if missing:
            detail.append("删除或改写：" + "；".join(h.strip()[:24] for h in missing[:3]))
        if extra:
            detail.append("新增：" + "；".join(h.strip()[:24] for h in extra[:3]))
        problems.append("标题行有变动 —— " + (" / ".join(detail) or "顺序变了"))

    if new_body.count("```") % 2:
        problems.append("代码围栏没有闭合")

    delta = len(new_body) - m.chars
    if delta > budget_chars:
        problems.append(f"字符增加 {delta}，超出预算 +{budget_chars}")
    if delta < -budget_chars * 2:
        problems.append(f"字符减少 {-delta}，超出预算 -{budget_chars * 2}")

    old_heads = _boundaries(src, m.level)
    new_heads = _boundaries(splice(src, m, new_body), m.level)
    if old_heads != new_heads:
        problems.append(f"模块边界标题数变了：{old_heads} → {new_heads}")

    return problems


def _headings_of(text: str) -> list[str]:
    """按出现顺序取出所有标题行（跳过围栏代码块里的 #）。

    实现放在 units.headings_of：optimize 的候选预检要用同一份判据，
    两边各写一遍迟早会漂。
    """
    from .units import headings_of

    return headings_of(text)


def _boundaries(text: str, level: int) -> int:
    """只数会切开模块的标题。模块内部的子标题不算边界，允许增删。"""
    if level <= 0:
        return 0
    return sum(1 for h in _scan_headings(text)[0] if h["level"] <= level)


# ── 归因：失败断言 → 模块 ──────────────────────────────────────────────────


def _match_section(section: str, name: str) -> bool:
    a, b = section.strip(), name.strip()
    if not a or not b:
        return False
    if a == b:
        return True
    na, nb = _norm_title(a), _norm_title(b)
    return bool(na) and bool(nb) and (na == nb or na in nb or nb in na)


def _same_file(ref_file: str, module_file: str) -> bool:
    """refs.file 与模块所属文件是否同一个。容忍 `./` 和反斜杠。"""
    a = (ref_file or "").replace("\\", "/").strip().lstrip("./")
    b = (module_file or "").replace("\\", "/").strip().lstrip("./")
    return bool(a) and bool(b) and a == b


def _hit(a: dict, modules: list[Module]) -> Module | None:
    """一条断言落在哪个模块：先对文件，再对标题。"""
    for r in a.get("refs") or []:
        sec = r.get("section") or ""
        ref_file = r.get("file") or ""
        for m in modules:
            if not m.found or not _same_file(ref_file, m.file):
                continue
            if _match_section(sec, m.name):
                return m
    return None


def attribute(
    doc: dict, modules: list[Module]
) -> tuple[list[Module], list[dict]]:
    """把已归因的断言按 (file, refs.section) 挂到模块上。

    返回 (modules, unowned)：unowned 是 refs 指不到任何已声明模块的失败断言
    （文件没在 case 里声明、或小节名对不上），必须单独报出来，而不是静默丢掉。
    """
    unowned: list[dict] = []
    by_label: dict[str, dict] = {}

    for case in doc.get("cases") or []:
        for a in case.get("assertions") or []:
            if a.get("label"):
                by_label.setdefault(a["label"], a)

    for a in by_label.values():
        m = _hit(a, modules)
        if m is not None:
            m.covered += 1
            if a.get("_passed") is False:
                m.failed.append(a)
        elif a.get("_passed") is False:
            unowned.append(a)

    return modules, unowned


def pick_module(modules: list[Module], only: str | None = None) -> Module | None:
    """一轮只改一个模块：失败断言最多的那个。

    `only` 可以写模块名，也可以写 `文件 › 模块` 或文件名来收窄范围。
    """
    usable = [m for m in modules if m.found and m.chars > 0]
    if only:
        for m in usable:
            if only in (m.name, m.file) or only in m.as_dict()["file"] + "›" + m.name:
                return m
        for m in usable:
            if only in m.name or m.name in only or only in m.file:
                return m
        return None
    if not usable:
        return None
    ranked = sorted(usable, key=lambda m: (-len(m.failed), m.name))
    return ranked[0] if ranked[0].failed else None



# ── 改写调用 ──────────────────────────────────────────────────────────────


def build_prompt(m: Module, skill_desc: str, budget_chars: int) -> str:
    fails = "\n".join(
        f"{i}. {a.get('text', '')}\n"
        f"   判分说明：{a.get('_evidence') or '（无）'}\n"
        f"   指向原文：{_quotes(a)}"
        for i, a in enumerate(m.failed, 1)
    )
    heading_line = m.heading.strip() or "（本文件无标题行，只有开头的导语）"
    return f"""你在改一份 skill 里的一个小节。只输出改写后的正文，不要输出标题行，不要解释。

# skill 用途
{skill_desc or '（未提供）'}

# 所在位置
文件：{m.file}
小节：{m.name}（{m.level} 级标题）
该标题行如下，**不要出现在你的输出里**：{heading_line}

# 这一节的现有正文
{'-' * 40}
{m.body.strip()}
{'-' * 40}

# 这一节管辖的、上一轮判分没通过的断言
{fails or '（没有失败断言）'}

# 改写要求
- 只改这一节的正文。不要输出、新增、删除或改写任何标题行。
- 优先让上面这些断言能被明确判定为「已执行」：补足判据、边界条件、检查项。
- 不要引入这一节没有的新主题，也不要顺手润色别的段落。
- 当前正文 {m.chars} 字，改写幅度控制在 +{budget_chars} 字以内，尽量不显著变短。
- 直接输出正文，不要用 ``` 包裹。"""



def _quotes(a: dict) -> str:
    qs = [r.get("quote") or "" for r in (a.get("refs") or []) if r.get("quote")]
    return "；".join(q for q in qs if q) or "（无引文）"


def _endpoint(base_url: str) -> str:
    b = base_url.rstrip("/")
    return b if b.endswith("/chat/completions") else b + "/chat/completions"


def call_reflection(
    prompt: str,
    model: str,
    base_url: str,
    api_key: str,
    timeout: int = 180,
) -> str:
    """一次 OpenAI 兼容调用。不依赖 litellm，也不依赖 gepa。"""
    payload = json.dumps(
        {
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "temperature": 0.3,
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        _endpoint(base_url),
        data=payload,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return data["choices"][0]["message"]["content"]


def strip_fence(text: str) -> str:
    t = text.strip()
    if not t.startswith("```"):
        return t
    lines = t.splitlines()
    body = lines[1:]
    if body and body[-1].strip().startswith("```"):
        body = body[:-1]
    return "\n".join(body).strip()


# ── 落盘 ──────────────────────────────────────────────────────────────────


def write_variant(
    skill_root: Path, out_root: Path, rel: str, new_text: str, force: bool = False
) -> None:
    if out_root.resolve() == skill_root.resolve():
        raise RuntimeError("输出目录不能和 skill 原目录相同")
    if out_root.exists():
        if not force:
            raise RuntimeError(f"{out_root} 已存在，加 --force 覆盖")
        shutil.rmtree(out_root)
    shutil.copytree(skill_root, out_root)
    (out_root / rel).write_text(new_text, encoding="utf-8")


def write_note(
    note_dir: Path, m: Module, delta: int, model: str, iteration: str, out_root: Path
) -> Path:
    note_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y%m%dT%H%M%S")
    path = note_dir / f"{ts}-{m.name.replace('/', '-')}.md"
    lines = [
        "# 自动改写记录",
        "",
        f"- 文件      {m.file}",
        f"- 小节      {m.name}（{m.level} 级标题，{m.chars} 字）",
        f"- 依据      {iteration} 的判分，{len(m.failed)} 条断言未通过",
        f"- 字符差    {delta:+d}",
        f"- 模型      {model}",
        f"- 输出      {out_root}",
        "- 状态      未验证，需下一轮主流程判分确认",
        "",
        "## 未通过的断言",
        "",
    ]
    for i, a in enumerate(m.failed, 1):
        lines.append(f"{i}. {a.get('text', '')}")
        lines.append(f"   - 判分说明：{a.get('_evidence') or '（无）'}")
        lines.append(f"   - 指向原文：{_quotes(a)}")
    note_dir.joinpath(path.name).write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


# ── 主流程 ────────────────────────────────────────────────────────────────


def load_sections_from_pack(pack: Path) -> list[Section]:
    """case.yaml 的 skill_sections 全量清单，保留「文件 › 小节」。

    不做 `SKILL.md` 过滤：真 case 里往往是 SKILL.md + 若干 references 一起声明，
    而且 references 的小节通常比 SKILL.md 更细（`###`）。
    """
    case_path = Path(pack) / "case.yaml"
    if not case_path.is_file():
        raise FileNotFoundError(f"{pack} 下没有 case.yaml")
    text = case_path.read_text(encoding="utf-8")

    try:
        import yaml
    except ImportError:
        return _sections_by_regex(text)

    return _sections_from_doc(yaml.safe_load(text) or {})


def _sections_from_doc(doc: dict) -> list[Section]:
    cases = doc.get("static_cases") or doc.get("cases") or []
    out: list[Section] = []
    for case in cases:
        for s in case.get("skill_sections") or []:
            if not isinstance(s, str):
                continue
            sec = _parse_section(s)
            if sec and sec not in out:
                out.append(sec)
    return out


def _sections_by_regex(text: str) -> list[Section]:
    """没装 pyyaml 时按固定结构提取 `skill_sections:` 块。

    只在那个键的缩进块里找 `- "文件 › 小节"`，不会把 assertions 里的字符串当成小节。
    """
    out: list[Section] = []
    block_indent: int | None = None

    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        indent = len(line) - len(line.lstrip())

        if block_indent is not None:
            if indent <= block_indent and not line.lstrip().startswith("-"):
                block_indent = None
            else:
                m = re.match(r"^\s*-\s*(.+?)\s*$", line)
                if m:
                    sec = _parse_section(m.group(1).strip().strip("\"'"))
                    if sec and sec not in out:
                        out.append(sec)
                continue

        if re.match(r"^\s*skill_sections:\s*$", line):
            block_indent = indent

    return out


def _parse_section(raw: str) -> Section | None:
    """`SKILL.md › 目标设计判断` → Section(file, 目标设计判断)。没有 `›` 的忽略。"""
    if "›" not in raw:
        return None
    file_part, _, sec = raw.partition("›")
    file = file_part.strip().replace("\\", "/").lstrip("./")
    sec = sec.strip()
    if not file or not sec:
        return None
    return Section(file=file, name=sec)


def load_modules_from_pack(pack: Path) -> list[str]:
    """兼容旧接口：只返回 SKILL.md 的小节名。新代码用 load_sections_from_pack。"""
    return [s.name for s in load_sections_from_pack(pack) if s.file == "SKILL.md"]



def run(
    *,
    skill_root: Path,
    pack: Path,
    iteration_dir: Path,
    gradings: dict[str, list[dict]],
    out_root: Path,
    model: str,
    base_url: str,
    api_key: str,
    budget_chars: int = 300,
    only_unit: str | None = None,
    scope: str = "all",
    dry_run: bool = False,
    force: bool = False,
    note_dir: Path | None = None,
    name: str = "",
) -> dict:
    from .repo import assertions_from_gradings

    skill_root = Path(skill_root)
    src_path = skill_root / "SKILL.md"
    if not src_path.is_file():
        raise FileNotFoundError(f"{skill_root} 下没有 SKILL.md")

    sections = load_sections_from_pack(pack)
    if scope == "skill":
        sections = [s for s in sections if s.file == "SKILL.md"]
    if not sections:
        sections = _fallback_sections(src_path.read_text(encoding="utf-8"))

    texts: dict[str, str] = {}
    modules: list[Module] = []
    missing_file: list[str] = []
    missing_heading: list[str] = []

    for sec in sections:
        path = skill_root / sec.file
        if not path.is_file():
            missing_file.append(sec.as_str())
            continue
        if sec.file not in texts:
            texts[sec.file] = path.read_text(encoding="utf-8")
        mods = split_file_modules(texts[sec.file], sec.file, [sec.name])
        modules.extend(mods)
        missing_heading.extend(f"{m.file} › {m.name}" for m in mods if not m.found)

    if missing_file:
        raise RuntimeError(
            "case.yaml 声明了 skill 里不存在的文件：\n"
            + "\n".join(f"  - {s}" for s in missing_file)
        )
    if missing_heading:
        raise RuntimeError(
            "这些小节名在对应文件里找不到标题，先确认 case 和 skill 版本是否匹配：\n"
            + "\n".join(f"  - {s}" for s in missing_heading)
        )

    doc = assertions_from_gradings(gradings, skill=name, pack=pack)
    _attach_outcomes(doc, gradings)
    modules, unowned = attribute(doc, modules)

    target = pick_module(modules, only_unit)
    if target is None:
        return {
            "status": "noop",
            "reason": "没有落到任何已声明小节的失败断言",
            "unowned": len(unowned),
            "modules": [m.as_dict() for m in modules],
        }

    src = texts[target.file]
    prompt = build_prompt(target, _skill_desc(texts.get("SKILL.md", "")), budget_chars)
    if dry_run:
        return {
            "status": "dry-run",
            "module": target.as_dict(),
            "prompt": prompt,
            "unowned": len(unowned),
            "modules": [m.as_dict() for m in modules],
        }

    raw = call_reflection(prompt, model=model, base_url=base_url, api_key=api_key)
    new_body = strip_fence(raw)
    problems = self_check(src, target, new_body, budget_chars)
    if problems:
        return {
            "status": "rejected",
            "module": target.as_dict(),
            "problems": problems,
            "raw": raw[:2000],
        }

    new_text = splice(src, target, new_body)
    delta = len(new_body) - target.chars
    write_variant(skill_root, out_root, target.file, new_text, force=force)

    note = None
    if note_dir:
        note = write_note(
            Path(note_dir), target, delta, model, str(iteration_dir), out_root
        )

    return {
        "status": "ok",
        "module": target.as_dict(),
        "delta": delta,
        "out": str(out_root),
        "note": str(note) if note else None,
        "unowned": len(unowned),
        "unowned_detail": [_brief(a) for a in unowned],
        "modules": [m.as_dict() for m in modules],
    }


def _brief(a: dict) -> dict:
    return {
        "label": a.get("label") or "",
        "text": (a.get("text") or "")[:80],
        "refs": [
            f"{r.get('file') or '?'} › {r.get('section') or '（无小节）'}"
            for r in (a.get("refs") or [])
        ],
    }


def _fallback_sections(src: str) -> list[Section]:
    """case 没写 skill_sections 时，用 SKILL.md 的最小标题（叶子标题）。"""
    heads, _ = _scan_headings(src)
    leaves: list[str] = []
    for i, h in enumerate(heads):
        nxt = heads[i + 1] if i + 1 < len(heads) else None
        if nxt is None or nxt["level"] <= h["level"]:
            leaves.append(_norm_title(h["title"]))
    if not leaves:
        return [Section(file="SKILL.md", name="首段")]
    return [Section(file="SKILL.md", name=n) for n in leaves if n]


def _fallback_modules(src: str) -> list[Module]:
    """兼容旧接口。"""
    return split_file_modules(
        src, "SKILL.md", [s.name for s in _fallback_sections(src)]
    )



def _skill_desc(src: str) -> str:
    """取 frontmatter 的 description。支持 `>` / `|` 块标量。"""
    m = re.search(r"^---\s*\n(.*?)\n---", src, re.S)
    if not m:
        return ""
    lines = m.group(1).splitlines()
    for i, line in enumerate(lines):
        if not line.lower().startswith("description:"):
            continue
        val = line.split(":", 1)[1].strip()
        if val in (">", "|", ">-", "|-", ">+", "|+"):
            buf: list[str] = []
            for nxt in lines[i + 1 :]:
                if nxt.strip() and not nxt.startswith((" ", "\t")):
                    break
                buf.append(nxt.strip())
            return " ".join(x for x in buf if x)
        return val.strip("\"'")
    return ""


def _attach_outcomes(doc: dict, gradings: dict[str, list[dict]]) -> None:
    """把 passed / evidence 从 grading 贴回断言文档。

    assertions_from_gradings 只保留 label/text/refs，丢了判分结果。
    """
    from .repo import _norm_text

    # 旧产物只有 text、没有 label（run-judge / eval-pack 那条路就是这样）。
    # 只按 label 匹配会让所有断言都变成"未知结果"，revise 直接 noop。
    # 所以再建一份按断言原文的索引兜底。
    by_label: dict[str, tuple[bool, str]] = {}
    by_text: dict[str, tuple[bool, str]] = {}
    for docs in gradings.values():
        for d in docs:
            for r in d.get("assertion_results") or []:
                val = (bool(r.get("passed")), r.get("evidence") or "")
                key = (r.get("label") or "").strip()
                if key:
                    by_label[key] = val
                tkey = _norm_text(r.get("text") or "")
                if tkey:
                    by_text.setdefault(tkey, val)

    for case in doc.get("cases") or []:
        for a in case.get("assertions") or []:
            label = (a.get("label") or "").strip()
            passed, ev = by_label.get(label, (None, "")) if label else (None, "")
            if passed is None:
                passed, ev = by_text.get(_norm_text(a.get("text") or ""), (None, ""))
            a["_passed"] = passed
            a["_evidence"] = ev
