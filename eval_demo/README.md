# Skill 改写工作台

把 `part4` 的 revise 链路搬到一个能点的界面上：**答卷 → 判分 → 归因 → 改写 → 对比**。
每一屏都对应一条真实命令，界面上只做两件事：传参数、看日志。

## 启动

```bash
cd eval_demo
node server.mjs          # 默认 http://127.0.0.1:4321
PORT=4401 node server.mjs
```

依赖：

- 仓库根目录装过 node 依赖（`js-yaml`、`commander`），`dist/` 已构建
- Python 能跑 `part4`：`python3 -m gepa_opt.cli --help`
- 那个 Python 最好还装了 `pyyaml` 和 `openpyxl`（读 `.xlsx` 答卷用）
- 判分/改写需要一个 OpenAI 兼容端点。默认 `http://localhost:11434/v1` + `qwen2.5:7b-instruct`（ollama）

解释器不是写死的：启动时会按 `pyyaml` + `openpyxl` 探测一个能用的（日志最后一行会打印选了谁）。
macOS 自带 `/usr/bin/python3` 这两样都没有，从 Finder/IDE 启动时如果 PATH 落到它身上，就会出
「读 Excel 需要 openpyxl」这种假报错——探测逻辑会自动跳到装了包的版本，不必手动配。

想指定就用 `EVAL_PYTHON`（优先级最高）：`EVAL_PYTHON=/path/to/python3 node server.mjs`。
换工作区：`EVAL_WORKSPACE=/path/to/agent-skills-eval-main`。

## 拖文件夹进来（不用命令行）

总览页顶部有两个虚线框；侧栏底部的「＋ 导入 skill / 答卷文件夹」也能回到这一页。答卷页还有一条紧凑拖放条。

| 拖放区 | 放什么 | 落到哪 |
|---|---|---|
| ① Skill 文件夹 | 含 `SKILL.md` 的目录，可带 `references/`、`scripts/` | 复制成 `skills/<slug>/` 并写进 `registry.json`，侧栏立刻出现新技能（同名会替换导入副本，原目录不动） |
| ② 答卷 | **文件名不限**。任何名字的 `.md/.txt/.csv/.pdf/.docx/.doc/.rtf/.html/.xlsx` 都能拖，单文件或文件夹都行；`<case-id>/` 子目录多文件按名排序拼接、`outputs.json` 清单也认 | 写入 `.state/answers/<slug>/<case-id>.md`，答卷页文本框直接可见 |

覆盖已有答卷前，旧稿会先留一份到 `.state/backups/answers/<slug>/<case-id>.<时间戳>.md`（内容相同不备份）。
导入时文件名对不上题号会归到「第一道未填的题」，这一层备份就是为这种情况兜底的。

文件名只是线索，不是要求。对不上题号的文件会按这个顺序归题：

1. 页面上正在编辑的那道题（技能页 → 答卷页，拖进来就归当前题）；
2. 技能只有一道题 → 全归它；
3. 未填题数与文件数相等 → 按文件名自然排序一一对应；
4. 其余情况 → 合并归到第一道未填的题，并在结果里标明「自动归题」。

`outputs.json` 清单优先级最高，写了就按清单里的 case id 走。

也支持点「选择文件夹」按钮；单个文件可以直接拖到答卷页那条拖放条上。总览页可用下拉指定答卷归到哪个技能，答卷页拖进来的固定归当前技能。

三个约定，踩了会直接卡住：

- `SKILL.md` 必须有 `##` 标题小节 —— 工作台按标题切单元、给断言绑 refs，没有标题判分/改写会报 `no-sections`。导入结果里会即时提示。
- 题目和断言**只来自 `case.yaml`**（`static_cases[].assertions`），不读技能自带的 `evals/evals.json`。
  导入一个 skill 时会自动生成 `eval/cases/<skillname>_case/case.yaml`（见下节），题面、断言、refs 都在里面改。
- 判分之前若想让 revise 归因准确，先在「归因与改写」页把断言绑到真实小节，再判分；自动绑定的 refs 常落在「首段」，会让 revise 变成 `noop`。

后端接口：`POST /api/import`（`{label, files:[{path, b64}]}`）、`POST /api/answers/import`（`{slug, caseId?, label, files}`；文本送 `{path, text}`，二进制送 `{path, b64}`，由 `eval/extract_text.py` 抽出正文）。`caseId` 是"文件名对不上时归到哪一题"的提示；返回值里 `saved[].by` 为 `name` 或 `auto`，`notes` 说明归题依据。前端传的 `path` 一律是相对被拖入文件夹根的路径（不含最外层文件夹名），`label` 是那个文件夹的名字。

## 导入后自动生成的 case

每导入一个 skill，后端会跑一次 `eval/new_pack.py <skill> --apply`，在 `eval/cases/<skillname>_case/case.yaml`
落一份可编辑的 case：

- `skill:` 写 frontmatter 里的 name，工作台按它把包挂回这个技能；
- `static_cases[].id` 同样是 `<skillname>_case`，用来给答卷落盘命名（导入时不要求你按它改名）；
- `skill_sections` 预填该 skill 的全部标题小节（含 `references/*.md`），**revise 只在这里面挑一个改**，不想让它动哪节就删掉那行；
- `prompt` / `expected_output` 是占位，`assertions` 留空。

**断言不预生成**：写什么判什么，凭空造判据只会制造假分数。所以在写断言之前点「判分」会被挡下（`no-assertions`）。

再导入同名 skill 只会命中「复用」，不会覆盖这个文件——手写的内容以磁盘上那份为准。
命令行等价物：

```bash
python3 eval/new_pack.py <skill 目录>            # dry-run，看会建在哪
python3 eval/new_pack.py <skill 目录> --apply    # 真建
```

同一份逻辑只有这一处实现，工作台导入和命令行走的是同一条路。

## 闭环怎么走

1. **答卷**：进技能 → 「答卷」页。粘贴模型产出，或上传 `.md` / `.txt`，点保存。
   已有内置答卷（`eval/.build/e2e/answers/`）会自动带出来当初始值，保存只写 `.state/`，不动原文件。
2. **判分**：点「判分这份答卷」。后端会先合成一份**有效包**，再调
   `node eval/run-judge.mjs`，产物落到 `.state/runs/iteration-N/`。
3. **归因**：「归因与改写」页。每条断言都会显示它绑到哪个小节，可以下拉改。
   这张表就是 revise 的 `refs`，没有它 revise 会 `noop`。
4. **改写**：先「预览改写提示词」（`--dry-run`，零模型调用）确认它挑的是哪一节，
   再「开始改写」。产物是 `.state/variants/<skill>/v1/`，**不覆盖**原技能。
5. **复评**：新版本会作为一条独立技能出现在侧栏。给它写一份新答卷（这一步必须人来做，
   因为 judge 只看答卷，换 skill 不换答卷分数不会动），再判分。
6. **对比**：「对比」页选「基线轮」和「新版本那一轮」，看 Δ 与逐条翻转。
   结论是 `accept / reject / flat`，最后按不按由你定。

## 断言从哪来

只有一个来源：评测包 `case.yaml` 里的 `static_cases[].assertions`。

工作台**不读**技能自带的 `evals/evals.json`，也不引入任何「通用规则 / rubric」这一层。
判分分母就是包里的断言数，几个 case、几条断言，页面上看到的就是判分时的全部。

后端在 `.state/packs/<slug>/case.yaml` 做两件纯机械的事：

- 原样搬运 `static_cases[].assertions` 的文本，一条不加、一条不减
- 给每条断言补 `label` 和 `refs`（文件 + 小节 + 原文引句）—— 这是 `revise` 的归因依据

原包一个字节不改。refs 默认按字符二元组重合度自动匹配，页面上标「自动」；下拉改过之后标「人工」，
存在 `.state/bindings/<slug>.json`，下次生成包时优先用人工绑定。

## 页面与接口

| 页面 | hash | 对应动作 |
|---|---|---|
| 总览 | `#/` | 各技能最近一轮的断言通过情况（按题拆开）、技能阶段 |
| 答卷 | `#/s/:slug?tab=answers` | 读题面、看断言、写/传答卷、判分 |
| 归因与改写 | `#/s/:slug?tab=revise` | 合成有效包、绑小节、dry-run、改写 |
| 对比 | `#/s/:slug?tab=compare` | 两轮 Δ、逐条翻转、accept/reject |
| 可编辑单元 | `#/s/:slug?tab=units` | `scan --json --full` 的只读清单 |

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/state` | 技能、包、迭代、逐题通过情况 |
| GET | `/api/skill/:slug` | 技能详情（case 列表、每 case 最新分、迭代） |
| GET | `/api/case/:slug/:caseId` | 题面、断言、答卷、最近一次 grading |
| POST | `/api/answer` | `{slug, caseId, text}` 写答卷 |
| GET | `/api/pack?slug=&pack=` | 生成并返回有效包（含绑定表） |
| POST | `/api/bind` | `{slug, key, section}` 改单条断言的绑定 |
| POST | `/api/grade` | 跑 run-judge，返回迭代目录与完整日志 |
| POST | `/api/revise` | 跑 `gepa_opt.cli revise`，返回日志与改动小节 |
| GET | `/api/compare?slug=&base=&a=&b=` | 两轮对比 |
| GET | `/api/units/:slug` | 可编辑单元 |

迭代 id 带作用域：`builtin:iteration-1`（仓库自带产物）与 `local:iteration-1`（本工作台新跑的）。
两者会重名，不带作用域无法区分。

## 数据落点

```
eval/cases/
  <slug>_case/case.yaml           导入时生成的 case（源文件，归你维护，不会被覆盖）
eval_demo/.state/
  answers/<slug>/<caseId>.md      答卷（唯一会被覆盖的用户输入）
  packs/<slug>/case.yaml          有效包（断言原样 + refs）
  bindings/<slug>.json            人工绑定的小节
  runs/iteration-N/<slug>/...     判分产物（grading.json / benchmark.json / report）
  variants/<skill>/vN/SKILL.md    revise 产出的副本
```

`.state` 可以整个删掉，只丢工作台的中间产物，不会动 `eval/cases/` 和仓库自带的 `eval/.build/`。

## 已知边界

- **judge 是唯一一次模型调用**，必须能连上端点。连不上时右侧日志会原样返回 `error: ...`。
- **revise 一次只改一个标题小节**，由 `part4` 的 diff 校验保证；改多个会被拒。
- **refs 自动匹配不是语义理解**，只是字符重合度。改完分数没动，先来这张表看绑定对不对。
- **对比口径**：优先 `benchmark.json` 的 `pass_rate.mean`；没有就读 `grading.summary` 做断言加权，
  页面上会写明用的是哪种。两种口径不能混着比。
- **历史产物的断言数可能与当前包不一致**。仓库自带的 `eval/.build/e2e/runs/iteration-1` 是早先
  用一份 8 条断言的包跑出来的，而当前 `case.yaml` 只有 4 条。这类轮次不要和新跑的轮次直接比，
  对比页会标「N 条断言两轮口径不同」。想干净就只用 `.state/runs/` 里的轮次互比。
- **没有 accept 按钮**。对比只给结论，换不换 SKILL.md 由人决定——`--out` 写的是副本，从不覆盖原目录。
