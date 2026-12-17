# part4 · 读判分改 skill

> **默认走 `revise`，不是 `optimize`。**
>
> 如果你的答卷是自己手写的、判分只走主流程，那么 part4 不该再跑 target/judge：
> 它会用模型代答的卷子去判，测的不是你的流程，分数再高也不代表你那批答卷。
>
> 这种情况用 `revise`：读主流程的 `grading.json` → 定位失败断言 → 改 skill 里的**一个小节**
> （`SKILL.md` 或 `references/*.md`，层级跟着你 case 的最小标题走）→ 写一份副本（不覆盖原件）。
> 全程一次模型调用，判分 0 次。
>
> `optimize`（下图 ③）保留给「有可程序化调用的 target」的场景，比如你自己的 agent 服务。
> 详见 §7.0。

**接在你已有的评测链路后面**，不是另起一套。前面照旧用 `dist/cli.js` 跑出 `iteration-N`，这里读那份产物做归因；要优化时，再把候选丢回**同一个** `dist/cli.js` 复评。

```
 ① 你已经有的                                              （本模块不改它）
 ┌──────────────────────────────────────────────────────────────────┐
 │ node dist/cli.js <skill> --eval-pack <pack> --workspace <ws> ... │
 │        └─► <ws>/iteration-1/<case>/with_skill/grading.json        │
 │              ↑ 每条 assertion 自带 label + refs（src/grade.ts 回填）│
 └──────────────────────────────────────────────────────────────────┘
                              │
 ② 读产物做归因（零模型调用）  ▼
 ┌──────────────────────────────────────────────────────────────────┐
 │ ledger --runs <ws> --pack <pack>   →  单元台账（refs → 编辑单元）  │
 │ diagnose --runs <ws>               →  哪个单元在哪个 case 上失败   │
 └──────────────────────────────────────────────────────────────────┘
                              │
 ③ 只在被选中的单元里搜候选    ▼
 ┌──────────────────────────────────────────────────────────────────┐
 │ optimize --from <ws> --pack <pack>                                │
 │   seed_candidate = {unit_id: 该段原文}   ← 只有一个组件           │
 │   evaluator(candidate):                                           │
 │     ├ 改了几个块 >1 → -1，不跑模型                                 │
 │     ├ 字符超预算   → -1，不跑模型                                 │
 │     ├ 拼回 SKILL.md（未改动的块字节级不变）                        │
 │     ├ RepoCliRunner：复制候选 → 调 dist/cli.js → 读新 grading.json │
 │     ├ 按断言归属聚合 → 每单元严格通过率（k-of-n）                  │
 │     └ G1—G5 闸门 → score / info                                   │
 │   best_candidate ──► 人工确认 ──► 写回 SKILL.md（本模块不代劳）    │
 └──────────────────────────────────────────────────────────────────┘
```

关键点：**评测只有一份实现**。`part4` 里没有第二个 target/judge 调用，所有分数都出自 `src/grade.ts`，所以 `iteration-1` 和你优化后跑出来的 `iteration-2` 可以直接对比。

**也不绑定任何具体 skill，支持一次吃下很多个。** 目标用三种方式给，可以混用：

```bash
--skill a --skill b --skill c     # 重复参数（前端最常用，不用拼逗号）
--skills a,b,c                    # 一次给一串
--skills-root <目录>              # 给一个装着很多 skill 的文件夹，自动往下找 SKILL.md
```

配置按 skill 名落到 `config/<skill-name>/`，一个 skill 一份，互不干扰。

---

## 1. 为什么必须复用原 CLI

三条路里只有一条是对的：

| 做法 | 结果 |
|---|---|
| 用 `eval/run-judge.mjs` | 它的 target 侧是 **replay provider**，按 prompt 回放固定答卷。换 SKILL.md 分数不动，搜索空转 |
| 自己拼一套 target + judge | 判分口径会和 `src/grade.ts` 漂移。"涨了"可能只是换了个判分器 |
| **调 `dist/cli.js`** | 同一份判分代码、同一套 assertion meta、同一套产物格式。**只有这条能对比** |

`RepoCliRunner` 就是第三种：把候选写进一份 skill 副本，起子进程跑原 CLI，再从 `iteration-N` 里读回 `with_skill` 的 grading。

一个容易踩的坑：**原 CLI 在"有用例没过"时退出码是 1**。优化场景里基线本来就有失败项，用它判断成败会把每次正常评测都当成崩溃。所以这里只认"产物有没有落地"。

---

## 2. 两种归因模式

| 模式 | 你需要给 | 单元从哪来 | 能做什么 |
|---|---|---|---|
| **结构模式** | 只有 skill 目录 | 按 markdown 结构切块（跳过 frontmatter 与标题） | `scan` / `batch` / `ledger` / `selftest`。**不能 optimize** |
| **归因模式** | skill 目录 + 测试产物 | `grading.json` 里的 `refs` 反推 | 上面全部 + `diagnose` + `optimize` |

结构模式不能 optimize：没有断言就没有 per-unit 分数，GEPA 看到的候选分数全一样。`optimize` 会在调模型前拦下并打印补齐命令。

### 命令的单批语义

| 命令 | 能吃几个 skill | 说明 |
|---|---|---|
| `scan` / `batch` / `ledger` / `selftest` | **N 个** | 逐个处理，一个失败只影响自己那条 |
| `diagnose` / `optimize` | **1 个** | 要指定 pack、目标单元、采样次数，天然是单条流水线；给多了直接报错 |

前端典型用法：先 `batch --skills-root <上传目录> --json` 拿全量索引，再让用户挑一个 skill 进 `optimize`。

---

## 3. 断言从哪来（两级回退）

`ledger --runs` 按这个顺序取：

1. **`grading.json` 里的 `label` / `refs`** —— 判分时实际用到的元数据，最准
2. **`--pack` 的 `case.yaml`** —— 老格式产物没有 meta 时，按断言原文匹配补回

两级都拿不到 `refs` 的断言会被计数并**明确报出来**：它们只能计入全局分，不能当编辑候选，因为改哪个单元都说不清。

```bash
# 产物带 meta（推荐）：一条命令出归因台账
$PY -m gepa_opt.cli ledger --skill $SKILL --runs $WS --apply

# 产物不带 meta：加 --pack 按原文回补
$PY -m gepa_opt.cli ledger --skill $SKILL --runs $WS --pack $PACK --apply
```

`tools/export-assertions.mjs` 还在，只在"**还没跑过评测、但想先看归因台账**"时用；正常流程不需要它。

---

## 4. skill 的身份怎么定

一批 skill 里常有重名（两个 `sub`、三个 `skill`）。配置目录不能撞，所以名字按这个优先级来：

1. `SKILL.md` frontmatter 里的 `name:` —— skill 自己声明的，最可信
2. 目录名
3. 嵌套目录（`pack/gamma/inner`）用相对路径拼：`gamma-inner`
4. 还重名就加序号

`batch` 输出里每条都带 `name` / `root` / `state_dir`，前端按 `name` 建路由即可。

---

## 5. 三个硬前置（仅 `optimize` 需要）

> `revise` 不要这三样。它只要一轮跑完的产物、一个 `case.yaml`、一个能调用的改写端点。
> 下面这节讲的是「让 part4 自己跑评测」那条路，也就是 `optimize`。

### 5.1 原链路得能跑

需要 `dist/cli.js`（`npm run build` 过）、`--eval-pack` 目录里有 `case.yaml`、一个 OpenAI 兼容端点、以及 `OPENAI_API_KEY`（本地 ollama 随便填一个值即可）。

`optimize` 会在调模型前把这些一次列全：

```
optimize 还缺 3 项前置：
  - gepa 不可用：No module named 'gepa'
    安装：<python> -m pip install gepa
  - 原评测链路：没有 base-url：原链路需要 OpenAI 兼容端点。用 --base-url 指定，或设置 OPENAI_BASE_URL。
  - 原评测链路：环境变量 OPENAI_API_KEY 未设置。本地 ollama 可设成任意值：export OPENAI_API_KEY=x
```

### 5.2 需要一个能反思的模型

GEPA 内部两个 LLM 角色：`task_lm`（跑任务，由原 CLI 的 target 承担）和 `reflection_lm`（反思 + 变异）。
`reflection_lm` 走 litellm 风格后端，**本地 qwen 能不能接取决于它是否暴露 OpenAI 兼容端点**（ollama / vllm 都有）。这一点本模块无法替你验证。

### 5.3 题库规模决定 G5

`G5（留出集）` 需要至少两批 case。只有一批时它恒为 `blocked`，`Verdict.accepted` 返回 `False`。
本模块不会把 `blocked` 当 `pass`——所以**严格按五道闸门，单批 case 下任何候选都无法被"接受"**。这是真话，也是先扩题库的理由。

---

## 6. 目录

```
part4/
├── README.md
├── requirements.txt
├── config/                      # 空目录；跑一次就按 skill 名长出子目录
│   └── <skill-name>/
│       ├── assertions.json      # 可选，只在没跑过评测时用
│       ├── units.yaml           # 生成物
│       └── runs/                # optimize 的临时 workspace
├── gepa_opt/
│   ├── repo.py        # ★ 接原链路：定位 iteration、读 grading、调 dist/cli.js
│   ├── units.py       # markdown 语义切块 + 区间替换（保真）+ 目录发现
│   ├── multi.py       # 多 skill 目标收集、去重命名、批量索引
│   ├── ledger.py      # 断言 refs → 单元；无断言时结构切块
│   ├── scoring.py     # grading.json → 单元严格通过率；evidence 三分类
│   ├── gates.py       # G1—G5
│   ├── evaluator.py   # GEPA evaluator：拒绝规则 + 拼回 + 打分
│   ├── runner.py      # RepoCliRunner(别名 LiveRunner) / SnapshotRunner / MockRunner
│   ├── optimize.py    # 单单元调用 optimize_anything
│   ├── state.py       # per-skill 配置路径解析
│   └── cli.py         # scan / batch / ledger / diagnose / optimize / selftest
├── tools/
│   └── export-assertions.mjs   # 可选的离线断言导出
└── tests/
    └── test_pipeline.py        # 31 个离线用例
```

`config/` 里没有任何预置内容。删掉它不影响程序，只会让下次重新生成。

---

## 7. 怎么跑

```bash
PY=<装了 pyyaml 的 python>
NODE=<node>
SKILL=~/path/to/your-skill        # ← 需要改的就这几处
PACK=../eval/cases                # 那个含 case.yaml 的 eval-pack
WS=~/agent-skills-workspace       # 你前面跑评测的 workspace

cd part4
```

### 7.0 主路径：`revise`（读判分，改一个模块，写副本）

前置只有两样：**一轮跑完的评测产物**、**含 case.yaml 的 eval-pack**。不需要 gepa，不需要 target，不需要 judge。

```bash
$PY -m gepa_opt.cli revise \
  --skill ./skills/course-design \
  --pack  ../eval/cases \
  --from  $WS \
  --out   ./skills/course-design-v2 \
  --reflection qwen2.5:7b \
  --reflection-base-url http://localhost:11434/v1
```

先只看不改，用 `--dry-run`：打印挑中的小节和完整提示词，不调模型、不落盘。

**小节从哪来**：`case.yaml` 的 `static_cases[].skill_sections` 全量条目，**保留 `文件 › 小节` 两部分**。真实 case 往往横跨 `SKILL.md` 和若干 `references/*.md`（例如 learning-objective-design 是 22 条、3 个文件），只按 `SKILL.md` 过滤会一次丢掉 16 条，那 16 条就会在报告里变成"改不动"，而实际上它们就在 skill 里。

**层级不写死。** case 是按「最小标题」切的，但同一份 case 里不同文件的最小标题层级并不一样：`SKILL.md` 的小节常落在 `##`，`references/handoff-and-review.md` 的 `1.~5.` 却在 `###`（合并到 `##` 会一口气吃掉文件 2/3，归因就废了）。所以匹配只看标题文本，命中哪一级就用哪一级：

| 情形 | 结果 |
|---|---|
| case 名字与某个标题完全一致 | 用那一级（同名多个时取更深的） |
| 只被某个标题包含 | 取最短的那个标题，越短越具体 |
| 命中 `### 2. 目标与证据表` | 模块就是这一个 `###`，不会上溯到 `## 1. 背景` |
| 同一名字出现在两个文件（如都叫「首段」） | 各切各的，互不覆盖 |

声明了但找不到的，直接报错停下，不猜 —— 那通常说明 case 与 skill 版本不匹配。文件不存在、小节名对不上，报错都会带上 `文件 › 小节`。

**改哪个**：把失败断言按 `(refs.file, refs.section)` 挂到小节上，挑失败最多的那个，**不分文件**。一轮只改一个 —— 下一轮分数变化才能归因到具体一处，掉分也能精确回滚。要收窄范围用 `--scope skill`（只碰 SKILL.md）或 `--unit "文件名 › 小节"`。

**输出**：

```
skills/course-design-v2/                       # 整份副本，原件不动
  SKILL.md                                     # 若目标在 references 里，这个文件逐字节不变
  references/handoff-and-review.md             # 只有目标小节变了
part4/config/<name>/revisions/
  20261104T1130-2. 目标与证据表.md              # 改了哪个文件哪一节、依据哪几条断言、字符差
```

**落盘前五道自检**，任一不过就拒绝写出并打印原因：

| 检查 | 判据 |
|---|---|
| 标题行逐一相同 | 模块内任意层级的标题都不许增删改 —— 标题是骨架 |
| 模块边界不变 | `level <= 模块级` 的标题数量不变 |
| 只有一处 diff | 区间替换，目标模块之外字节天然不变 |
| 字符预算 | 增加 `<= --budget-chars`（默认 300），减少不超过两倍 |
| 结构完整 | 代码围栏成对闭合 |

**它不知道改得好不好。** 没有判分就没有 Δ。下一轮你手写答卷、跑主流程，分数才是结论；掉分就用原件重来。

多轮迭代不需要额外机制：主流程每跑一轮就多一个 `iteration-N`，`revise` 默认读最新的那个。

### 7.1 前置：先跑一轮评测（你已经有的那一步）

```bash
$NODE ../dist/cli.js $SKILL --eval-pack $PACK --workspace $WS \
  --target <model> --judge <model> --base-url <url> --no-report
# 产物：$WS/iteration-1/<case>/with_skill/grading.json
```

### 7.2 读产物：出台账 + 看归因（零模型调用）

```bash
# 从测试产物建带归因的台账
$PY -m gepa_opt.cli ledger --skill $SKILL --runs $WS --pack $PACK --apply

# 哪个单元在哪个 case 上没过
$PY -m gepa_opt.cli diagnose --skill $SKILL --runs $WS
```

`diagnose` 的全局分**就是**仓库口径（`benchmark.json` 的 `with_skill.pass_rate.mean`），
不再自己按断言数加权 —— 两个口径在多用例时会给不同的数，混着看必然对不上：

```
测试产物    /…/iteration-1
仓库口径    with_skill pass_rate = 0.875（按用例等权）

全局通过率 0.875（仓库口径，按用例等权），采样 1 份
断言加权参考 7/8 = 0.875

单元                                  通过     失效  优先级
SKILL.选择工作方式.02                 1/2        0   ← 先改这个
```

没有 `benchmark.json` 时会退回断言加权，并明确打出「与仓库报告不是同一口径」，
不会把两个数混成同一个名字。

### 7.3 优化：基线复用产物，不重跑

```bash
$PY -m pip install gepa           # 这一步需要你确认，我没装

$PY -m gepa_opt.cli optimize \
  --skill $SKILL --pack $PACK \
  --from $WS \                    # ← 上一轮的产物直接当基线，省一整轮评测
  --unit auto \
  --target <model> --judge <model> \
  --base-url <url> \
  --reflection-lm openai/gpt-4.1-mini \
  --n 3 --max-proposals 20 \
  --out ./skills/course-design-cand      # 可选：把最优候选写成副本
```

- `--from` 省略时，才会现场跑一轮原评测拿基线（并明确告诉你"这一步会调用模型"）
- `--n` 是每个 case 采样几次，等于候选要跑几轮原 CLI
- `--work` 可以改临时 workspace 的位置，默认 `config/<skill>/runs`

### 7.4 其它

```bash
# 一批 skill（前端上传的那种）
$PY -m gepa_opt.cli batch --skills-root ~/uploads/pack --json --apply

# 先看有哪些块可以改（不写文件，不需要断言）
$PY -m gepa_opt.cli scan --skill $SKILL
$PY -m gepa_opt.cli scan --skill $SKILL --full                 # 逐块清单
$PY -m gepa_opt.cli scan --skill $SKILL --include-references   # 连 references/*.md 一起
$PY -m gepa_opt.cli scan --skill $SKILL --granularity para     # 退回段落/列表项（旧行为）

# 离线自检：拆合、拒绝规则、闸门，全不用模型
$PY -m gepa_opt.cli selftest --skill $SKILL

# 单测
cd .. && $PY -m unittest discover -s part4/tests -v
```

`--granularity` 在 `scan / batch / ledger / diagnose / optimize / selftest` 上都有，默认 `section`。
`ledger` 和 `optimize` 必须用同一种粒度：台账里的单元靠小节名 + 原文重定位，
粒度不一致会出现「台账有 N 个单元定位失败」。

`batch` 的 JSON 结构（前端只依赖这一份；默认到小节级，不带 `units`）：

```jsonc
{
  "skill_count": 12, "ok_count": 11, "error_count": 1,
  "total_units": 340, "total_chars": 48210, "with_assertions": 2,
  "skills": [
    {
      "name": "gamma-inner",          // 见 §4 的命名规则
      "root": "/abs/path/to/gamma/inner",
      "error": null,                  // 读不了时给原因，其余字段退化成空
      "files": ["SKILL.md"],
      "chars": 4200,
      "unit_count": 31,
      "sections": [
        // 加 --with-units 才会出现 units: [{id, chars, kind, preview}]
        { "file": "SKILL.md", "name": "判断顺序", "unit_count": 4, "chars": 320 }
      ],
      "has_assertions": false,
      "assertion_count": 0,
      "ledger_path": "…/config/gamma-inner/units.yaml",
      "ledger_exists": true,
      "state_dir": "…/config/gamma-inner"
    }
  ]
}
```

单个 skill 坏了不会让整批失败：它那条 `error` 有值，其他照常返回，退出码 2 以便前端区分。

---

## 8. 三个关键设计决策

### 8.1 组件 = 单元 = 一个标题小节，而不是整份文件

`seed_candidate` 传 `{unit_id: 文本}`，不是 `{"system_prompt": 整份 SKILL.md}`。
GEPA 因此**没有能力**一次改好几个判断点——它的搜索空间只有那一个组件。
`evaluator` 里的 diff 校验是第二层防线，用于挡住外部直接调用。

**单元 = 标题小节，和 `revise` 的模块是同一批字节。**（`--granularity section`，默认）

| | 区间定义 |
|---|---|
| `units.split_sections` | `start` = 标题行末，`end` = 下一个同级/更高级标题行首 |
| `revise.split_file_modules` | 完全相同 |
| 块文本 | 都不含标题行，等于 `Module.body` |

所以 optimize 的 `best_text` 可以直接当 revise 的 `new_body` 用，revise 改出来的稿也能直接喂回 optimize。
`tests/test_pipeline.py::TestSectionGranularity` 逐节验证「正文相同 + 拼接结果逐字节相同」。

标题行不在任何块里，所以候选改不到标题；`evaluator._heading_guard` 再用 `units.headings_of`
拦一次（与 `revise.self_check` 第一条同一条判据）——标题是分节的骨架，动了下一轮就切不出同样的单元。

旧行为（段落 / 列表项）保留为 `--granularity para`，只在要兼容老台账时用：
它切得更细，但和 revise 的模块对不上，改出来的文本没法按小节拼回去。

### 8.2 拒绝发生在跑模型之前

改多个单元、超字符上限、传整段字符串——都在调用原 CLI 之前返回 `-1`。
一次候选 = `n_sample × cases` 次原 CLI 调用，先做廉价校验能省掉大部分无效开销。

### 8.3 `score` 只对 G1/G2/G4 负责

设计文档要求 **G5 无 holdout 时为 `blocked`，候选只能 `undecided`**。
但 GEPA 需要可比较的连续分数；如果 `blocked` 让分数恒为 0，搜索立刻退化成随机游走。

所以拆成两个东西：

- `score`（返回给 GEPA）：目标单元严格通过率 − G1/G2/G4 的惩罚 + 省字符微奖励
- `info["verdict"]`（返回给人）：五道闸门的完整结论，`accepted` 严格要求五道全过

**`score` 只用于搜索排序，不能作为"接受"依据。** 这句话同时写在 `evaluator.py` 的注释和 ASI 文本里。

---

## 9. GEPA 补不了的三件事（仍需你写）

1. **诊断四选一**：规则缺失 / 太模糊 / 被别处覆盖 / 根本不是 skill 的问题。
   GEPA 只会"根据失败重写"，它没有"这轮不改"的选项。第 4 项安全阀必须在外层实现。
2. **编辑动作优先级**：`MERGE/DELETE > REWRITE > ADD`。GEPA 的变异是文本替换，不区分这四种。
3. **人工确认翻转**：`skill-iteration-scoring.md` §8 说得很清楚——n<5 时自动化只负责筛选。
   本模块把 `evidence` 引文放进 ASI 和 `info`，就是给这一步留的入口。

---

## 10. 已验证 / 未验证

**已验证（不依赖 gepa）**

- **接到原链路**：`RepoCliRunner` 调 `dist/cli.js` 跑通一轮，读回 `iteration-1/<case>/with_skill/grading.json`（用仓库自带的 `eval/.build/e2e/mock-server.mjs`，本地零成本）
- **从真实产物出台账**：`ledger --runs` 读到 30 条带 label+refs 的断言，推出 20 个单元，未定位 0
- **口径同源**：全局分直接取 `benchmark.json` 的 `with_skill.pass_rate.mean`（按用例等权），
  断言加权只作参考值同时打印；没读到时明确标注来源不是仓库口径
- **端到端候选评测**：`build_baseline_from(产物)` → `SkillEvaluator` → `RepoCliRunner` → 新 grading → 分数与闸门
- 只读 `with_skill`，`without_skill` 不会混进来拉低分数（有单测）
- 一个任意目录名的 skill 都能被 `scan` / `ledger` / `selftest` 跑通（不依赖任何预置配置）
- 一次传 3 个 skill（含嵌套两层、frontmatter 带 name、没有 SKILL.md 的坏目录）：命名正确、配置互不覆盖、坏的那条只影响自己
- 三种给法（`--skill` 重复 / `--skills` 逗号 / `--skills-root`）合并后自动去重
- 原文替换后**逐字节一致**；单单元改动被接受、两单元同改被拒、超预算被拒、整段字符串被拒
- `evidence` 三分类；invalid 不计入失败；G2 守卫下降 → fail；G4 超预算 → fail；G5 无 holdout → blocked 且 `accepted=False`
- **optimize 的单元与 revise 的模块逐字节对齐**：同一 `(file, section)` 下 `block.text == Module.body`，
  同一份 `new_body` 两边拼出的文件完全相同；标题行不在块里，候选改标题被 `_heading_guard` 拦下
- **`revise` 能吃 `run-judge` 的原始产物**：`_attach_outcomes` 按 `label` 与 `text` 双键回填。
  之前只认 `label`，而 `run-judge` 写的 `grading.json` 没有 `label` 字段，于是任何产物都归因不到小节，
  `revise` 一律 `noop`（"没有落到任何已声明小节的失败断言"）。现在补了 `_norm_text(text)` 归一化回填，
  同一份产物从 `noop` 变为命中 `SKILL.md › 2. 先检查输入`，实跑产出 `v1` 副本
- 84 个单测 + 8 项自检全过

**未验证（环境不具备）**

- `gepa` 未安装，`optimize_anything` 的真实签名按官方文档写，用 `inspect.signature` 做参数过滤兜版本差异，**但没有实跑过**
- `reflection_lm` 用本地 qwen 是否可行，未验证

---

## 11. 已知限制

- **默认只改 SKILL.md**。`references/*.md` 要一起改，加 `--include-references`；单元数会明显变多。
- **单元粒度默认是标题小节**（`--granularity section`），一个 `##`/`###` 一节。
  退回 `--granularity para` 才是段落 / 列表项：一个列表项一块，三条短列表项会切成三块。
  `--min-chars` 控制多短算噪音。
- **父小节包含子小节**。`## 判断顺序` 的块区间会一直延伸到下一个 `##`，中间夹着 `### 例外`。
  这跟 revise 的处理一致（父模块吞掉子模块），所以改父节时要连子节一起保住——
  标题行由 `headings_of` 守住，正文里的子节内容得靠人看。
- **清单型 skill 的单元数现在跟小节数走**。以前按段落切，长清单型 skill（`workshop-facilitation`
  213 块、`teaching-format-design` 82 块）会把清单淹没；按小节切后单元数回到「小节数量级」。
  `scan` 默认仍按小节汇总（`--full` 才逐块），`目录 / 更新日志` 类小节整体跳过。
- **结构模式的单元没有断言归属**，只能当"待填充物清单"用。
- **批量只做"读 + 台账"**。`batch` 不会替你跑 optimize——每个 skill 该改哪个单元、用哪个 case 包，得人来定。
- **`optimize` 不覆盖原 skill**。`--out` 只会写一份副本（目录已存在就报错，不覆盖、不删旧版），
  原文件要不要换由人决定。不给 `--out` 时它只把 `new_text` 打到 stdout，而且截断在 4000 字，
  长单元要看全得加 `--out`。
- **`case_id` 带 `eval-` 前缀**。原 CLI 用 `<eval-slug>` 命名目录（如 `eval-vague-goal-review`），台账里会照抄；归因靠 `label`，不受影响。
