# 本地全链路验证报告

验证时间：2026-10-20
验证环境：macOS (arm64) / Node v22.22.2 / npm 10.9.7 / 21GB 可用磁盘
验证方式：本地 OpenAI 兼容桩服务（不联网、不下载、不安装），逐一跑通三个入口

---

## 结论

**代码本身能全线跑通，链路是通的。** 但「用真实 Ollama 跑你自己的 skill」还差两件事：
Ollama 没装，以及你的 skill 里没有 `evals/evals.json`（工具会静默跳过，0 个用例、退出码 0）。

| 检查项 | 结果 | 说明 |
|---|---|---|
| TypeScript 构建 `npm run build` | 通过 | `dist/` 68 个文件全部生成 |
| 单元测试 `npm test` | 37/38 通过 | 唯一失败是计时阈值，见「发现 2」 |
| CLI + `local.yaml`（baseline + 报告） | 通过 | 产出 iteration-1 全套 + 15KB HTML 报告 |
| CLI + `benchmark.yaml`（strict + 自定义立场） | 通过 | 3 用例 22 条断言全部解析成功 |
| `grade-existing.mjs`（只判卷，不调 target） | 通过 | 静态 provider + judge，22 条断言 |
| `local-llm/check.mjs` 自检脚本 | 8/8 通过 | 含 JSON 合规与上下文截断检测 |
| judge 不可达时的行为 | 通过 | 全部断言判 FAIL 并退出码 1（fail-closed 生效） |
| 真实 Ollama + 真实模型 | **未验证** | 本机未安装 ollama，见「待办 1」 |

---

## 验证方法

没有装 Ollama，但评估工具只要求「OpenAI 兼容端点」，所以用一个本地桩服务
（`/v1/models` + `/v1/chat/completions`，监听 11499）替代 Ollama，验证的是**工具链本身**：
请求构造、SKILL.md 注入、附件挂载、判卷解析、产物落盘、报告渲染。

命令与真实使用时完全一致，只把 `--base-url` 指到桩服务：

```bash
OLLAMA_API_KEY=ollama node dist/cli.js \
  --config agent-skills-eval.local.yaml \
  --base-url http://127.0.0.1:11499/v1 \
  --workspace /tmp/ase-smoke --no-color
```

桩服务对「判卷」请求返回逐条 JSON、对「执行」请求返回固定文本，因此
**报告中 100% 的通过率没有意义**，它只证明链路不丢数据、不报错、产物齐全。

---

## 逐项证据

### 构建与测试

```
dist/                      68 个文件（.js/.d.ts/.map）
tests 38 / pass 37 / fail 1
```

### 三个入口的产物

`local.yaml`（baseline + iteration 布局）产出：

```
iteration-1/benchmark.json
iteration-1/report/index.html            15,329 bytes
iteration-1/meta.json
iteration-1/eval-top-revenue-month/with_skill/{grading,timing,prompts}.json
iteration-1/eval-top-revenue-month/with_skill/outputs/{response,output}.txt
iteration-1/eval-top-revenue-month/without_skill/...    ← baseline 分支齐全
```

`benchmark.yaml`（`strict: true` + `gradingPromptFile`）产出：
3 个用例共 22 条断言全部被 judge JSON 覆盖，无一条走 fail-closed。

`grade-existing.mjs` 产出：22 条断言全部命中，`costUsd` 为 0（静态 provider 不发请求）。

### 真实故障注入

把桩服务关掉再跑一次 `grade-existing.mjs`：

```
evidence: judge returned unparseable response: fetch failed
summary  with_skill 0.0%  · 0.00s avg
```

**这正好验证了 README 里警告的失败模式**：judge 连不上 → 重试一次 → 全部断言 FAIL。
所以正式跑之前一定要先过 `check.mjs`，否则 0% 通过率会被误读成「skill 没用」。

---

## 发现

### 发现 1：`root` / `workspace` 相对**当前工作目录**，不是配置文件所在目录

`src/config.ts` 只对 `gradingPromptFile` 做了相对配置文件的解析，`root` 和 `workspace`
原样传给下游。所以：

- 在仓库根目录跑 `node dist/cli.js --config agent-skills-eval.local.yaml` → `./examples` 正确
- 在别的目录跑同一条命令 → `./examples` 解析错，扫不到 skill（且不报错）

规避：要么固定 `cd` 到仓库根，要么在配置里写绝对路径。

### 发现 2：唯一失败的测试是计时阈值，不是功能缺陷

```
not ok 28 - evaluateSkills runs eval cases in parallel under concurrency
  error: 'expected concurrent run to finish in <500ms, got 531ms'
  test/skills.test.mjs:430
```

- 单独跑 `node --test test/skills.test.mjs` → 22/22 全过
- 全量跑时 531ms / 533ms 两次都卡在 500ms 线上

原因是该用例的上限写得很紧：串行需 ~1200ms，并发 3 的理论值 ~400ms，阈值只留了 100ms 余量，
而 3 个用例落盘 grading/timing/prompts 还要额外几十毫秒。**并发逻辑本身是对的**
（531ms 远低于 1200ms 串行下限）。

建议把 `test/skills.test.mjs:431` 的 `500` 放宽到 `900`。未改动，等你确认。

### 发现 3：没有 `evals/evals.json` 的 skill 会被**静默丢弃**

`src/evaluate-skills.ts:162` 直接 `filter((ref) => ref.hasEvals)`，没有任何日志：

```bash
node dist/cli.js ~/.workbuddy/skills --base-url ... 
# → {"passed":0,"failed":0,"skills":[],"iteration":1}   退出码 0
```

你本地 8 个 skill（course-architecture-design、teaching-format-design 等）都没有
`evals/evals.json`，所以直接指过去会得到「0 个 skill、0 个失败」，看起来像跑成功了。

---

## 待办

### 待办 1：装 Ollama（你来跑）

已准备好 `local-llm/setup-ollama.sh`，默认只做检查、不下载任何东西：

```bash
./local-llm/setup-ollama.sh                 # 只检查现状
./local-llm/setup-ollama.sh --run           # 安装 + 拉 7B + 建 16k 变体
./local-llm/setup-ollama.sh --run --with-judge   # 再拉 14B 当 judge
```

脚本做四件事：装 ollama → 起服务 → `pull qwen2.5:7b-instruct` → `ollama create qwen2.5-7b-16k`
（固定 `num_ctx=16384`，否则 SKILL.md 会被静默截断）→ 跑 `check.mjs`。

注意：`brew install ollama` 在沙箱里会因 `/opt/homebrew/.git` 不可写而失败，
必须在真实终端里运行。

### 待办 2：给你的 skill 补 `evals/evals.json`

工具只认 agentskills.io 布局：

```
my-skill/
├── SKILL.md
└── evals/
    ├── evals.json
    └── files/          # 可选，用例的附件（CSV/文档），用例里用 files: ["x.csv"] 引用
```

`evals.json` 最小结构：

```json
{
  "skill_name": "my-skill",
  "defaults": { "assertions": ["跨用例都适用的通用规则"] },
  "evals": [
    {
      "id": "case-1",
      "name": "用例名",
      "prompt": "给模型的指令",
      "expected_output": "参考答案（省略 assertions 时会自动转成一条判卷断言）",
      "assertions": ["可验证的断言 1", "可验证的断言 2"],
      "files": ["input.csv"]
    }
  ]
}
```

断言是**判卷模型的评分标准**，必须写成可引用证据的客观描述（"输出包含 X"），
不能写"答得好"。参考 `benchmarks/general-answer-quality/evals/evals.json` 的写法。

### 待办 3：等你确认的两件事

1. `test/skills.test.mjs` 的计时阈值要不要放宽到 900ms
2. 先拿哪个 skill 做第一批用例（建议 `teaching-format-design` 或 `course-architecture-design`，
   验收标准相对明确）

---

## 本次未覆盖的部分

- 真实模型的输出质量、判卷准确度（桩服务不产生真实判断）
- Ollama 的吞吐与内存占用（M1 Pro 16GB 实测数据仍是 README 里的估算）
- `num_ctx` 是否真的生效（要真机拉模型才能验，`check.mjs` 第 4 项就是为此设计的）
