#!/usr/bin/env bash
# L1 显示层：启动 Xvfb + openbox(微型WM) + xcompmgr(合成器)
# 幂等：仅当 X socket 真实可连时才复用；死锁/死 socket 自动清理后重启 Xvfb。
# 合成器是刚需——多 kiosk 窗口叠加时，被遮挡窗口需有独立后备缓冲，否则 x11vnc -id 抓出黑屏。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/env.sh"
source "$SCRIPT_DIR/display-common.sh"

if acs_display_alive; then
  echo "[display] Xvfb $ACS_DISPLAY already running, reuse"
else
  # Cleans only this display's stale lock/socket; fails safely on a live but
  # unresponsive X server instead of deleting its lock.
  acs_reclaim_stale_display
  # A live server whose socket was still coming up may have become ready while
  # reclaim waited; do not start a second Xvfb on the same display.
  if acs_display_alive; then
    echo "[display] Xvfb $ACS_DISPLAY became ready during recovery, reuse"
  else
    acs_start_xvfb
  fi
fi

export DISPLAY="$ACS_DISPLAY"

# openbox：提供窗口管理（fullscreen/标题/窗口id 才规整）。未安装时优雅跳过，
# 不再刷 "openbox: command not found"。
OPENBOX_BIN="${ACS_OPENBOX_BIN:-openbox}"
if command -v "$OPENBOX_BIN" >/dev/null 2>&1; then
  wm_present=0
  if command -v pgrep >/dev/null 2>&1 && \
     pgrep -f "openbox.*--config-file.*acs|openbox --sm-disable" >/dev/null 2>&1; then
    wm_present=1
  elif command -v wmctrl >/dev/null 2>&1 && \
       DISPLAY="$ACS_DISPLAY" wmctrl -m >/dev/null 2>&1; then
    wm_present=1
  fi
  if [ "$wm_present" -eq 1 ]; then
    echo "[display] WM already present"
  else
    echo "[display] starting openbox on $ACS_DISPLAY"
    DISPLAY="$ACS_DISPLAY" "$OPENBOX_BIN" --sm-disable \
      >"$ACS_LOGS/openbox.log" 2>&1 &
    sleep 0.5
  fi
else
  echo "[display] openbox ($OPENBOX_BIN) not installed; skipping window manager"
fi

# xcompmgr：合成器，给每个窗口独立后备缓冲。picom 在这台 Xvfb 上会 SEGV。
# 未安装时优雅跳过。
XCOMPMGR_BIN="${ACS_XCOMPMGR_BIN:-xcompmgr}"
if command -v "$XCOMPMGR_BIN" >/dev/null 2>&1; then
  if command -v pgrep >/dev/null 2>&1 && pgrep -f "xcompmgr -n" >/dev/null 2>&1; then
    echo "[display] xcompmgr already present"
  else
    echo "[display] starting xcompmgr compositor"
    DISPLAY="$ACS_DISPLAY" "$XCOMPMGR_BIN" -n \
      >"$ACS_LOGS/xcompmgr.log" 2>&1 &
    sleep 0.3
  fi
else
  echo "[display] xcompmgr ($XCOMPMGR_BIN) not installed; skipping compositor"
fi

echo "[display] ready: DISPLAY=$ACS_DISPLAY"
