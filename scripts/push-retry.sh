#!/bin/bash
# 定时重试推送 main 到 GitHub；成功一次后自动删除计划任务 JarvisPushRetry
LOG="E:/Jarvis/logs/push-retry.log"
mkdir -p "E:/Jarvis/logs"
cd /e/Jarvis || exit 1

ts() { date "+%Y-%m-%d %H:%M:%S"; }

# 优先尝试本地代理（Clash 常见端口），不通则直连
PUSH_CMD="git push origin main"
if curl -s -m 3 -o /dev/null -x http://127.0.0.1:7890 https://github.com 2>/dev/null; then
  PUSH_CMD="git -c http.proxy=http://127.0.0.1:7890 -c https.proxy=http://127.0.0.1:7890 push origin main"
fi

echo "[$(ts)] try push..." >> "$LOG"
if eval "$PUSH_CMD" >> "$LOG" 2>&1; then
  echo "[$(ts)] push OK, removing scheduled task" >> "$LOG"
  schtasks //delete //tn JarvisPushRetry //f >> "$LOG" 2>&1
else
  echo "[$(ts)] push failed, will retry" >> "$LOG"
fi
