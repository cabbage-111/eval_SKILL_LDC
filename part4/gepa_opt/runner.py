"""评测执行器：把「候选单元文本」变成「一组 grading.json」。

这里的 runner 全部包在仓库原有评测链路上，没有第二套判分实现：

  - RepoCliRunner   调 dist/cli.js 真跑一轮（唯一会随候选变化的路径）
  - SnapshotRunner  直接读上一轮测试产物。候选变了它也不知道，
                    所以 live=False，只能在自检或复盘时用。
  - MockRunner      不连模型的伪 runner，只验证管道。

为什么不再自建 target+judge：
    eval/run-judge.mjs 的 replay provider 按 prompt 回放固定答卷，换 SKILL.md
    分数不动；而自己拼一套 target+judge 又会与 src/grade.ts 的判分口径漂移。
    前者让搜索空转，后者让"涨了"无法归因。只剩一条正道：调原 CLI。
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Protocol

from .repo import RepoCliRunner, collect_gradings, resolve_iteration


class Runner(Protocol):
    live: bool

    def run(self, new_texts: dict[str, str]) -> dict[str, list[dict]]: ...


def load_gradings(
    path: Path,
    mode: str = "with_skill",
    skill_slug: str | None = None,
) -> dict[str, list[dict]]:
    """读一份现成的测试产物：workspace 或 iteration-N 都接受。"""
    return collect_gradings(resolve_iteration(path), mode=mode, skill_slug=skill_slug)


@dataclass
class SnapshotRunner:
    """读现成的 grading.json。候选变化时不会重跑，**不能用来优化**。

    保留它是为了两件事：复盘某次优化、以及在没有模型的环境里跑通管道。
    """

    runs: Path
    mode: str = "with_skill"
    live: bool = False

    def run(self, new_texts: dict[str, str]) -> dict[str, list[dict]]:
        return load_gradings(Path(self.runs), mode=self.mode)


# 兼容旧名字：外部脚本里可能还写着 OfflineRunner
OfflineRunner = SnapshotRunner

# 真跑的那条路直接用 repo 里的实现，避免两份子进程调用逻辑
LiveRunner = RepoCliRunner


@dataclass
class MockRunner:
    """不连模型的自检 runner：按候选文本的哈希生成伪 grading。

    只用来验证「切分→拼回→打分→闸门」这条管道是否接通，不代表任何真实效果。
    """

    ledger_asserts: dict[str, list[str]]
    chars_base: int = 0
    live: bool = False

    def run(self, new_texts: dict[str, str]) -> dict[str, list[dict]]:
        digest = hashlib.sha1(json.dumps(new_texts, sort_keys=True).encode()).hexdigest()
        seed = int(digest[:8], 16)
        results = []
        for label, _ in self.ledger_asserts.items():
            passed = ((seed >> (len(label) % 16)) & 1) == 1
            results.append(
                {
                    "label": label,
                    "text": label,
                    "passed": passed,
                    "evidence": "mock evidence" if passed else "mock: 输出中无对应内容",
                }
            )
        summary = {
            "passed": sum(1 for r in results if r["passed"]),
            "failed": sum(1 for r in results if not r["passed"]),
            "total": len(results),
            "pass_rate": 0.0,
        }
        return {"mock-case": [{"summary": summary, "assertion_results": results}]}


__all__ = [
    "Runner",
    "RepoCliRunner",
    "SnapshotRunner",
    "OfflineRunner",
    "LiveRunner",
    "MockRunner",
    "load_gradings",
]
