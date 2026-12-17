# agent-skills-eval（项目扩展版）

面向 [Agent Skills](https://agentskills.io) 的评测与迭代工具链：

> **写一份手写 case → 判分 → 归因到模块 → 改写一个小节 → 再判分 → 对比**

上游是 [darkrishabh/agent-skills-eval](https://github.com/darkrishabh/agent-skills-eval)（TypeScript SDK + CLI）。
本仓库在它之上补齐了真实业务场景需要的环节：

- **一 skill 一题的手写 case 评测包**：评测包放在 `eval/cases/`，题面、断言、条款出处都由人维护
- **已有答卷的回放判分**：`eval/run-judge.mjs`，target 侧回放本地答卷，只调用一次 judge
- **断言级归因贯通**：`label` / `refs`（文件 › 小节 › 原文引句）从 `case.yaml` 一路带到 `grading.json` 与报告
- **本机 / 云端多端点模型配置**：`models` × `endpoints` × `local/cloud` 双后端，默认云端，本机必须显式开
- **按标题模块改写 SKILL.md**：`part4/`，默认 `revise`（读判分 → 改一个小节 → 写副本，不判分）
- **可视化工作台**：`eval_demo/`，把「答卷 → 判分 → 归因 → 改写 → 对比」做成可点击的页面
- **本地模型自检**：`local-llm/`，Ollama / LM Studio 的 Modelfile、选型与 8 项自检脚本

> **唯一原则：判分只有一份实现**（`src/grade.ts`，入口 `dist/cli.js`）。
> 上层工具（`eval/run-judge.mjs`、`part4/`）只复用它的判分逻辑、只读它落盘的产物，
> 不另写一套 target/judge —— 否则分数漂移、优化前后不可比。

---

## 目录

- [完整流程](#完整流程)
- [目录地图](#目录地图)
- [快速开始](#快速开始)
  - [环境准备](#环境准备)
  - [路径 A：标准模式（skill 自带 evals.json）](#路径-a标准模式skill-自带-evalsevaljson)
  - [路径 B：手写 case 模式（一 skill 一题）](#路径-b手写-case-模式一-skill-一题)
  - [路径 C：云端与多端点配置](#路径-c云端与多端点配置)
  - [路径 D：本地模型（零 API 费用）](#路径-d本地模型零-api-费用)
  - [路径 E：改写 SKILL.md（part4 revise）](#路径-e改写-skillmdpart4-revise)
  - [路径 F：可视化工作台（eval_demo）](#路径-f可视化工作台eval_demo)
- [case.yaml 规范](#caseyaml-规范)
- [产物与归因](#产物与归因)
- [配置参考](#配置参考)
- [命令速查](#命令速查)
- [验证状态与已知边界](#验证状态与已知边界)
- [常见问题](#常见问题)
- [上游与许可](#上游与许可)

---

## 完整流程

```text
                  ┌────────────────────────────────────────────┐
                  │ ① 准备                                      │
                  │   skill 目录：SKILL.md + references/…       │
                  │   case 文件：eval/cases/<name>_case/case.yaml │
                  └───────────────────┬────────────────────────┘
                                      │ ② 在网页模型 / 人工处做题
                                      ▼
                         eval/answers/<case-id>.md
                                      │ ③ 预检 → 判分（只调 judge）
                                      ▼
            node eval/run-judge.mjs --check-only / --outputs eval/answers
                                      │
                                      ▼
        <workspace>/iteration-N/<case>/with_skill/grading.json
                  每条断言自带 label + refs（文件 › 小节 › 引句）
                                      │ ④ 归因 → 改写（零判分、一次模型调用）
                                      ▼
          python3 -m gepa_opt.cli diagnose --runs <ws>
          python3 -m gepa_opt.cli revise   --from <ws> --out <skill>-v2
                                      │
                                      ▼
                     <skill>-v2/（只改失败最多的小节，原件不动）
                                      │ ⑤ 复评
                                      └──▶ 给新版本写新答卷 → 再判分 → 对比
```

链路中每一步都留有落盘产物：`iteration-N/` 是轮次，`grading.json` 是断言明细，
`config/<skill>/revisions/` 是改写记录。想回滚就保留上一轮副本，想对比就选两轮同口径的产物。

---

## 目录地图

```text
.
├── src/                           # TypeScript SDK 与 CLI 源码（上游 + 本项目扩展）
│   ├── cli.ts                     #   命令行入口
│   ├── grade.ts                   #   唯一的判分实现（断言 → passed/evidence）
│   ├── run-eval.ts                #   单轮评测：拼 system message、调 target、调 judge
│   ├── evaluate-skills.ts         #   多 skill 发现与调度
│   ├── eval-pack.ts               #   读取 case.yaml（静态手写题）
│   ├── packed-eval.ts             #   单 skill + eval-pack 的 staging 与执行
│   ├── assertion-meta.ts          #   label/refs 解析、格式化为「文件 › 小节」
│   ├── model-config.ts            #   模型引用 → 端点连接解析（endpoints/models）
│   ├── config.ts                  #   YAML 配置解析
│   ├── openai-compatible-provider.ts
│   ├── artifacts.ts / report.ts / console-reporter.ts / jsonl-reporter.ts
│   ├── skill.ts / discover.ts / fs-utils.ts / types.ts
│   └── agent-runtime.ts           #   实验性原生运行时骨架
├── dist/                          # 构建产物（npm run build）
├── test/                          # Node 内置 test runner 用例
├── eval/                          # 手写 case 评测链路
│   ├── cases/                     #   <skill>_case/case.yaml（题面 + 断言 + refs）
│   ├── answers/                   #   答卷：<case-id>.md / 子目录 / outputs.json
│   ├── shared/judge-prompt.md     #   judge 判分提示词（可 --grading-prompt 覆盖）
│   ├── run-judge.mjs              #   回放答卷 + judge 判分 + 产物生成
│   ├── new_pack.py                #   由 skill 生成 / 复用 case 骨架
│   └── extract_text.py            #   把 md/pdf/docx/xlsx… 转成纯文本
├── part4/                         # Skill 自迭代模块（Python）
│   ├── gepa_opt/                  #   revise / ledger / diagnose / optimize / selftest
│   ├── tools/export-assertions.mjs
│   ├── config/                    #   <skill>/units.yaml、revisions/、runs/
│   └── tests/                     #   test_pipeline.py + test_revise.py
├── eval_demo/                     # Web 工作台（Node 内置模块，零依赖）
│   ├── server.mjs                 #   HTTP + REST + SSE
│   ├── lib/                       #   pipeline / catalog / skills-store / units / settings
│   ├── public/                    #   单页前端（hash 路由）
│   ├── skills/                    #   拖入的技能副本 + registry.json
│   └── .state/                    #   答卷、有效包、绑定、运行产物、改写副本
├── local-llm/                     # 本地模型（Ollama / LM Studio）方案
│   ├── Modelfile.target / Modelfile.judge
│   ├── check.mjs                  #   8 项自检
│   ├── setup-ollama.sh
│   └── README.md / VERIFICATION.md
├── examples/                      # 示例 skill 与 eval-pack
├── agent-skills-eval.cloud.yaml   # 纯云端多供应商配置
├── agent-skills-eval.multi.yaml   # 双后端（local / cloud）配置
├── agent-skills-eval.local.yaml   # 本机 Ollama 配置
├── agent-skills-eval.lmstudio.yaml# 本机 LM Studio 配置
├── grade-existing.mjs             # 旧入口：直接用 outputs.json 判分
└── package.json
```

---

## 快速开始

### 环境准备

- **Node.js ≥ 18**（`package.json` 的 `engines`）
- **Python 3**：`part4` 和 `eval/new_pack.py` 需要；`pyyaml` 用于读 `case.yaml`
  （`eval_demo` 导入 `.xlsx` 还建议装 `openpyxl`）
- 至少一个 OpenAI 兼容端点：云端 API key，或本机 Ollama / LM Studio

```bash
npm ci            # 或 npm install
npm run build     # tsc → dist/
npm test          # 构建 + node --test test/*.test.mjs
```

### 路径 A：标准模式（skill 自带 evals.json）

适用于已经按 agentskills.io 规范写了 `evals/evals.json` 的 skill：

```bash
node dist/cli.js ./skills \
  --target deepseek-chat \
  --judge deepseek-chat \
  --baseline \
  --strict
```

产物落在工作区：

```text
agent-skills-workspace/
└── iteration-1/
    ├── meta.json              # 本轮元数据（模型、配置等）
    ├── benchmark.json         # with_skill / without_skill 的 pass_rate 汇总
    ├── <eval-slug>/
    │   ├── with_skill/        # 输出、grading.json、timing.json、prompts.json
    │   └── without_skill/     # --baseline 时的基线对照
    └── report/
        └── index.html         # 静态 HTML 报告
```

`target` / `judge` 也可直接写成配置里的模型别名（见[配置参考](#配置参考)）。
未传 `--config` 时使用内置云端默认（DeepSeek），不会静默落到 localhost。

### 路径 B：手写 case 模式（一 skill 一题）

适用于真实业务 skill：**一次任务产出一张答卷，题面与断言由人维护**，不让模型出题。
这也是 `part4` 归因、`eval_demo` 工作台使用的格式。

```bash
# 1) 生成 case 骨架（默认 dry-run，加 --apply 才落盘；同名已存在则复用，不覆盖）
python3 eval/new_pack.py "/path/to/skill-dir" --apply
#    → eval/cases/<skill-name>_case/case.yaml
#    同时预填该 skill 的全部标题小节到 skill_sections

# 2) 编辑 case.yaml：写 prompt、assertions、refs（见下一节规范）

# 3) 把答卷放到 eval/answers/<case-id>.md
#    文件名 = case.yaml 里 static_cases[].id

# 4) 预检（不调模型）：检查断言、配置、答卷是否齐备
node eval/run-judge.mjs \
  --skill "/path/to/skill-dir" \
  --pack eval/cases/<skill-name>_case \
  --outputs eval/answers \
  --check-only

# 5) 判分（只调 judge 一次；target 侧回放本地答卷）
node eval/run-judge.mjs \
  --skill "/path/to/skill-dir" \
  --pack eval/cases/<skill-name>_case \
  --outputs eval/answers \
  --judge-model <judge-model> \
  --base-url <endpoint-url>
```

常用参数：

| 参数 | 说明 |
|---|---|
| `--skill <dir>` | 被测 skill 目录（含 `SKILL.md`） |
| `--pack <dir>` | eval 包目录（含 `case.yaml`），即 `eval/cases/<name>_case` |
| `--outputs <dir\|json>` | 答卷目录（`<case-id>.md/.txt/.json` 或 `<case-id>/` 子目录），或 `outputs.json` 清单 |
| `--workspace <dir>` | 产物目录，默认 `eval/runs` |
| `--judge-model <name>` | judge 模型，默认 `qwen2.5:7b`（本机 Ollama） |
| `--base-url <url>` | judge 端点，默认 `http://localhost:11434/v1`（可用 `OPENAI_BASE_URL`） |
| `--api-key-env <name>` | key 所在环境变量，默认 `OPENAI_API_KEY` |
| `--grading-prompt <file>` | 自定义判分提示词 |
| `--max-output-chars <n>` | 答卷字符上限，默认 12000，超出报错（`--force` 可强行继续） |
| `--token-budget <n>` | 估算 token 告警线，默认 6000 |
| `--check-only` | 只做配对与规范性预检，不判分 |
| `--force` | 忽略预检 error 继续跑 |
| `--concurrency <n>` | 并发数，默认 1 |

产物结构同标准模式；每条断言的 `assertion_results[]` 会带上 `label` 与 `refs`（文件 › 小节），
这是后续归因与改写的原始数据。

> **预算提醒**：judge 的输入是「断言 + 题面 + 答卷」。默认 `--token-budget 6000`
> 的前提决定了单题能装多少断言、答卷能写多长。断言多、答卷长时要么压断言，要么调高预算并同步确认模型上下文。

### 路径 C：云端与多端点配置

四份现成配置，按需选用：

| 配置文件 | 用途 | 默认行为 |
|---|---|---|
| `agent-skills-eval.cloud.yaml` | 纯云端，多家供应商（DeepSeek / 通义 / Kimi / 智谱 / OpenAI / OpenRouter） | 全部走 API |
| `agent-skills-eval.multi.yaml` | 双后端：每个模型都有 `local` 与 `cloud` 两路 | 默认 `cloud`；`--target-backend local` 才走本机 |
| `agent-skills-eval.local.yaml` | 本机 Ollama（`qwen2.5-7b-16k`，`localhost:11434/v1`） | `concurrency: 1`，串行省内存 |
| `agent-skills-eval.lmstudio.yaml` | 本机 LM Studio（`localhost:1234/v1`） | 需按 `/v1/models` 实际 ID 填模型 |

```bash
# 云端（按配置需要导出对应 key：DEEPSEEK_API_KEY / DASHSCOPE_API_KEY / ...）
export DASHSCOPE_API_KEY=sk-xxx DEEPSEEK_API_KEY=sk-xxx
node dist/cli.js --config agent-skills-eval.cloud.yaml
# 或 npm run eval:cloud

# 双后端：默认云端；临时让 target 走本机
node dist/cli.js --config agent-skills-eval.multi.yaml --target-backend local
# 或只切 judge 的连接端点（不换模型）
node dist/cli.js --config agent-skills-eval.multi.yaml --judge-endpoint local

# 本机
export OLLAMA_API_KEY=ollama
node dist/cli.js --config agent-skills-eval.local.yaml
# 或 npm run eval:local
```

启动时（pretty 模式）stderr 会打印实际使用的配置和两端连接，例如：

```text
config: /abs/path/agent-skills-eval.multi.yaml
target: qwen-plus → dashscope @ https://dashscope.aliyuncs.com/compatible-mode/v1 (cloud, key)
judge:  deepseek-chat → deepseek @ https://api.deepseek.com/v1 (cloud, key)
```

**解析优先级（高 → 低）**：

1. CLI 覆盖：`--base-url` / `--api-key-env` / `--target-endpoint` / `--judge-endpoint` / `--target-backend` / `--judge-backend`
2. 环境变量：`<ENDPOINT>_BASE_URL` / `<ENDPOINT>_API_KEY`
3. `models.<key>.<backend>` 内联字段
4. `models.<key>` 顶层字段
5. `endpoints.<name>`
6. 顶层 `baseUrl` / `apiKeyEnv`
7. 环境变量 `OPENAI_BASE_URL` / `OPENAI_API_KEY`
8. 内置云端默认（DeepSeek）

设计约束：

- `endpoints.<name>.apiKeyEnv: null` 表示**该端点免鉴权**（本机 Ollama / LM Studio），不会被顶层 `apiKeyEnv` 覆盖
- 本机 host（`localhost` / `127.0.0.1` / `.local`）允许无 key；远端端点缺 key 在解析阶段就报错
- 选到未配置的 backend **直接报错，不回退** —— 静默回退会用错模型跑完整轮
- 默认一律走云端；本机必须显式指定，避免残留的 `OPENAI_BASE_URL` 把整轮静默切到 7B

### 路径 D：本地模型（零 API 费用）

完整选型与踩坑见 [`local-llm/README.md`](local-llm/README.md)，核心步骤：

```bash
# 1) 安装并启动 Ollama
brew install ollama
brew services start ollama

# 2) 拉模型（16GB 内存建议先 7B：qwen2.5:7b-instruct）
ollama pull qwen2.5:7b-instruct

# 3) 派生 16k 上下文模型（默认 4096 会静默截断 SKILL.md）
cd local-llm
ollama create qwen2.5-7b-16k -f Modelfile.target
# 需要用 14B 当 judge 时：
# ollama pull qwen2.5:14b-instruct
# ollama create qwen2.5-14b-16k -f Modelfile.judge

# 4) 设环境变量并自检（8 项：服务、模型、JSON、上下文窗口）
export OLLAMA_API_KEY=ollama
export OLLAMA_MAX_LOADED_MODELS=1
node local-llm/check.mjs

# 5) 跑评估
node dist/cli.js --config agent-skills-eval.local.yaml
```

用 LM Studio 时，在 Developer 面板启动服务（`http://localhost:1234/v1`），把 `/v1/models` 返回的
完整模型 ID（含量化后缀）填进 `agent-skills-eval.lmstudio.yaml`，设置 `OPENAI_API_KEY=lm-studio`（任意值）。

### 路径 E：改写 SKILL.md（part4 revise）

`part4` 接在主流程之后，**默认走 `revise`：只读判分、只改一个小节、只写副本，不跑 target/judge**。
完整说明见 [`part4/README.md`](part4/README.md)。

```bash
cd part4

# 1) 归因：看哪个小节吃得失败断言最多
python3 -m gepa_opt.cli diagnose --skill <skill-dir> --runs <workspace>

# 2) 先看改写提示词（不调模型、不落盘）
python3 -m gepa_opt.cli revise \
  --skill <skill-dir> \
  --pack eval/cases/<name>_case \
  --from <workspace> \
  --dry-run

# 3) 真改写（一次 reflection 调用；结果写到副本目录）
python3 -m gepa_opt.cli revise \
  --skill <skill-dir> \
  --pack eval/cases/<name>_case \
  --from <workspace> \
  --out <skill-dir>-v2 \
  --reflection qwen2.5:7b \
  --reflection-base-url http://localhost:11434/v1
```

关键规则：

- 改写单元 = `case.yaml` 中 `skill_sections` 声明的**最小标题小节**（跨 `SKILL.md` 与 `references/*.md`，不只看 `SKILL.md`）
- 一轮只改失败断言最多的那**一个**小节；标题行是骨架，一个字不许改
- 落盘前自检：标题不变、边界不变、单处 diff、字符预算（默认 `--budget-chars 300`）、代码围栏成对
- 原件不动，输出到 `<skill>-v2/`（或 `--out`）；改写记录写到 `part4/config/<skill>/revisions/`
- 改完是否更好要下一轮手写答卷 + 主流程判分确认；`revise` 本身不判分

其他子命令：

```bash
python3 -m gepa_opt.cli scan     --skill <skill-dir> [--full] [--include-references]
python3 -m gepa_opt.cli ledger   --skill <skill-dir> --runs <workspace> --pack <pack> --apply
python3 -m gepa_opt.cli batch    --skills-root <dir> --json --apply
python3 -m gepa_opt.cli selftest --skill <skill-dir>
# 可选（需安装 gepa、并接一个能程序化调用的 target）：GEPA 自动搜索
python3 -m gepa_opt.cli optimize --skill <skill-dir> --pack <pack> --from <workspace> ...
```

### 路径 F：可视化工作台（eval_demo）

```bash
cd eval_demo
node server.mjs                 # 默认 http://127.0.0.1:4321
PORT=4401 node server.mjs       # 换端口
```

依赖：仓库根目录已 `npm run build`；Python 能运行 `part4`（`python3 -m gepa_opt.cli --help`），
最好装有 `pyyaml` 与 `openpyxl`；判分/改写端点可用（默认 `localhost:11434/v1` + `qwen2.5:7b-instruct`）。
可用 `EVAL_PYTHON=/path/to/python3` 指定解释器，`EVAL_WORKSPACE` 指定工作区；
API key 放 `eval_demo/.env`（不写进命令行）。

页面与动作：

| 页面 | hash | 做什么 |
|---|---|---|
| 总览 | `#/` | 各技能最近一轮断言通过情况、阶段 |
| 答卷 | `#/s/:slug?tab=answers` | 读题面/断言、写或拖入答卷、判分 |
| 归因与改写 | `#/s/:slug?tab=revise` | 合成有效包、绑定小节、预览提示词、改写 |
| 对比 | `#/s/:slug?tab=compare` | 两轮 Δ、逐条翻转、accept/reject 结论 |
| 可编辑单元 | `#/s/:slug?tab=units` | 只读单元清单 |

要点：

- 支持拖入 skill 文件夹（含 `SKILL.md`）和答卷文件/文件夹；导入 skill 会自动在 `eval/cases/<name>_case/` 生成 case 骨架
- 答卷支持 `.md/.txt/.csv/.pdf/.docx/.doc/.rtf/.html/.xlsx`，由 `eval/extract_text.py` 抽正文
- 断言**只来自 `case.yaml`**，不读 skill 自带的 `evals/evals.json`
- 数据落在 `eval_demo/.state/`（答卷、有效包、绑定、运行产物、改写副本），可整体删除重建

详细路由与接口见 [`eval_demo/README.md`](eval_demo/README.md)。

---

## case.yaml 规范

一份 case = 一个 skill 的一次任务 = 一张答卷 + 多条断言。

```yaml
skill: course-architecture-design        # 被测 skill（SKILL.md 的 name）

static_cases:
  - id: course-architecture-design-case  # 答卷名（= eval/answers/<id>.md）；小写+数字+短横线，不能有下划线
    name: 基础评测

    skill_sections:                      # revise 的候选模块清单（全量，跨文件）
      - "SKILL.md › 课程架构设计"
      - "references/goal-judgments.md › 表达与证据"

    prompt: |                            # 题面：用户会原样说出口的那句话
      ……

    expected_output: |                   # 仅供人读，判分不读
      ……

    assertions:                          # 判分标准只有这里
      - label: 保留原编号与顺序
        text: "各模块正文保留学习目标中的原编号与原顺序，无增删模块、无重排"
        refs:                            # 归因用：文件 › 小节 › 原文引句
          - file: SKILL.md
            section: 课程架构设计
            quote: "模块编号与顺序沿用上游，不重新编号"
```

约定：

- `assertions` 也可写成纯字符串数组；写成对象数组时 `text` 是判分文本，`label` / `refs` 只做归因，不进入 judge 输入
- `refs[].file` 相对 skill 根目录；`refs[].section` 是标题文本（不含 `#`），对应 `skill_sections` 里 `›` 右侧
- `refs[].quote` 必须是该小节正文里**逐字可找到**的原句（不存行号，改写后行号会漂）
- 断言必须自包含：judge 只看题面 + 断言 + 答卷，不要写「根据上文」这类无法定位的指代
- 一份 `case.yaml` 可以有多条 `static_cases`，但本项目默认「一 skill 一题」

---

## 产物与归因

单 skill：

```text
<workspace>/iteration-N/
├── meta.json
├── benchmark.json
├── <eval-slug>/
│   ├── with_skill/
│   │   ├── grading.json          # assertion_results[]：text / passed / evidence / label / refs
│   │   ├── timing.json
│   │   ├── prompts.json
│   │   └── outputs/
│   └── without_skill/            # 仅 --baseline 时存在
└── report/index.html
```

多 skill 时多一层 `<skill-slug>/`：

```text
<workspace>/iteration-N/<skill-slug>/<eval-slug>/with_skill/grading.json
```

`grading.json` 中的关键字段：

- `assertion_results[]`：每条 `{text, passed, evidence}`，手写 case 模式额外带 `label` 与 `refs`
- `summary`：`{passed, failed, total, pass_rate}`
- `evidence` 为 judge 给出的原文引用或 `judge omitted this assertion result` 等说明

归因的传递路径：`case.yaml` → `eval-pack.ts`（`assertion-meta.ts` 解析 `label/refs`）→
`run-eval.ts` → `grade.ts` → `grading.json` → `report.ts` / `console-reporter.ts`。
渲染时同一 `(file, section)` 的多条 refs 会合并显示为 `… ×N`，避免刷屏。

**口径说明**：`benchmark.json` 的 `with_skill.pass_rate.mean` 按用例等权（每个 run 先取 `summary.pass_rate`，再对 run 求均值），
这是仓库统一口径；`part4` 的 `diagnose` 全局分直接读它，需要与报告对账时以它为准。

---

## 配置参考

YAML 配置支持以下字段（CLI 参数优先）：

| 字段 | 说明 |
|---|---|
| `root` | 扫描 `SKILL.md` 的根目录；也可用位置参数 |
| `workspace` | 产物目录 |
| `baseline` | 是否同时跑 `without_skill` 对照 |
| `target` / `judge` | 模型引用：裸模型 id，或 `models` 中的键 |
| `endpoints.<name>` | 命名端点：`baseUrl` / `apiKeyEnv`（可为 `null`）/ `headers` / `timeoutMs` / `retry` |
| `models.<key>` | 命名模型：顶层字段 + `local` / `cloud` 两块 + `default: local\|cloud` + `params` |
| `baseUrl` / `apiKeyEnv` | 顶层默认连接（兼容旧配置） |
| `include` / `exclude` | 按路径 glob 筛选要跑的 skill |
| `evalIds` | 只跑指定 eval id（CLI 可重复 `--eval-id`） |
| `concurrency` | 并发用例数（默认 4；本机建议 1） |
| `strict` | 按 agentskills.io 规范校验 `SKILL.md` |
| `layout` | `iteration`（默认，`iteration-N/`）或 `flat` |
| `report` | `true/false` 或 `{enabled, title, output}` |
| `logging` | `format: pretty\|jsonl\|silent`、`verbose`、`color`、`snippetLength`、`file` |
| `targetParams` / `judgeParams` | 传给模型的推理参数（如 `temperature: 0`） |
| `gradingPrompt` / `gradingPromptFile` | 自定义判分提示词 |
| `evalPack` | eval 包目录（单 skill 模式） |

单 skill 模式（根目录直接含 `SKILL.md`）必须提供 `--eval-pack`；多 skill 模式使用各自的 `evals/evals.json`。
两者混用会直接报错并给出修正提示。

---

## 命令速查

| 命令 | 作用 |
|---|---|
| `node dist/cli.js [root] --config <yaml>` | 主评测入口（target + judge） |
| `node dist/cli.js <skill> --eval-pack <pack> ...` | 单 skill + 手写 case 的打包评测 |
| `node eval/run-judge.mjs --skill <dir> --pack <dir> --outputs <dir\|json>` | 回放答卷，只调 judge |
| `python3 eval/new_pack.py <skill-dir> [--apply]` | 生成/复用 `eval/cases/<name>_case/case.yaml` |
| `python3 eval/extract_text.py <file>` | 文档转纯文本（工作台导入用） |
| `node eval/run-judge.mjs ... --check-only` | 预检配对、断言、预算，不调模型 |
| `python3 -m gepa_opt.cli revise ...`（在 `part4/`） | 读判分 → 改一个小节 → 写副本 |
| `python3 -m gepa_opt.cli diagnose --skill <dir> --runs <ws>` | 按单元汇总失败，不调模型 |
| `python3 -m gepa_opt.cli ledger / scan / batch / selftest` | 台账、单元扫描、批量索引、离线自检 |
| `python3 -m gepa_opt.cli optimize ...`（可选） | GEPA 自动搜索（需 `gepa` 与可调用的 target） |
| `node local-llm/check.mjs` | 本地模型 8 项自检 |
| `node eval_demo/server.mjs` | 启动可视化工作台 |
| `node grade-existing.mjs --skill <dir> --outputs outputs.json --judge-model <m>` | 旧入口：直接判已有输出（可选用 `run-judge.mjs` 替代） |

---

## 验证状态与已知边界

**已验证（有实跑记录）**

- `npm run build` / `npm test`：配置解析、模型 endpoints/models 解析、断言归因、打包评测、skill 发现等用例
- `eval/run-judge.mjs`：手写 case 预检、mock judge 端到端产出 `grading.json` / `benchmark.json` / HTML 报告
- 归因链路：`grading.json` 每条断言带 `label` / `refs`，报告按「文件 › 小节」显示并折叠 `×N`
- `part4 revise`：真实 + 合成 skill 端到端跑通（多文件、最小标题层级、副本改写、原件字节不变、diff 仅一处、自检拒绝不合格输出）
- `eval_demo`：答卷/导入/判分/归因/改写/对比路由与接口，SSE 事件序列完整
- `local-llm/check.mjs`：8 项自检（桩服务下 8/8）
- 云端/多端点配置：各 yaml 中每个模型逐条 resolve 输出正确，`--target-backend local` 等切换生效

**未验证 / 环境不具备**

- 真实 GEPA `optimize`：`gepa` 未安装，`optimize_anything` 真实签名未实跑；本地 qwen 作为 `reflection_lm` 未验证
- 真实 Ollama 全流程：本机模型实际改写质量、单轮耗时未做完整回归
- 真实业务 skill 的 judge 稳定性：受模型 JSON 合规能力与上下文长度影响大

**已知边界**

- **judge 是唯一一次模型调用**（回放模式）；judge 解析失败会 fail-closed（全部断言判 FAIL 并写明原因），
  看到 0% 通过率先看 `evidence` 是不是 `unparseable` / `401`，不要误判为 skill 质量差
- **单 case 无 holdout**：当前「一 skill 一题」，无法提供留出集；`optimize` 的 G5 闸门会恒为 blocked
- **跨轮可比性**：必须同 case、同 judge、同采样配置；历史产物若断言数不同不要直接对比
- **改写不等于改对**：`revise` 只负责提出并落盘候选副本，是否采用由下一轮判分决定
- **本机上下文**：默认 Ollama 4096 会静默截断 `SKILL.md`，务必用 Modelfile 派生 16k 模型
- **单份答卷上限**：`run-judge.mjs` 默认 `--max-output-chars 12000`，超限报错；调高前先确认模型上下文装得下
- **旧入口**：`grade-existing.mjs` 仍在，但新流程统一用 `eval/run-judge.mjs`，避免两套参数与行为分叉

---

## 常见问题

1. **报 `检测到单个 skill 目录…但没给 --eval-pack`**  
   根目录直接是 skill 时必须传 `--eval-pack <含 case.yaml 的目录>`；或者把 `root` 指向包含多个 skill 的上级目录。

2. **报告里全是 FAIL，`evidence` 写着 `judge returned unparseable response`**  
   judge 没连上或返回不是 JSON。先看 `evidence` 里的 HTTP 状态（401 = key 错），
   再检查 `--base-url` / `--judge-model`；本机模型优先选非 thinking 的 `qwen2.5` 系列。

3. **本机跑完分数异常低，检查输出发现缺了 SKILL.md 前半段**  
   Ollama 默认 `num_ctx=4096` 会截断。用 `local-llm/Modelfile.target` 执行 `ollama create` 派生 16k 版本，
   并跑 `node local-llm/check.mjs` 的第 4 项确认。

4. **`run-judge` 报 `缺少答卷`**  
   `--outputs` 目录下要有与 `static_cases[].id` 同名的文件；缺任何一题都会中止（除非 `--force`）。

5. **改完 skill 分数没动**  
   先看 `diagnose` 的单元表：失败集中在哪个小节；再确认 `refs` 的 `section` 是否真的是那个标题；
   `revise --dry-run` 会打印挑中的小节，确认不是改错了地方。

6. **`eval_demo` 启动后导入 Excel 报缺 `openpyxl`**  
   服务会自动探测装了包的 Python；也可显式指定：`EVAL_PYTHON=/path/to/python3 node server.mjs`。

7. **`config:` 横幅显示 `(no --config, built-in defaults)`**  
   CLI 不会自动发现 YAML，忘记 `--config` 就会走内置云端默认（DeepSeek）。看 stderr 第一行即可确认。

---

## 上游与许可

基于 [darkrishabh/agent-skills-eval](https://github.com/darkrishabh/agent-skills-eval)（MIT）。
原始 SDK 的 API、agentskills.io 兼容层与英文文档见上游仓库。
本仓库内的扩展（`eval/`、`part4/`、`eval_demo/`、`local-llm/`、多端点配置等）遵循同一 [MIT 许可](LICENSE)。
