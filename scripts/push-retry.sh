#!/bin/bash
# 定时重试推送 main 到 GitHub；成功一次后自动删除计划任务 JarvisPushRetry
LOG="E:/Jarvis/logs/push-retry.log"
mkdir -p "E:/Jarvis/logs"
cd /e/Jarvis || exit 1

ts() { date "+%Y-%m-%d %H:%M:%S"; }

# 自动探测常见本地代理端口（Clash 7890/7897、v2ray 10808/10809 等），都不通则直连
PROXY_PORT=""
for port in 7890 7897 7891 10809 10808 7899 1080; do
  (exec 3<>/dev/tcp/127.0.0.1/$port) 2>/dev/null || continue
  exec 3>&- 3<&-
  if curl -s -m 8 -o /dev/null -x "http://127.0.0.1:${port}" https://github.com 2>/dev/null; then
    PROXY_PORT="$port"
    break
  fi
done

echo "[$(ts)] try push (proxy=${PROXY_PORT:-direct})..." >> "$LOG"
if [ -n "$PROXY_PORT" ]; then
  # 走代理时 schannel 容易握手失败，用 openssl 后端
  git -c "http.proxy=http://127.0.0.1:${PROXY_PORT}" \
      -c "https.proxy=http://127.0.0.1:${PROXY_PORT}" \
      -c http.sslBackend=openssl push origin main >> "$LOG" 2>&1
  OK=$?
else
  git push origin main >> "$LOG" 2>&1
  OK=$?
fi

if [ "$OK" = "0" ]; then
  echo "[$(ts)] push OK, removing scheduled task" >> "$LOG"
  if schtasks //query //tn JarvisPushRetry >/dev/null 2>&1; then
    schtasks //delete //tn JarvisPushRetry //f >> "$LOG" 2>&1
  fi
else
  echo "[$(ts)] push failed, will retry" >> "$LOG"
fi
