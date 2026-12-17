#!/usr/bin/env python3
"""
extract_text.py —— 把一份答卷文件转成纯文本。

  .md/.markdown/.txt/.csv/.json/.yaml   直接读（UTF-8 / GB18030 兜底）
  .docx/.doc/.rtf/.html/.htm/.odt       textutil（macOS 自带，支持中英文）
  .pdf                                  有 pdftotext 就用；没有就 PDFKit（osascript）
  .xlsx/.xlsm                           优先 openpyxl；没装就走标准库（zip+xml）兜底
                                        逐表逐行，单元格用制表符分隔

用法：
  python3 eval/extract_text.py <文件>

成功：正文写到 stdout，退出码 0
失败：原因写到 stderr，退出码 2（调用方据此把文件列进「解析失败」）
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

TEXT_EXT = {".md", ".markdown", ".txt", ".csv", ".json", ".yaml", ".yml"}
TEXTUTIL_EXT = {".docx", ".doc", ".rtf", ".html", ".htm", ".odt", ".webarchive", ".rtfd"}

# PDFKit 走 JXA：不依赖任何第三方包，中文也能取对。argv[0] 是传入的文件路径。
JXA_PDF = (
    "function run(argv){"
    'ObjC.import("Quartz");'
    "var u=$.NSURL.fileURLWithPath(argv[0]);"
    "var d=$.PDFDocument.alloc.initWithURL(u);"
    'if (d.isNil()) return "";'
    "return d.string.js;"
    "}"
)


def run(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True)


def from_text(path: Path) -> str:
    raw = path.read_bytes()
    for enc in ("utf-8", "utf-8-sig", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "replace")


def from_textutil(path: Path) -> str:
    r = run(["textutil", "-convert", "txt", "-stdout", str(path)])
    if r.returncode != 0:
        raise RuntimeError((r.stderr or "").strip() or "textutil 转换失败")
    return r.stdout


def from_pdf(path: Path) -> str:
    exe = shutil.which("pdftotext")
    if exe:
        r = run([exe, "-enc", "UTF-8", str(path), "-"])
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout
    r = run(["osascript", "-l", "JavaScript", "-e", JXA_PDF, str(path)])
    if r.returncode != 0:
        raise RuntimeError((r.stderr or "").strip() or "PDF 解析失败")
    return r.stdout


def _col_index(ref: str) -> int:
    """A1 -> 0，AB12 -> 27。按列号定位，空列留位才能保住制表符对齐。"""
    n = 0
    for ch in ref:
        if ch.isalpha():
            n = n * 26 + (ord(ch.upper()) - 64)
        else:
            break
    return max(n - 1, 0)


def _numfmt_is_date(code: str) -> bool:
    """看自定义数字格式像不像日期/时间：去掉引号、方括号、转义后再找 ymdhs。"""
    buf = []
    i, n = 0, len(code)
    while i < n:
        c = code[i]
        if c == '"':
            j = code.find('"', i + 1)
            i = n if j < 0 else j + 1
            continue
        if c == "[":
            j = code.find("]", i + 1)
            i = n if j < 0 else j + 1
            continue
        if c == "\\":
            i += 2
            continue
        buf.append(c.lower())
        i += 1
    plain = "".join(buf)
    return any(k in plain for k in ("y", "d", "h", "s")) or ("m" in plain and "0" not in plain)


def _serial_to_text(serial: float) -> str:
    from datetime import datetime, timedelta

    try:
        s = float(serial)
    except (TypeError, ValueError):
        return str(serial)
    if 0 <= s < 1:  # 小于 1 是纯时间，时长列常见，别硬套成 1899 年某天
        total = int(round(s * 86400)) % 86400
        return f"{total // 3600:02d}:{total % 3600 // 60:02d}"
    try:
        dt = datetime(1899, 12, 30) + timedelta(days=s)
    except (ValueError, OverflowError):
        return str(serial)
    return dt.strftime("%Y-%m-%d") if dt.hour == dt.minute == dt.second == 0 else dt.strftime("%Y-%m-%d %H:%M")


def from_xlsx_stdlib(path: Path) -> str:
    """不依赖 openpyxl 的 xlsx 读取：xlsx 就是个 zip，里面是几张 XML。

    只做「把每个表的每行还原成制表符分隔的文本」这件事，够评测用；
    数字格式只在明显是日期时才转成人看得懂的日期串。
    """
    import zipfile
    from xml.etree import ElementTree as ET

    def local(tag: str) -> str:
        return tag.rsplit("}", 1)[-1]

    def kids(el, name: str):
        return [c for c in el if local(c.tag) == name]

    def all_text(el) -> str:
        return "".join(n.text or "" for n in el.iter() if local(n.tag) == "t")

    try:
        zf = zipfile.ZipFile(path)
    except zipfile.BadZipFile:
        raise RuntimeError("这个 .xlsx 打不开（可能其实是 .xls 或被加密了）")

    with zf:
        names = set(zf.namelist())

        # 1) 表名 + 表的 XML 路径
        try:
            wb_root = ET.fromstring(zf.read("xl/workbook.xml"))
        except KeyError:
            raise RuntimeError("这个文件里没有 xl/workbook.xml，不像是标准的 .xlsx")

        rels: dict[str, str] = {}
        if "xl/_rels/workbook.xml.rels" in names:
            for rel in ET.fromstring(zf.read("xl/_rels/workbook.xml.rels")):
                rid, target = rel.get("Id"), rel.get("Target") or ""
                if not rid or not target:
                    continue
                if target.startswith("/"):
                    target = target[1:]
                elif not target.startswith("xl/"):
                    target = "xl/" + target
                rels[rid] = target.replace("xl/worksheets/../", "xl/")

        sheets: list[tuple[str, str]] = []
        for i, sh in enumerate(wb_root.iter()):
            if local(sh.tag) != "sheet":
                continue
            title = sh.get("name") or f"Sheet{i}"
            rid = next((v for k, v in sh.attrib.items() if local(k) == "id"), "")
            target = rels.get(rid, "")
            if not target:
                # 没有 rels 就按顺序猜 sheetN.xml
                cand = f"xl/worksheets/sheet{len(sheets) + 1}.xml"
                target = cand if cand in names else ""
            if target and target in names:
                sheets.append((title, target))

        # 2) 共享字符串
        shared: list[str] = []
        if "xl/sharedStrings.xml" in names:
            sroot = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            shared = [all_text(si) for si in sroot if local(si.tag) == "si"]

        # 3) 每个单元格样式对应的 numFmtId，用来认出日期
        date_styles: set[int] = set()
        if "xl/styles.xml" in names:
            try:
                sroot = ET.fromstring(zf.read("xl/styles.xml"))
                custom = {}
                for nf in sroot.iter():
                    if local(nf.tag) == "numFmt":
                        try:
                            custom[int(nf.get("numFmtId"))] = nf.get("formatCode") or ""
                        except (TypeError, ValueError):
                            pass
                builtin_date = set(range(14, 23)) | set(range(27, 37)) | set(range(45, 48)) | set(range(50, 59))
                for xfs in sroot:
                    if local(xfs.tag) != "cellXfs":
                        continue
                    for idx, xf in enumerate(kids(xfs, "xf")):
                        try:
                            fid = int(xf.get("numFmtId") or 0)
                        except ValueError:
                            continue
                        if fid in builtin_date or (fid in custom and _numfmt_is_date(custom[fid])):
                            date_styles.add(idx)
            except ET.ParseError:
                date_styles = set()

        # 4) 逐表逐行
        out: list[str] = []
        for title, target in sheets:
            try:
                root = ET.fromstring(zf.read(target))
            except (KeyError, ET.ParseError):
                continue
            rows: list[str] = []
            for row in root.iter():
                if local(row.tag) != "row":
                    continue
                cells: list[str] = []
                for c in row:
                    if local(c.tag) != "c":
                        continue
                    ref = c.get("r") or ""
                    col = _col_index(ref) if ref else len(cells)
                    t = c.get("t") or "n"

                    if t == "inlineStr":
                        val = all_text(c)
                    else:
                        v = kids(c, "v")
                        raw = (v[0].text or "") if v else ""
                        if t == "s":
                            try:
                                val = shared[int(raw)]
                            except (ValueError, IndexError):
                                val = ""
                        elif t == "b":
                            val = "TRUE" if raw.strip() in ("1", "true") else ("FALSE" if raw else "")
                        else:
                            val = raw
                        if t == "n" and raw.strip():
                            try:
                                s = int(c.get("s") or -1)
                            except ValueError:
                                s = -1
                            if s in date_styles:
                                val = _serial_to_text(raw)
                            else:
                                f = float(raw)
                                if f.is_integer():
                                    val = str(int(f))

                    val = str(val).strip()
                    while len(cells) < col:
                        cells.append("")
                    if len(cells) == col:
                        cells.append(val)
                    else:
                        cells[col] = val

                while cells and not cells[-1]:
                    cells.pop()
                if any(cells):
                    rows.append("\t".join(cells))
            if rows:
                out.append(f"## {title}\n" + "\n".join(rows))

    if not out:
        raise RuntimeError("这张表里没有内容")
    return "\n\n".join(out)


def from_xlsx(path: Path) -> str:
    try:
        from openpyxl import load_workbook
    except ImportError:
        return from_xlsx_stdlib(path)

    wb = load_workbook(path, read_only=True, data_only=True)
    out: list[str] = []
    try:
        for ws in wb.worksheets:
            rows: list[str] = []
            for row in ws.iter_rows(values_only=True):
                cells = ["" if c is None else str(c).strip() for c in row]
                while cells and not cells[-1]:
                    cells.pop()
                if any(cells):
                    rows.append("\t".join(cells))
            if rows:
                out.append(f"## {ws.title}\n" + "\n".join(rows))
    finally:
        wb.close()
    if not out:
        raise RuntimeError("这张表里没有内容")
    return "\n\n".join(out)


def main() -> int:
    if len(sys.argv) < 2:
        print("用法：extract_text.py <文件>", file=sys.stderr)
        return 2

    path = Path(sys.argv[1]).expanduser()
    if not path.is_file():
        print(f"文件不存在：{path}", file=sys.stderr)
        return 2

    ext = path.suffix.lower()
    try:
        if ext in TEXT_EXT:
            text = from_text(path)
        elif ext in TEXTUTIL_EXT:
            text = from_textutil(path)
        elif ext == ".pdf":
            text = from_pdf(path)
        elif ext in {".xlsx", ".xlsm"}:
            text = from_xlsx(path)
        else:
            raise RuntimeError(f"不支持的文件类型：{ext or '（没有扩展名）'}")
    except Exception as e:  # noqa: BLE001 —— 原因要原样回给用户
        print(str(e), file=sys.stderr)
        return 2

    text = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        print("没有抽出任何文字（PDF 可能是扫描件，需要先 OCR）", file=sys.stderr)
        return 2

    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
