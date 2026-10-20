# 判定标准写在哪：四种可自定义的位置

`agent-skills-eval` 的「判定标准」不是一个字段，而是四层。改之前先确认你要改的是哪一层。

| 层 | 位置 | 谁在执行 | 能否用 CLI | 粒度 |
|---|---|---|---|---|
| 1. 判卷立场 | `gradingPromptFile` / `--grading-prompt` | judge 模型 | ✅（本仓库已打通） | 整场 |
| 2. 通用规则 | `evals.json` → `defaults.assertions` | judge 模型 | ✅（本仓库已打通） | 跨用例 |
| 3. 单例规则 | `evals.json` → `evals[].assertions` | judge 模型 | ✅ 原生支持 | 单用例 |
| 4. 工具调用规则 | `evals[].tool_assertions` | 本地代码，零 LLM | ✅ 原生支持 | 单用例 |

## 1. 判卷立场（gradingPrompt）

内置的判卷开场白是英文的，固定「严格、无证据不给分、两次解析失败全判 FAIL」。想换成中文、想强调某个行业标准，就替换它：

```yaml
gradingPromptFile: ./benchmarks/judge-prompt.md   # 相对配置文件解析
# 或者直接写
gradingPrompt: |
  你是一位苛刻的答案质量审核员……
```

```bash
npx agent-skills-eval --config x.yaml --grading-prompt ./judge.md
```

三个必须知道的限制（都来自 `src/grade.ts:105-118`）：

- **只替换开场白，不替换协议。** 断言列表和模型输出仍由 runner 追加在后面，judge 仍必须返回 `{"assertion_results":[{text,passed,evidence}]}`。所以自定义 prompt 里**必须自己重述这个 JSON 格式**，否则解析失败 → 全部判 FAIL。
- **命中自定义分支后，`Output files:` 段不再注入**，retry 的「上次不是合法 JSON」提示也不再加。影响很小（runner 本来也没传 outputFiles），但要知道。
- **不能改断言的结构**：改不了权重、改不了「一条断言一个布尔」这个模型。

## 2. 通用规则（defaults.assertions）

跨用例的规则写一次，自动拼到每个用例自身断言前面：

```json
{
  "defaults": {
    "assertions": [
      "The answer is written in Simplified Chinese.",
      "The answer cites no URL, DOI, or reference number unless the prompt supplied one."
    ]
  },
  "evals": [ … ]
}
```

合并规则（`src/run-eval.ts` 的 `mergeAssertions`）：

- 顺序：先通用，后单例。
- 按文本去重，用例里重复写一遍不会被算两次。
- `expected_output` 只在用例**自身没有** `assertions` 时才被提升成一条断言，不会和通用规则冲突。
- **不能**在 `defaults` 里放 `tool_assertions`、`files`、`prompt`——只支持 `assertions` / `tools` / `target.params` / `judge.params`。

## 3. 单例规则（evals[].assertions）

原生能力，一条断言就是一条独立的评分项。写法有两种，等价：

```json
"assertions": ["The answer states the growth rate is 25%."]
"assertions": [{ "criterion": "The answer states the growth rate is 25%." }]
```

对象形式里 `text` / `value` / `criterion` 三个键都认（`src/skill.ts:287`），但**其余字段会被丢掉**——不能给断言加 id、权重、分类。要分类就自己写在文案里（`[factuality] …`），报告里会原样显示。

写断言的经验规则：

- 一条断言只测一件事，能一眼判真假。「回答质量高」这种判不了。
- 把可引用的锚点写进去：「点名 February」「包含数值 18」「恰好三条要点」。
- 否定式要写死范围：「不出现 URL」比「不编造引用」好判。

## 4. 工具调用规则（tool_assertions）

唯一不经过 LLM 的判定，读的是结构化 `tool_calls`，结果确定、可复现：

```json
"tool_assertions": [
  { "type": "tool-called", "name": "search" },
  { "type": "tool-arg-matches", "name": "search", "path": "query", "pattern": "^2024" },
  { "type": "tool-call-count", "max": 3 }
]
```

前提是 target 真的返回了 tool_calls。内置 provider 只做单轮 chat completion，**不执行工具**，声明了工具不等于调用成功。

## 通用 benchmark 的目录结构

`benchmarks/general-answer-quality/` 是一个可直接复用的样板：

```text
benchmarks/
├── judge-prompt.md                    # 判卷立场（整场共用）
└── general-answer-quality/
    ├── SKILL.md                       # 只为满足目录约定，正文写评分契约
    └── evals/evals.json               # defaults.assertions + 三个用例
agent-skills-eval.benchmark.yaml       # 把上面几样接起来
```

换模型对比时不动标准，只换 outputs：

```bash
OPENAI_API_KEY=x node grade-existing.mjs \
  --skill ./benchmarks/general-answer-quality \
  --outputs ./outputs-claude.json \
  --grading-prompt ./benchmarks/judge-prompt.md \
  --judge-model qwen2.5:14b-instruct \
  --base-url http://localhost:11434/v1
```

每次跑生成一个 `iteration-N/`，同一套标准、不同输出，报告可逐条对比。

## 这套机制做不到的事

- **没有权重**：`benchmark.json` 只给断言级 pass_rate 的均值和标准差，不能「第一条占 40 分」。
- **没有文本级确定性断言**：`must_contain` / `regex` / `max_words` 这类只能靠 judge 判（或者你自己写一个非 LLM 的 judge provider）。
- **judge 解析失败即全 FAIL**：`src/grade.ts:406` 重试一次仍失败就 fail-closed。小模型判卷要盯这条。
- **每用例只有一次判卷**：没有多次采样取一致性的机制，judge 抖动会直接体现在分数上。
