#!/usr/bin/env bash
# L2 浏览器层：单实例 headful Chrome，挂在共享 Xvfb 上。
# - 共享单 profile（持久盘）→ 实时共享登录
# - --force-device-scale-factor=2 → 对齐 16" MBP 的 Retina(DPR2)
# - 调试端口仅本地，只给 broker 连
# - 幂等：端口已健康则复用；启动前做无状态产物清理与 X 可达性校验
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/env.sh"
source "$SCRIPT_DIR/display-common.sh"

# 已健康则复用（复用路径不做清理，避免与运行中的 Chrome 抢文件）
if curl -fsS "http://127.0.0.1:${ACS_CHROME_PORT}/json/version" >/dev/null 2>&1; then
  echo "[chrome] already healthy on :${ACS_CHROME_PORT}, reuse"
  exit 0
fi

# 清野锁（被 kill/OOM 后残留的单例锁）
rm -f "$ACS_PROFILE"/Singleton* 2>/dev/null || true

[ -x "${ACS_CHROME_BIN:-}" ] || {
  echo "[chrome] executable not found: ${ACS_CHROME_BIN:-<unset>}" >&2
  echo "[chrome] set ACS_CHROME_BIN to a Chrome/Chromium executable" >&2
  exit 1
}

# 启动前清理 BrowserMetrics .pma / Crashpad / shader 缓存 / 超限 HTTP 缓存 /
# 过期 tmp / 大日志。严格保留 Cookies、Login Data、Local Storage、IndexedDB
# 等登录态（详见 bin/cleanup.sh 的路径白名单）。
bash "$SCRIPT_DIR/cleanup.sh" prelaunch || true

# Chrome 在 X server 不可达时会在初始化早期退出（且仍会落盘一个 4MiB
# BrowserMetrics .pma）。先确认真实可连，避免无意义拉起。
if ! acs_display_alive; then
  sock="$(acs_x_socket_path)"
  echo "[chrome] X display $ACS_DISPLAY is not connectable at $sock" >&2
  echo "[chrome] run start-display.sh (or acs-up.sh) first; stale lock/socket self-heal is handled there" >&2
  exit 1
fi

export DISPLAY="$ACS_DISPLAY"
export TMPDIR="$ACS_TMP"

# 缓存上限（MiB → bytes）。设为 0 时不传该 flag，交由 Chrome 默认策略。
disk_cache_mb="$(acs_int_env ACS_CHROME_DISK_CACHE_MB 128)"
media_cache_mb="$(acs_int_env ACS_CHROME_MEDIA_CACHE_MB 64)"

chrome_args=(
  --no-sandbox
  --no-first-run --no-default-browser-check --noerrdialogs
  --disable-crash-reporter
  --disable-breakpad
  --disable-component-update
  --disable-background-networking
  --disable-metrics
  "--disable-features=Translate,InfiniteSessionRestore"
  --remote-debugging-address=127.0.0.1
  --remote-debugging-port="${ACS_CHROME_PORT}"
  --user-data-dir="$ACS_PROFILE"
  --force-device-scale-factor="${ACS_DPR}"
  --window-position=0,0
  --window-size="${ACS_LOGICAL_W},${ACS_LOGICAL_H}"
  --class=acs-chrome
  about:blank
)
if [ "$disk_cache_mb" -gt 0 ]; then
  chrome_args+=(--disk-cache-size="$((disk_cache_mb * 1024 * 1024))")
fi
if [ "$media_cache_mb" -gt 0 ]; then
  chrome_args+=(--media-cache-size="$((media_cache_mb * 1024 * 1024))")
fi

echo "[chrome] launching headful chrome on $ACS_DISPLAY port $ACS_CHROME_PORT"
"$ACS_CHROME_BIN" "${chrome_args[@]}" \
  >"$ACS_LOGS/chrome.log" 2>&1 &
CHROME_PID=$!

# 等调试端口就绪；同时监测子进程存活——Chrome 因 X/锁/参数问题秒退时立即
# 失败并打印日志尾行，不再盲等满 10 秒。
for i in $(seq 1 100); do
  if ! kill -0 "$CHROME_PID" 2>/dev/null; then
    exit_code=0
    wait "$CHROME_PID" 2>/dev/null || exit_code=$?
    echo "[chrome] process exited early (code $exit_code); tail of $ACS_LOGS/chrome.log:" >&2
    tail -n 40 "$ACS_LOGS/chrome.log" >&2 || true
    exit 1
  fi
  if curl -fsS "http://127.0.0.1:${ACS_CHROME_PORT}/json/version" >/dev/null 2>&1; then
    echo "[chrome] ready on :${ACS_CHROME_PORT} (pid $CHROME_PID)"
    exit 0
  fi
  sleep 0.1
done

echo "[chrome] FAILED to become ready within 10s; tail of $ACS_LOGS/chrome.log:" >&2
tail -n 40 "$ACS_LOGS/chrome.log" >&2 || true
exit 1
