"""per-skill 的配置落点。

一个 skill 一份状态，按名字隔离：

    part4/config/<skill-name>/
        assertions.json   可选。case 包的断言快照，仅在没跑过评测时用
        units.yaml        生成物。本次要改的块清单
        runs/             optimize 的工作目录（每次候选评测的临时 workspace 都在这里）

归因数据的首选来源不是 assertions.json，而是上一轮评测产出的 grading.json：
里面的 label / refs 就是判分时实际用到的元数据。见 repo.py。

名字从哪来（按优先级）：
  1. SKILL.md frontmatter 里的 `name:`——skill 自己声明的身份，最稳
  2. 目录名
  3. 一组 skill 里重名时，退回相对路径拼出来的名字（如 `c-skill-sub`）

这里不写死任何 skill 名。清掉 config/ 下的东西不会影响程序，
只会让下次重新生成。
"""

from __future__ import annotations

from pathlib import Path

from .units import skill_name_of

PART4_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_ROOT = PART4_ROOT / "config"


def _resolve_name(skill_root: Path, name: str | None) -> str:
    return name or skill_name_of(skill_root)


def state_dir(skill_root: Path, config_root: Path | None = None, name: str | None = None) -> Path:
    return Path(config_root or DEFAULT_CONFIG_ROOT) / _resolve_name(skill_root, name)


def default_assertions_path(
    skill_root: Path, config_root: Path | None = None, name: str | None = None
) -> Path:
    return state_dir(skill_root, config_root, name) / "assertions.json"


def default_ledger_path(
    skill_root: Path, config_root: Path | None = None, name: str | None = None
) -> Path:
    return state_dir(skill_root, config_root, name) / "units.yaml"


def default_runs_dir(
    skill_root: Path, config_root: Path | None = None, name: str | None = None
) -> Path:
    return state_dir(skill_root, config_root, name) / "runs"


def resolve_existing(
    explicit: str | None,
    *,
    skill_root: Path,
    kind: str,
    config_root: Path | None = None,
    name: str | None = None,
) -> Path:
    """显式给了就用显式的；没给就按 skill 名推默认位置。推不出来就报清楚。"""
    if explicit:
        p = Path(explicit).expanduser()
        if not p.exists():
            raise FileNotFoundError(f"--{kind} 指向的文件不存在：{p}")
        return p

    maker = {"ledger": default_ledger_path, "assertions": default_assertions_path}[kind]
    p = maker(skill_root, config_root, name)
    if not p.exists():
        raise FileNotFoundError(
            f"找不到 {kind}：{p}\n"
            f"先跑一次对应步骤生成它，或者用 --{kind} 显式指定。"
        )
    return p
