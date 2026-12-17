# agent-skills-eval · 项目长期约定

## 评测只有一份实现

- 判分口径的唯一来源是 `src/grade.ts`，入口是 `dist/cli.js`。
- **不要在 `part4/` 之类的工具层另写 target/judge 调用**。曾经写过 `run-target.mjs`，
  结果是两套判分并存、分数不可比，被用户指出"没接上"。正确做法是起子进程调原 CLI。
- `eval/run-judge.mjs` 的 target 侧是 replay provider（按 prompt 回放固定答卷），
  **只能用于复盘，不能用于优化**——换 skill 分数不动。
- 原 CLI 在"有用例没过"时退出码就是 1。判断执行成败**只看产物有没有落地**，不看 returncode。

## 产物结构

```
<workspace>/iteration-N/<case-slug>/with_skill/grading.json          # 单 skill
<workspace>/iteration-N/<skill-slug>/<case-slug>/with_skill/grading.json  # 多 skill
```

- `grading.json` 的每条 `assertion_results` 带 `label` / `refs`（由 `src/grade.ts` 从
  `assertion_meta` 回填），**这就是归因的原始数据**，不必另外维护断言快照。
- 只读 `with_skill`；`without_skill` 是基线对照，混进来会拉低分且让 refs 串味。
- `iteration-N/<...>/benchmark.json` 里的 `with_skill.pass_rate.mean` 是仓库自己的口径，
  任何自算分数都应与它对得上。

## part4 的边界（2026-11 改向：只改稿，不判分）

用户的实际流程是**手写答卷 → 主流程判分 → 改 SKILL.md**。据此定死：

- **part4 不跑 target、不跑 judge**。用户答卷是手写的，part4 用模型代答等于绕开人工环节，
  判出来的分数不是用户流程的分数。曾经实现的 `optimize`（调 `dist/cli.js`）保留但**不适用**。
- part4 只做「读主流程 grading.json → 定位失败段落 → reflection 改写 → 落盘」。
  全程一次模型调用，判分 0 次，所以不存在与主流程判分重复的问题。
- **落盘到副本目录**（如 `skill-v2/`），不覆盖原件；**一轮只改一处**（失败断言最多的那个小节），
  这样下一轮分数变化能归因，掉分能精确回滚。
- 落盘前自检：单元数不变、frontmatter 逐字不变、字符差在预算内、除目标段外 diff 为 0。
- 改了不等于改对。验证仍由用户下一轮手写答卷 + 主流程判分承担，输出必须标注"未验证"。
- 多轮迭代靠 `<workspace>/iteration-N` 递增，`resolve_iteration` 默认读最新一轮，无需额外机制。
- 每轮必须同一批 case、同一个 judge（见 `meta.json`），否则两个分数不可比。

### 改稿粒度的硬规则（用户明确纠正过一次）

- **改稿单位 = case 里的「最小标题」，不是 SKILL.md 的 `##`，也不限于 SKILL.md。**
  `case.yaml` 的 `skill_sections` 是 `文件 › 小节` 的**全量**清单，真实案例横跨
  `SKILL.md` + `references/*.md`（learning-objective-design：22 条 / 4 个文件）。
  **禁止按 `SKILL.md` 过滤**——一过滤就丢掉 3/4 的小节，它们会被误报成"改不动"。
- **层级不预设。** 同一份 case 里不同文件的最小标题层级不同：SKILL.md 常是 `##`，
  `references/handoff-and-review.md` 的 `1.~5.` 是 `###`（合并到 `##` 会吃掉文件 2/3，归因作废）。
  匹配只认标题文本，命中哪级用哪级；同名多个时**取更深（更小）的那个**。
- 文件不存在 / 小节名对不上 → 报错退出，不猜。通常意味着 case 与 skill 版本不匹配。

## part4 里保留但不用的部分

- `RepoCliRunner` / `evaluator.py` / `gates.py` / gepa 依赖：为「自动搜索」而写，当前路径不用。
  以后若接入真实 agent 服务当 target，这条路才重新启用。
- 组件 = 编辑单元（`seed_candidate={unit_id: 段落原文}`），一次只改一个，这个约束继续沿用。

## 模型配置（2026-11 起）

- `target` / `judge` 是「引用」而非模型 id：可以指向 `models.<key>`，也可以继续写裸 id。
- 连接解析只有一处：`src/model-config.ts` 的 `resolveModel()`。不要在 cli 里另写拼装逻辑。
- 优先级：CLI 覆盖 > `<ENDPOINT>_BASE_URL|_API_KEY` > models 内联 > endpoints > 顶层 > `OPENAI_*`。
- `apiKeyEnv: null` 表示该端点免鉴权（本地 Ollama / LM Studio），不能被顶层值用 `??` 吞掉。
- 本地 host 允许无 key；远端无 key 在 resolve 阶段就报错，不拖到请求时才 401。
- `models.<key>` 可有 `local` / `cloud` 两块 + `default`，用 `--target-backend` /
  `--judge-backend` 切。本机 tag 与云端 model id 不同，所以必须能换 model 而不只是换 baseUrl。
- 选到未配置的 backend 一律报错，**不回退**：静默回退会用错模型跑完全程，分数还看起来正常。
- **默认走云端**（用户 2026-11-05 定）：配置文件里所有 `models.*.default` 都是 `cloud`；
  无配置时的兜底是 `BUILTIN_CLOUD_DEFAULT`（DeepSeek）。本机必须显式
  `--target-backend local` 才开——残留的 `OPENAI_BASE_URL` 指本地会让整轮静默跑在 7B 上。
- 启动横幅（stderr，pretty 模式）是唯一能回答「这次连哪儿」的地方，改动解析逻辑时别删。

## 合作规矩

- 动代码 / 装依赖前先问。脚本默认 dry-run，落盘要显式 `--apply`。
- 交付物优先能自己改的格式（xlsx > 纯文档），编号可追溯。
- 说"已验证"要有实跑证据；环境不具备就明说未验证。
