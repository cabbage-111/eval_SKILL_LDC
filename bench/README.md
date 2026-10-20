# bench/ — 一套标准，批量评多个 skill

回答三个常被卡住的问题：

| 问题 | 答案 |
|---|---|
| 能不能不要 `without_skill`？ | 能。`baseline: false` 时只跑 `with_skill`，目录和报告里都不会出现对照组。本脚本写死 `baseline: false`。 |
| 一定要 `evals/files/` 吗？ | 不要。唯一硬要求是 `evals/evals.json`；`files` 字段可省，没有附件照样评。 |
| skill 里没有 evals 怎么办？ | 工具要求**每个 skill 目录下**都有 `evals.json`，所以本脚本把共用题库"投影"进临时目录，原 skill 零改动。 |

## 快速开始

```bash
cd agent-skills-eval-main

# 1) 先干跑，看会发什么 prompt，不花钱
node bench/run-all.mjs --mode shared --prepare

# 2) 自检：mock 模型跑通全链路（分数无意义）
node bench/run-all.mjs --mode shared --mock

# 3) 真跑：本地 ollama 判卷（先确认 ollama serve 在跑）
export OPENAI_API_KEY=ollama
node bench/run-all.mjs --mode shared \
  --judge-model qwen2.5-14b-16k --base-url http://localhost:11434/v1

# 4) 只评已有答卷，不跑 target
node bench/run-all.mjs --mode shared \
  --outputs ./outputs.json --judge-model qwen2.5-14b-16k \
  --base-url http://localhost:11434/v1
```

产物在 `bench-runs/iteration-N/`：

```text
iteration-N/
├── <skill-slug>/
│   ├── meta.json
│   ├── benchmark.json
│   └── eval-<case-id>/with_skill/{grading.json,timing.json,prompts.json,outputs/response.txt}
├── report/index.html     ← 逐条断言 + 证据，可点开
├── summary.json          ← 跨 skill 汇总（本脚本加的）
└── summary.md            ← 同上，表格版
```

## 两种出题模式

**`--mode shared`（同一套题打所有 skill）**
`bench/cases.json` 的 `shared` 数组会挂给每个 skill。题目必须是与领域无关的横切探针（是否会追问、是否守格式、是否编数字），否则对不上号。
**它测的是"这个 skill 会不会把模型带偏成话痨/谄媚/乱编"，不是"这个 skill 专业不专业"。**

**`--mode per-skill`（每个 skill 自己的题）**
读 `cases.json` 的 `skills.<skill-name>`。没配题的 skill 会被跳过并在 stderr 列出——这是默认模式，也是真正有解释力的模式。

两者共用 `bench/rubric.json` 里的 4 条通用断言，判定立场来自 `benchmarks/judge-prompt.md`。

## 出题要点

- 一条断言只测一件事，能一眼判真假。`"回答质量高"` 判不了。
- 把锚点写进断言：点名哪个数字、必须包含几个要点、禁止出现什么。
- 想测"该不该追问"就写 `The answer asks for at least two missing pieces of information`。
- 断言的条数影响权重：`pass_rate` 是**断言加权**，写得多的用例占分更多。想让各用例等权就看 summary 里的"用例均分"。

## 已知坑

- **用例 `name` 写中文会退化成 `eval-1`**，因为目录名由 `name` slugify 得来。脚本已处理：只在 name 含 ASCII 时才传，否则用 `id` 当目录名。所以 `id` 请用英文短横线。
- **`--mock` 的分数恒为 100%**，它只验证链路（投影、注入、判分、落盘、报告），不能当结论。
- **judge 解析失败两次 = 全部 FAIL**（`grade.ts` fail-closed）。小模型判卷时看 `grading.json` 的 evidence 字段是不是 `judge returned unparseable response`。
- **没有权重**，也不能写 `must_contain` 这类确定性文本断言——文本级判断全交给 judge。
- 每次运行新建 `iteration-N`，不覆盖历史。想清理自己删 `bench-runs/`。
