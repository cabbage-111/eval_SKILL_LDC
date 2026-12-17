"""接回仓库原有的评测链路。

这一层只做四件事，全部围绕「已经跑出来的测试产物」：

  1. 找到 dist/cli.js —— 判分逻辑的唯一来源
  2. 在 workspace 里定位 iteration-N，读出 with_skill 的 grading.json
  3. 把 grading.json 里的 label / refs 还原成断言文档（不需要另外导出快照）
  4. 调原 CLI 跑一轮新的 iteration

为什么不再自己拼 target + judge：
    自己拼出来的 prompt 与 src/grade.ts 里的判分口径必然漂移，一旦漂移，
    「优化涨了」就可能只是换了个判分器。这里宁可多起一个子进程，
    也要保证优化前后的分数来自同一段代码。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

ITERATION_RE = re.compile(r"^iteration-(\d+)$")
GRADING = "grading.json"
_YAML_WARNED = False


# ── 仓库定位 ──────────────────────────────────────────────────────────────


def repo_root(start: Path | None = None) -> Path:
    """仓库根：优先环境变量，其次从本文件往上找 package.json。"""
    env = os.environ.get("GEPA_REPO_ROOT")
    if env:
        return Path(env).expanduser().resolve()

    cur = Path(start or __file__).resolve()
    for parent in [cur, *cur.parents]:
        if (parent / "package.json").is_file() and (parent / "src" / "grade.ts").is_file():
            return parent
    raise FileNotFoundError("找不到仓库根（含 package.json 与 src/grade.ts）。用 GEPA_REPO_ROOT 指定。")


def cli_entry(repo: Path | None = None) -> Path:
    """dist/cli.js。没构建时明确报错，不去猜 src 里的 ts 能不能直接跑。"""
    root = repo or repo_root()
    entry = root / "dist" / "cli.js"
    if not entry.is_file():
        raise FileNotFoundError(
            f"找不到 {entry}。先构建一次：cd {root} && npm run build"
        )
    return entry


# ── 从 workspace 读产物 ───────────────────────────────────────────────────


def list_iterations(workspace: Path) -> list[Path]:
    """按编号升序返回 iteration-N 目录。"""
    root = Path(workspace).expanduser().resolve()
    if not root.is_dir():
        raise NotADirectoryError(f"workspace 不是目录：{root}")
    found = [p for p in root.iterdir() if p.is_dir() and ITERATION_RE.match(p.name)]
    return sorted(found, key=lambda p: int(ITERATION_RE.match(p.name).group(1)))


def resolve_iteration(path: Path) -> Path:
    """接受 workspace 或 iteration 目录，统一返回一个 iteration 目录。"""
    p = Path(path).expanduser().resolve()
    if not p.is_dir():
        raise NotADirectoryError(f"不是目录：{p}")
    if ITERATION_RE.match(p.name):
        return p
    its = list_iterations(p)
    if not its:
        raise FileNotFoundError(
            f"{p} 下没有 iteration-N 目录。先跑一轮评测：\n"
            f"  node dist/cli.js <skill> --eval-pack <pack> --workspace {p} ..."
        )
    return its[-1]


def collect_gradings(
    iteration: Path,
    mode: str = "with_skill",
    skill_slug: str | None = None,
) -> dict[str, list[dict]]:
    """iteration → {case_id: [grading, ...]}。

    只看指定 mode：without_skill 是基线对照，混进来会把 per-unit 分数拉低，
    而且它的 refs 也指向同一批单元，归因会串。

    skill_slug 用于一批 skill 共用 workspace 的情况：产物在 <iteration>/<slug>/ 下。
    该目录不存在时当作单 skill 布局，直接在 iteration 根上找。
    """
    it = resolve_iteration(iteration)
    base = it
    if skill_slug:
        candidate = it / skill_slug
        if candidate.is_dir():
            base = candidate
    out: dict[str, list[dict]] = {}
    for path in sorted(base.rglob(GRADING)):
        if path.parent.name != mode:
            continue
        case_id = path.parent.parent.name
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        out.setdefault(case_id, []).append(doc)
    return out


def _norm_text(text: str) -> str:
    return re.sub(r"\s+", "", text or "")


def assertions_from_pack(pack: Path) -> dict[str, dict]:
    """读 eval-pack 的 case.yaml，按断言原文建索引。

    只在 grading.json 没带 label/refs 时兜底用：老格式的 case.yaml 是纯字符串，
    判分时 assertion_meta 为空，产物里就没有可归因的元数据。

    没装 pyyaml 时返回空索引而不是抛错——这条本来就是兜底路径，
    没有它顶多是少了归因，不该把整条命令拦下来。
    """
    global _YAML_WARNED
    try:
        import yaml
    except ImportError:
        if not _YAML_WARNED:
            print(
                "提示：没装 pyyaml，跳过 case.yaml 兜底，缺 refs 的断言补不回来。"
                "装一下：<python> -m pip install pyyaml",
                file=sys.stderr,
            )
            _YAML_WARNED = True
        return {}

    case_path = Path(pack).expanduser() / "case.yaml"
    if not case_path.is_file():
        return {}
    doc = yaml.safe_load(case_path.read_text(encoding="utf-8")) or {}
    cases = doc.get("static_cases") or doc.get("cases") or []
    index: dict[str, dict] = {}
    for case in cases:
        for i, a in enumerate(case.get("assertions") or []):
            if isinstance(a, str):
                index.setdefault(_norm_text(a), {"label": f"a{i + 1}", "refs": [], "text": a})
                continue
            label = a.get("label") or f"a{i + 1}"
            index.setdefault(
                _norm_text(a.get("text") or ""),
                {"label": label, "refs": a.get("refs") or [], "text": a.get("text") or ""},
            )
    return index


def assertions_from_gradings(
    gradings: dict[str, list[dict]],
    skill: str = "",
    pack: Path | None = None,
) -> dict:
    """grading.json → 台账能吃的断言文档。

    两级来源，前者优先：
      1. grading.json 里的 label / refs（src/grade.ts 从 assertion_meta 回填的）
      2. eval-pack 的 case.yaml（老格式没有 meta 时，按断言原文匹配补回来）

    两级都拿不到 refs 的断言会被计数并明确报出来 —— 它们只能计入全局分，
    不能当编辑候选，因为改哪个单元都说不清。
    """
    # 产物自带 label+refs 时不必读 case.yaml，也就不必因此要求装 pyyaml。
    needs_fallback = bool(pack) and any(
        not r.get("label") or not r.get("refs")
        for docs in gradings.values()
        for d in docs
        for r in (d.get("assertion_results") or [])
    )
    fallback = assertions_from_pack(pack) if needs_fallback else {}
    cases: list[dict] = []
    from_grading = from_pack = 0
    without_refs = 0
    without_label = 0

    for case_id, docs in sorted(gradings.items()):
        seen: dict[str, dict] = {}
        for doc in docs:
            for r in doc.get("assertion_results") or []:
                text = r.get("text") or ""
                label = r.get("label")
                refs = r.get("refs") or []

                hit = fallback.get(_norm_text(text))
                if hit:
                    if not label:
                        label = hit["label"]
                    if not refs:
                        refs = hit["refs"]
                        from_pack += 1

                if not label:
                    without_label += 1
                    continue
                if r.get("label") and r.get("refs"):
                    from_grading += 1
                if not refs:
                    without_refs += 1

                entry = seen.setdefault(label, {"label": label, "text": text, "refs": refs})
                if not entry["refs"] and refs:
                    entry["refs"] = refs
        cases.append({"id": case_id, "assertions": list(seen.values())})

    return {
        "generated_from": "grading.json" + (f" + {Path(pack).name}/case.yaml" if pack else ""),
        "skill": skill,
        "cases": cases,
        "stats": {
            "cases": len(cases),
            "assertions": sum(len(c["assertions"]) for c in cases),
            "from_grading": from_grading,
            "from_pack": from_pack,
            "without_refs": without_refs,
            "without_label": without_label,
        },
    }


def read_benchmark(iteration: Path, skill_slug: str | None = None) -> dict | None:
    """iteration 里的 benchmark.json（如果有）。"""
    it = resolve_iteration(iteration)
    candidates = [it / "benchmark.json"]
    if skill_slug:
        candidates.insert(0, it / skill_slug / "benchmark.json")
    for p in candidates:
        if p.is_file():
            try:
                return json.loads(p.read_text(encoding="utf-8"))
            except json.JSONDecodeError:
                return None
    for p in sorted(it.glob("*/benchmark.json")):
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            continue
    return None


def benchmark_rate_of(benchmark: dict | None) -> float | None:
    """benchmark.json → run_summary.with_skill.pass_rate.mean。

    这是仓库对外的唯一通过率口径（docs/artifact-contract.md：
    means weight each completed eval run equally, not each assertion equally）。
    part4 不再自己按断言加权算全局分，就是为了和这个数同源。
    """
    if not isinstance(benchmark, dict):
        return None
    ws = (benchmark.get("run_summary") or {}).get("with_skill") or {}
    rate = (ws.get("pass_rate") or {}).get("mean")
    return float(rate) if isinstance(rate, (int, float)) else None


def read_benchmark_rate(iteration: Path, skill_slug: str | None = None) -> float | None:
    """读一轮产物的仓库口径通过率；没有 benchmark.json 就返回 None。"""
    try:
        return benchmark_rate_of(read_benchmark(iteration, skill_slug=skill_slug))
    except (NotADirectoryError, FileNotFoundError):
        return None


# ── 调原 CLI 跑新的一轮 ───────────────────────────────────────────────────


@dataclass
class RepoCliRunner:
    """把候选文本写进一份 skill 副本，再交给 dist/cli.js 评测。

    与仓库原有链路是同一个入口、同一份 grade.ts，因此分数可直接与
    iteration-N 的历史产物对比。
    """

    skill_root: Path
    pack: Path
    work_root: Path
    repo: Path = field(default_factory=lambda: repo_root())
    node_bin: str = field(default_factory=lambda: os.environ.get("GEPA_NODE_BIN", "node"))
    target_model: str | None = None
    judge_model: str | None = None
    base_url: str | None = None
    api_key_env: str = "OPENAI_API_KEY"
    concurrency: int = 1
    n_sample: int = 3
    extra_args: list[str] = field(default_factory=list)
    live: bool = True
    _round: int = field(default=0, init=False)
    _last_cmd: list[str] = field(default_factory=list, init=False)
    _last_returncode: int = field(default=0, init=False)
    _rates: list[float] = field(default_factory=list, init=False)

    def _materialize(self, new_texts: dict[str, str], dest: Path) -> None:
        shutil.copytree(Path(self.skill_root).expanduser(), dest, dirs_exist_ok=True)
        for rel, text in new_texts.items():
            target = dest / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")

    def command(self, skill_dir: Path, workspace: Path) -> list[str]:
        cmd = [
            self.node_bin,
            str(cli_entry(self.repo)),
            str(skill_dir),
            "--eval-pack",
            str(Path(self.pack).expanduser().resolve()),
            "--workspace",
            str(workspace),
            "--layout",
            "iteration",
            "--no-report",
            "--no-color",
            "--log-format",
            "silent",
            "--concurrency",
            str(self.concurrency),
            "--api-key-env",
            self.api_key_env,
        ]
        if self.target_model:
            cmd += ["--target", self.target_model]
        if self.judge_model:
            cmd += ["--judge", self.judge_model]
        if self.base_url:
            cmd += ["--base-url", self.base_url]
        cmd += self.extra_args
        return cmd

    def run(self, new_texts: dict[str, str]) -> dict[str, list[dict]]:
        self._round += 1
        self._rates = []
        merged: dict[str, list[dict]] = {}
        root = Path(self.work_root).expanduser()
        root.mkdir(parents=True, exist_ok=True)

        with tempfile.TemporaryDirectory(prefix=f"gepa-r{self._round}-", dir=root) as tmp:
            tmp_path = Path(tmp)
            skill_dir = tmp_path / "skill"
            self._materialize(new_texts, skill_dir)

            for i in range(self.n_sample):
                ws = tmp_path / f"ws-{i}"
                cmd = self.command(skill_dir, ws)
                self._last_cmd = cmd
                env = dict(os.environ)
                if self.api_key_env in env:
                    pass
                else:
                    env[self.api_key_env] = "not-needed"
                proc = subprocess.run(cmd, capture_output=True, text=True, env=env)

                # 注意：原 CLI 在「有用例没过」时返回 1。优化场景里基线本来就有
                # 失败项，把 1 当失败会把每一次正常评测都判成崩溃。
                # 唯一可靠的判据是产物有没有落地。
                its = list_iterations(ws) if ws.is_dir() else []
                if not its:
                    raise RuntimeError(
                        "原评测链路没有产出 iteration 目录"
                        f"（第 {i + 1}/{self.n_sample} 次采样，退出码 {proc.returncode}）\n"
                        f"命令：{' '.join(cmd)}\n"
                        f"{(proc.stderr or proc.stdout)[-2000:]}"
                    )
                self._last_returncode = proc.returncode
                rate = read_benchmark_rate(its[-1])
                if rate is not None:
                    self._rates.append(rate)
                for case_id, docs in collect_gradings(its[-1], mode="with_skill").items():
                    merged.setdefault(case_id, []).extend(docs)
        return merged

    @property
    def last_command(self) -> list[str]:
        return list(self._last_cmd)

    @property
    def last_returncode(self) -> int:
        return getattr(self, "_last_returncode", 0)

    @property
    def last_benchmark_rate(self) -> float | None:
        """最近一次 run() 的仓库口径通过率：n_sample 次采样各自 benchmark 的均值。

        单次采样时就是那一份 benchmark.json 的 with_skill.pass_rate.mean。
        n 次采样再取均值，与仓库「每个完成的 run 等权」一致。
        """
        rates = getattr(self, "_rates", [])
        return sum(rates) / len(rates) if rates else None

    @property
    def last_benchmark_rates(self) -> list[float]:
        return list(getattr(self, "_rates", []))


def check_environment(
    *,
    repo: Path,
    pack: Path,
    base_url: str | None,
    api_key_env: str,
) -> list[str]:
    """开跑前的硬前置。返回问题列表，空表示可以跑。"""
    problems: list[str] = []
    try:
        cli_entry(repo)
    except FileNotFoundError as e:
        problems.append(str(e))

    if not Path(pack).expanduser().is_dir():
        problems.append(f"eval-pack 不是目录：{Path(pack).expanduser()}")
    elif not (Path(pack).expanduser() / "case.yaml").is_file():
        problems.append(f"eval-pack 里没有 case.yaml：{Path(pack).expanduser()}")

    if not base_url:
        problems.append(
            "没有 base-url：原链路需要 OpenAI 兼容端点。"
            "用 --base-url 指定，或设置 OPENAI_BASE_URL。"
        )
    if not os.environ.get(api_key_env):
        problems.append(
            f"环境变量 {api_key_env} 未设置。本地 ollama 可设成任意值：export {api_key_env}=x"
        )
    return problems
