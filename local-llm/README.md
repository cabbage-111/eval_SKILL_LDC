# 用本地模型跑 agent-skills-eval

零 API 费用的完整配置流程。全部请求走 `localhost`，报告里的 `costUsd` 恒为 0。

> 本机实测环境：M1 Pro / 16GB 内存 / 23GB 可用磁盘。这两个数字决定了下面的选型。

## 为什么不能随便挑一个模型

评估要两个角色，对模型的要求完全不同：

| 角色 | 干什么 | 要求 |
|---|---|---|
| `target` | 读 SKILL.md 后执行任务 | 会写、听话，7B 够用 |
| `judge` | 按断言给两份输出打分 | **必须吐严格 JSON**，且不许自我发挥 |

judge 这一侧是真正的瓶颈。`src/grade.ts:406` 的逻辑是：judge 输出解析不了就重试一次，**两次都失败就把全部断言判成 FAIL**。你会在报告里看到 0% 通过率，误以为 skill 没用，实际是判卷崩了。

所以下面刻意避开 `qwen3` 系列 —— 它默认开启 thinking，会先输出一段推理再输出 JSON，既慢又容易被判为不合规。

## 选型建议（16GB 内存）

| 阶段 | target | judge | 磁盘占用 | 说明 |
|---|---|---|---|---|
| 先跑通 | `qwen2.5:7b-instruct` | 同左 | ~4.7GB | 单模型，验证链路 |
| 正式评估 | `qwen2.5:7b-instruct` | `qwen2.5:14b-instruct` | ~13.7GB | 判卷质量明显更好 |

你的磁盘只剩 23GB，两个都拉完大概剩 9GB。够用，但不宽裕 —— 建议先只拉 7B 把流程跑通，确认没问题再加 14B。

## 步骤一：装 Ollama

```bash
brew install ollama
```

装完后二选一启动：

```bash
brew services start ollama     # 开机自启，推荐
# 或者前台跑（调试时看日志方便）
ollama serve
```

确认服务在：`curl http://localhost:11434/api/version`

> 如果你更想用 LM Studio：装好后在 Developer 面板开启本地服务，地址是 `http://localhost:1234/v1`，后面把 `baseUrl` 换掉即可，其余步骤相同。

## 步骤二：拉模型

```bash
ollama pull qwen2.5:7b-instruct
```

先只拉这一个。等流程跑通、确认要正式评估了，再：

```bash
ollama pull qwen2.5:14b-instruct
```

## 步骤三：建带上下文窗口的模型（关键，别跳过）

Ollama 默认上下文只有 4096 token。而这个工具会把 `SKILL.md` 全文塞进 system message（`src/run-eval.ts:70`），加上参考文件、CSV、判卷 prompt，很容易超。

**超了不会报错，只会从前面静默截断** —— SKILL.md 的开头被吃掉，你以为在测 skill，实际测了个残缺版。

所以用 Modelfile 固定 `num_ctx`：

```bash
cd local-llm
ollama create qwen2.5-7b-16k -f Modelfile.target
```

阶段二再建 judge：

```bash
ollama create qwen2.5-14b-16k -f Modelfile.judge
```

这一步会基于已拉取的模型派生一个新模型名，不额外占多少磁盘（共享底层权重）。之后配置里统一用 `*-16k` 这些名字。

## 步骤四：设环境变量

```bash
export OLLAMA_API_KEY=ollama   # 必须非空，见下方「坑 1」
export OLLAMA_MAX_LOADED_MODELS=1
```

第二条是因为你只有 16GB：7B + 14B 同时常驻会直接爆内存开始 swap。设成 1 让 Ollama 用完即卸、按需换入 —— 会慢，但不会卡死。

想让它写进 `~/.zshrc` 就追加这两行。

## 步骤五：自检（强烈建议）

```bash
node local-llm/check.mjs
```

它检查 8 项，专门覆盖最容易翻车的两处：

```
1. 服务与模型          服务可达 / target 已装 / judge 已装
2. target 冒烟生成      能不能正常吐字
3. judge 严格 JSON      能不能解析 / 断言条数对不对 / 字段全不全
4. 上下文窗口           塞一段长文本，看开头标记还在不在
```

理想输出：

```
全部 8 项通过。可以跑评估了：
  node dist/cli.js --config agent-skills-eval.local.yaml
```

第 3 项挂了 = 换 judge 模型；第 4 项挂了 = `num_ctx` 没生效，回去检查 Modelfile。

judge 和 target 想传不同模型：`LOCAL_JUDGE=qwen2.5-14b-16k node local-llm/check.mjs`

## 步骤六：跑评估

```bash
cd ..                                  # 回到仓库根目录
export OLLAMA_API_KEY=ollama
node dist/cli.js --config agent-skills-eval.local.yaml
```

配置已经写好了，看 `agent-skills-eval.local.yaml`。默认拿仓库自带的 `examples/basic-skill` 做验证；要把 `root` 改成你自己的 skills 目录。

跑完打开 `agent-skills-workspace-local/iteration-1/report/index.html`。

## 三个必踩的坑

**坑 1：本地也必须填一个假 API key**

`src/cli.ts:107` 会硬校验，没有就抛 `environment variable OLLAMA_API_KEY is not set`。填 `ollama` 这种随便的字符串就行，Ollama 不看它（`openai-compatible-provider.ts:193` 只在 key 非空时加 Authorization 头）。

**坑 2：CLI 只支持一个 baseUrl**

`src/cli.ts:120-131` 里 target 和 judge 共用同一个 `baseUrl`。想「本地执行 + 云端判卷」的混合方案，CLI 做不到，得用 SDK 自己 new 两个 provider。

**坑 3：16GB 跑满血配置很慢**

一次 eval 在 `--baseline` 下是 4 次调用（2 target + 2 judge）。7B 在 M1 Pro 上约 20-30 tok/s，14B 约 8-12 tok/s，而且每轮还要换模型加载。10 个 eval 大概 20-40 分钟，属于正常。

想快就先只跑 `with_skill`（去掉 `baseline: true`），或者少跑几个 `--eval-id`。

## 成本确认

- 推理全程不出本机，`costUsd` 恒为 0
- 唯一的流量是 `ollama pull` 那一次性下载
- 唯一真会花钱的情况：`baseUrl` 被误配到云厂商。跑之前瞄一眼配置里是不是 `localhost`

---

## 改用 LM Studio 桌面版（图形界面）

不想碰命令行就选它。好处是**上下文长度是加载模型时的一个滑块**，不用写 Modelfile。

1. 从 lmstudio.ai 装好，打开 **Discover** 标签搜模型，挑 Q4_K_M 量化下载
   界面上会直接显示每个量化档位预计占多少内存
2. 点模型旁的加载按钮，在弹出的对话框里把 **Context Length** 拉到目标值
   （旁边有 estimated memory 预估，别让它超过 12GB）
3. 打开 **Developer** 标签 → **Start Server**，默认 `http://localhost:1234/v1`
4. 拿真实模型 ID：

```bash
curl -s http://localhost:1234/v1/models | python3 -m json.tool
```

5. 把 ID 原样填进 `agent-skills-eval.lmstudio.yaml`，然后：

```bash
export OPENAI_API_KEY=lm-studio     # 随便填，LM Studio 不校验
node local-llm/check.mjs            # 先用 LOCAL_* 变量指到 1234
node dist/cli.js --config agent-skills-eval.lmstudio.yaml
```

自检时指定 LM Studio 的模型：

```bash
LOCAL_BASE_URL=http://localhost:1234/v1 \
LOCAL_TARGET=gemma-4-12b-it \
LOCAL_JUDGE=qwen2.5-14b-instruct \
node local-llm/check.mjs
```

**两个 LM Studio 特有的坑：**

- **模型 ID 必须一字不差**。它带着量化后缀，`qwen2.5-14b-instruct@q4_k_m` 少写后半截就返回 500。自检脚本第 1 节会把可用 ID 列出来，照抄。
- **16GB 上只能加载一个模型**。target 和 judge 想用不同模型就得两个同时驻留，放不下。这意味着你可能只能让同一个模型自评 —— A/B 结论的说服力会打折。这是内存的硬约束，不是软件功能问题。Ollama 能自动换入换出（配 `OLLAMA_MAX_LOADED_MODELS=1`），代价是每轮多几十秒加载时间。

## 关于「更长的上下文」

模型标称的 128K、1M 基本和你无关，因为**长上下文的代价是 KV cache，它和权重一起抢你的 16GB**。

粗算：12B 模型 Q4 权重约 7.6GB，机器剩约 7GB 给 KV cache 和系统。32K 上下文稳，64K 勉强，128K 不可能 —— 不是模型不支持，是内存装不下。

而且换个更大的模型反而更糟：14B 权重 9GB，留给上下文的只剩 5GB。

好消息是**你这个场景用不到超长上下文**。一个 `SKILL.md` 通常 2-5K token，判卷 prompt 也类似量级。16K 够用，32K 已经很宽裕。把内存花在「判卷更准」上，比花在「上下文更长」上回报高得多。

非要更长，就降模型规格换空间：

| 模型 | 权重(Q4) | 现实可用上下文 | 适合 |
|---|---|---|---|
| Gemma 4 12B | ~7.6GB | 16–32K | 16GB 的平衡点 |
| Qwen2.5 14B | ~9GB | 16K | 判卷更稳，上下文紧 |
| Qwen2.5 7B | ~4.7GB | 32–64K | 上下文优先，质量弱一档 |
| Phi-4-mini 3.8B | ~2.5GB | 64K+ | 只当上下文压力测试 |

> 网上常见「35B MoE 只占 7B 内存」的说法要打个折扣。MoE 省的是**计算**（每 token 只激活部分专家），权重还是得全部装进内存。35B 模型 Q4 依旧要 20GB 左右，16GB 装不下。

