#!/usr/bin/env bash
# 本机 Ollama 配置助手（安装 → 启动 → 拉模型 → 建 16k 变体 → 自检）
#
# 重要：这个脚本会联网下载 ollama 程序本体和模型权重，所以默认只做「检查」。
#   只看状态（不下载任何东西）：  ./local-llm/setup-ollama.sh
#   真正执行安装与下载：          ./local-llm/setup-ollama.sh --run
#   连 judge 模型（14B）一起装：  ./local-llm/setup-ollama.sh --run --with-judge
#
# 全程本地推理，不产生 API 费用。唯一的流量就是下面的 brew / pull。

set -euo pipefail
cd "$(dirname "$0")/.."

RUN=0
WITH_JUDGE=0
for arg in "$@"; do
  case "$arg" in
    --run) RUN=1 ;;
    --with-judge) WITH_JUDGE=1 ;;
    --check|"") ;;
    *) echo "未知参数：$arg"; exit 2 ;;
  esac
done

TARGET_BASE="qwen2.5:7b-instruct"
JUDGE_BASE="qwen2.5:14b-instruct"
TARGET_16K="qwen2.5-7b-16k"
JUDGE_16K="qwen2.5-14b-16k"
BASE_URL="http://127.0.0.1:11434"

log()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok()   { printf '  [OK]   %s\n' "$*"; }
warn() { printf '  [--]   %s\n' "$*"; }
die()  { printf '  [FAIL] %s\n' "$*"; exit 1; }

disk_free_gb() { df -g / | awk 'NR==2 {print $4}'; }

# ─── 1. 程序本体 ────────────────────────────────────────────────────────────
log "1. Ollama 程序"
if command -v ollama >/dev/null 2>&1; then
  ok "已安装：$(ollama --version 2>/dev/null | head -1)"
else
  warn "未安装"
  if [ "$RUN" -eq 1 ]; then
    log "安装 ollama（需要联网，约 300MB）"
    # brew 在沙箱里会因 /opt/homebrew/.git 不可写而失败，这里必须在真实终端跑
    brew install ollama
  else
    echo "      执行安装：./local-llm/setup-ollama.sh --run"
  fi
fi

# ─── 2. 服务 ────────────────────────────────────────────────────────────────
log "2. 本地服务"
if curl -fsS -m 3 "$BASE_URL/api/version" >/dev/null 2>&1; then
  ok "已在 $BASE_URL 运行"
else
  warn "未响应"
  if [ "$RUN" -eq 1 ]; then
    log "启动服务"
    brew services start ollama
    for _ in $(seq 1 30); do
      curl -fsS -m 2 "$BASE_URL/api/version" >/dev/null 2>&1 && break
      sleep 1
    done
    curl -fsS -m 3 "$BASE_URL/api/version" >/dev/null 2>&1 \
      && ok "已启动" || die "服务起不来，手动跑：ollama serve"
  else
    echo "      手动启动：brew services start ollama   （或前台：ollama serve）"
  fi
fi

# ─── 3. 磁盘 ────────────────────────────────────────────────────────────────
log "3. 磁盘余量"
FREE=$(disk_free_gb)
if [ "$WITH_JUDGE" -eq 1 ]; then
  NEED=15
else
  NEED=6
fi
if [ "$FREE" -lt "$NEED" ]; then
  warn "剩余 ${FREE}GB，按当前计划需要约 ${NEED}GB，可能不够"
else
  ok "剩余 ${FREE}GB，够用（本次需要约 ${NEED}GB）"
fi

# ─── 4. 基础模型 ────────────────────────────────────────────────────────────
log "4. 基础模型"
installed_models() { ollama list 2>/dev/null | awk 'NR>1 {print $1}'; }

ensure_model() {
  local name="$1"
  if ! command -v ollama >/dev/null 2>&1; then
    warn "跳过 ${name}（ollama 还没装）"
    return
  fi
  if installed_models | grep -qx "$name"; then
    ok "$name 已存在"
  elif [ "$RUN" -eq 1 ]; then
    log "拉取 $name（这一步最耗时）"
    ollama pull "$name"
  else
    warn "$name 未拉取"
    echo "      手动拉取：ollama pull $name"
  fi
}

ensure_model "$TARGET_BASE"
if [ "$WITH_JUDGE" -eq 1 ]; then
  ensure_model "$JUDGE_BASE"
else
  warn "judge 模型 $JUDGE_BASE 暂不安装（加 --with-judge）"
fi

# ─── 5. 16k 上下文变体 ──────────────────────────────────────────────────────
# Ollama 默认 num_ctx=4096，SKILL.md 全文塞进 system message 后会静默截断，
# 截断不报错，只会让被测 skill 变成残缺版。必须用 Modelfile 固定 num_ctx。
log "5. 16k 上下文变体"
create_variant() {
  local newname="$1" modelfile="$2" base="$3"
  if ! command -v ollama >/dev/null 2>&1; then
    warn "跳过 $newname"
    return
  fi
  if installed_models | grep -qx "$newname:latest" || installed_models | grep -qx "$newname"; then
    ok "$newname 已存在"
    return
  fi
  if ! installed_models | grep -qx "$base"; then
    warn "$newname 依赖的 $base 还没拉取，先跳过"
    return
  fi
  if [ "$RUN" -eq 1 ]; then
    ollama create "$newname" -f "$modelfile"
  else
    warn "$newname 未创建"
    echo "      手动创建：ollama create $newname -f $modelfile"
  fi
}

create_variant "$TARGET_16K" "local-llm/Modelfile.target" "$TARGET_BASE"
if [ "$WITH_JUDGE" -eq 1 ]; then
  create_variant "$JUDGE_16K" "local-llm/Modelfile.judge" "$JUDGE_BASE"
fi

# ─── 6. 内存建议 ────────────────────────────────────────────────────────────
log "6. 16GB 机器的内存开关"
echo "  7B + 14B 同时常驻会爆内存。让 Ollama 用完即卸："
echo "    launchctl setenv OLLAMA_MAX_LOADED_MODELS 1 && brew services restart ollama"
echo "  代价是每轮换模型多几十秒加载时间，但不会卡死。"

# ─── 7. 自检 ────────────────────────────────────────────────────────────────
log "7. 自检"
if command -v ollama >/dev/null 2>&1 && curl -fsS -m 3 "$BASE_URL/api/version" >/dev/null 2>&1; then
  if [ "$WITH_JUDGE" -eq 1 ]; then
    node local-llm/check.mjs
  else
    LOCAL_JUDGE="$TARGET_16K" node local-llm/check.mjs
    echo
    echo "  注：judge 暂时复用 target，判卷质量会打折。"
    echo "      正式评估请加 --with-judge 再跑一次。"
  fi
else
  warn "服务未就绪，跳过自检"
  echo "      装好后手动跑：node local-llm/check.mjs"
fi

log "下一步"
echo "  export OLLAMA_API_KEY=ollama"
echo "  node dist/cli.js --config agent-skills-eval.local.yaml"
