#!/usr/bin/env python3
"""核对课程矩阵的结构化清单，输出 ERROR / WARN 列表。

只做机械检查（必填项、编号、时长与钟点推演、午休覆盖、取值合法性、
"授课内容"的具体度）。教学质量、知识准确性、目标是否合理仍需人工判断。

用法：
    python3 check_outline.py outline.json
    python3 check_outline.py outline.json --json
    python3 check_outline.py outline.json --quiet   # 只输出问题清单

输入见 SKILL.md 或 references/trainer-outline.md 的 JSON 说明。
"""

import argparse
import json
import re
import sys
import unicodedata

SOCIAL_FORMS = {"plenum", "group", "pair", "single"}

SESSION_FIELDS = [
    ("topic", "Topic / Content"),
    ("objective", "Learning Objective"),
    ("content", "授课内容"),
    ("method", "Method"),
    ("media", "Media"),
    ("social", "Social Form"),
]

COURSE_FIELDS = [
    ("title", "Course Title"),
    ("date", "Training Date"),
    ("duration", "Duration"),
    ("facilitators", "Facilitators"),
    ("participants", "No. of Participants"),
    ("objective", "training objective"),
]


def parse_duration(text):
    """把 '6.5小时' / '6小时30分钟' / '390分钟' / '09:00-18:00' 解析为分钟。"""
    if text is None:
        return None
    s = str(text)
    m = re.search(r"(\d{1,2}):(\d{2})\s*[-—~至]\s*(\d{1,2}):(\d{2})", s)
    if m:
        start = int(m.group(1)) * 60 + int(m.group(2))
        end = int(m.group(3)) * 60 + int(m.group(4))
        return end - start if end >= start else None
    total = 0.0
    found = False
    for num, unit in re.findall(r"(\d+(?:\.\d+)?)\s*(小时|hours?|hrs?|h|分钟|minutes?|mins?|分)", s):
        found = True
        value = float(num)
        total += value * 60 if unit in ("小时", "h") or unit.startswith(("hour", "hr")) else value
    return int(round(total)) if found else None


def parse_clock(text):
    """'09:00' / '9:00' / '09:00:00' -> 分钟数。"""
    if not text:
        return None
    m = re.search(r"(\d{1,2}):(\d{2})", str(text))
    if not m:
        return None
    return int(m.group(1)) * 60 + int(m.group(2))


def fmt_clock(minutes):
    if minutes is None:
        return "??:??"
    minutes = int(round(minutes))
    return "%02d:%02d" % (minutes // 60 % 24, minutes % 60)


def as_minutes(row):
    for key in ("duration_min", "duration"):
        if row.get(key) is not None:
            try:
                return float(row[key])
            except (TypeError, ValueError):
                return None
    parsed = parse_duration(row.get("duration"))
    return float(parsed) if parsed is not None else None


def add(issues, level, where, message):
    issues.append({"level": level, "where": where, "message": message})


def char_width(ch):
    return 2 if unicodedata.east_asian_width(ch) in ("W", "F") else 1


def clip(text, limit):
    out, used = [], 0
    for ch in str(text):
        w = char_width(ch)
        if used + w > limit:
            break
        out.append(ch)
        used += w
    return "".join(out)


def pad(text, limit):
    text = clip(text, limit)
    used = sum(char_width(c) for c in text)
    return text + " " * (limit - used)


def check_course(data, issues):
    course = data.get("course") or {}
    for key, label in COURSE_FIELDS:
        value = course.get(key)
        if value is None or not str(value).strip():
            add(issues, "ERROR", "课程信息区", "缺少 %s（%s）" % (label, key))
        elif "待补充" in str(value) or "待核实" in str(value):
            add(issues, "WARN", "课程信息区", "%s 仍为待补项：%s" % (label, value))
    return course


def check_session(row, where, issues):
    for key, label in SESSION_FIELDS:
        value = row.get(key)
        if value is None or not str(value).strip():
            add(issues, "ERROR", where, "缺少 %s（%s）" % (label, key))

    objective = str(row.get("objective") or "").strip()
    if objective and not re.search(r"学员|能够|可以|会", objective):
        add(issues, "WARN", where, "学员目标未以“学员能够……”表述：%s" % objective[:30])

    topic = str(row.get("topic") or "").strip()
    if topic and len(topic) <= 6 and not re.search(r"[，、；：]", topic):
        add(issues, "WARN", where, "主题名过短（%s），确认是教学对象而非口号" % topic)

    content = str(row.get("content") or "").strip()
    if content:
        if len(content) < 40:
            add(issues, "WARN", where, "授课内容偏短，可能只有主题名，未展开维度或步骤")
        elif not re.search(r"\d+[\.、）)]", content) and "\n" not in content:
            add(issues, "WARN", where, "授课内容未分条，建议用编号短句体现层次与顺序")

    social = str(row.get("social") or "").strip()
    if social and social.lower() not in SOCIAL_FORMS:
        if not re.search(r"group|pair|plenum|single|组|双人|个人|全班", social, re.I):
            add(issues, "WARN", where, "Social Form 取值非常用项：%s" % social)

    minutes = as_minutes(row)
    if minutes is None:
        add(issues, "ERROR", where, "缺少可用时长（duration_min）")
    elif minutes <= 0:
        add(issues, "ERROR", where, "时长必须大于 0")
    elif minutes % 5 != 0:
        add(issues, "WARN", where, "时长 %g 分钟不是 5 的整数倍，确认是否为口算值" % minutes)


def check_day(day, index, issues):
    label = str(day.get("day") or "Day %d" % index).strip()
    rows = day.get("rows") or []
    if not rows:
        add(issues, "ERROR", label, "该天没有任何行")
        return [], None

    start = parse_clock(day.get("start_time"))
    if start is None:
        add(issues, "WARN", label, "未提供 start_time，跳过钟点推演")

    clock = start
    sessions = []
    has_break = has_lunch = False
    max_continuous = 0.0
    continuous = 0.0
    teaching = 0.0
    expected_sno = None

    for n, row in enumerate(rows, start=1):
        kind = str(row.get("kind") or "session").lower()
        where = "%s 第%d行" % (label, n)
        minutes = as_minutes(row)
        if minutes is None:
            if kind in ("end", "note", "other"):
                row["_span"] = ""
                continuous = 0.0
                continue
            add(issues, "ERROR", where, "缺少 duration_min")
            continue
        if minutes <= 0:
            add(issues, "ERROR", where, "时长必须大于 0")
            continue

        begin = clock
        end = (clock + minutes) if clock is not None else None
        clock = end
        if clock is not None:
            row["_span"] = "%s-%s" % (fmt_clock(begin), fmt_clock(end))

        if kind == "session":
            sessions.append(row)
            teaching += minutes
            continuous += minutes
            max_continuous = max(max_continuous, continuous)
            check_session(row, where, issues)
            if row.get("sno") is not None:
                try:
                    sno = int(row["sno"])
                except (TypeError, ValueError):
                    add(issues, "ERROR", where, "S/No 不是整数：%r" % row["sno"])
                else:
                    if expected_sno is None:
                        expected_sno = sno
                    elif sno != expected_sno + 1:
                        add(issues, "WARN", where, "S/No 不连续：期望 %d，实际 %d" % (expected_sno + 1, sno))
                    expected_sno = sno
        elif kind == "break":
            has_break = True
            continuous = 0.0
        elif kind == "lunch":
            has_lunch = True
            continuous = 0.0
        elif kind in ("end", "note", "other"):
            continuous = 0.0
        else:
            add(issues, "WARN", where, "未知行类型：%s" % kind)

    if start is not None and clock is not None:
        span = clock - start
        if span > 180 and not has_break:
            add(issues, "WARN", label, "总跨度 %d 分钟但无休息行" % span)
        if start < 12 * 60 < clock and not has_lunch:
            add(issues, "WARN", label, "跨越 12:00 却没有午餐行")
        if clock > 20 * 60:
            add(issues, "ERROR", label, "结束时间 %s 过晚，核对是否排错" % fmt_clock(clock))

    if max_continuous > 90:
        add(issues, "WARN", label, "存在连续 %d 分钟无休息的教学段，确认注意力可行性" % max_continuous)

    if not sessions:
        add(issues, "ERROR", label, "没有任何 session 行")

    return sessions, {"label": label, "start": start, "end": clock, "teaching": teaching, "rows": rows}


def check_totals(course, days, stats, issues):
    declared = parse_duration(course.get("duration"))
    if declared is None:
        return None
    teaching = sum(s["teaching"] for s in stats if s)
    total = 0
    for s in stats:
        if s and s["start"] is not None and s["end"] is not None:
            total += s["end"] - s["start"]
    if teaching > declared + 1:
        add(issues, "ERROR", "课程信息区", "教学时长合计 %d 分钟已超过声明总时长 %d 分钟" % (teaching, declared))
    elif total < declared - 30:
        add(issues, "WARN", "课程信息区", "排程跨度 %d 分钟明显少于声明总时长 %d 分钟，确认口径（是否含餐/休息）" % (total, declared))
    return declared


def render(stats):
    lines = []
    for s in stats:
        if not s:
            continue
        lines.append("")
        lines.append("── %s  开始 %s  结束 %s  教学 %d 分钟" % (
            s["label"], fmt_clock(s["start"]), fmt_clock(s["end"]), s["teaching"]))
        lines.append("   %s %s %s %s %s" % (
            pad("No", 4), pad("Topic", 40), pad("时长", 8), pad("时间", 15), "形式"))
        for row in s["rows"]:
            kind = str(row.get("kind") or "session").lower()
            name = row.get("topic") or row.get("label") or kind
            minutes = as_minutes(row)
            lines.append("   %s %s %s %s %s" % (
                pad(row.get("sno") if kind == "session" else "-", 4),
                pad(name, 40),
                pad(("%g" % minutes) if minutes is not None else "?", 8),
                pad(row.get("_span", ""), 15),
                row.get("social") or "",
            ))
    return "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description="核对课程矩阵清单")
    parser.add_argument("path", help="outline.json 路径")
    parser.add_argument("--json", action="store_true", help="以 JSON 输出结果")
    parser.add_argument("--quiet", action="store_true", help="只输出问题清单")
    args = parser.parse_args()

    try:
        with open(args.path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        print("找不到文件：%s" % args.path, file=sys.stderr)
        return 2
    except json.JSONDecodeError as exc:
        print("JSON 解析失败：%s" % exc, file=sys.stderr)
        return 2

    issues = []
    course = check_course(data, issues)
    days = data.get("days") or []
    if not days:
        add(issues, "ERROR", "全表", "没有任何 Day 数据")

    stats = []
    for i, day in enumerate(days, start=1):
        _, stat = check_day(day, i, issues)
        stats.append(stat)

    labels = [s["label"] for s in stats if s]
    if len(labels) != len(set(labels)):
        add(issues, "WARN", "全表", "存在同名 Day 标签，连续多天与不同班次需能区分")

    declared = check_totals(course, days, stats, issues)

    errors = sum(1 for i in issues if i["level"] == "ERROR")
    warns = sum(1 for i in issues if i["level"] == "WARN")

    if args.json:
        print(json.dumps({
            "declared_minutes": declared,
            "issues": issues,
            "summary": {"errors": errors, "warnings": warns},
        }, ensure_ascii=False, indent=2))
    else:
        if not args.quiet:
            print("课程矩阵检查：%s" % args.path)
            print(render(stats))
            print("")
        for issue in issues:
            print("[%s] %s：%s" % (issue["level"], issue["where"], issue["message"]))
        print("")
        print("合计：ERROR %d / WARN %d" % (errors, warns))
        if errors == 0 and warns == 0:
            print("机械核对通过。仍需人工确认目标合理性、知识准确性与时间可行性。")

    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
