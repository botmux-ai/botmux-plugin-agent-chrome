#!/usr/bin/env bash
set -euo pipefail

# Shared ACS runtime environment. Keep values overridable for manual runs.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_ACS_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
ACS_ROOT="${ACS_ROOT:-$DEFAULT_ACS_ROOT}"
DEFAULT_ACS_DATA_ROOT="${AGENT_CHROME_HOME:-${HOME:?HOME is required}/.agent-chrome}"
ACS_DATA_ROOT="${ACS_DATA_ROOT:-$DEFAULT_ACS_DATA_ROOT}"
ACS_DISPLAY="${ACS_DISPLAY:-:77}"
ACS_SCREEN_W="${ACS_SCREEN_W:-3456}"
ACS_SCREEN_H="${ACS_SCREEN_H:-2234}"
ACS_DPR="${ACS_DPR:-2}"
ACS_LOGICAL_W="${ACS_LOGICAL_W:-1728}"
ACS_LOGICAL_H="${ACS_LOGICAL_H:-1117}"

# Prefer an explicit override, then common Chrome/Chromium install locations
# and command names. Resolve command names to absolute paths so the
# PM2-managed service does not depend on a later PATH change.
if [ -n "${ACS_CHROME_BIN:-}" ]; then
  :
elif [ -n "${CHROME_BIN:-}" ]; then
  ACS_CHROME_BIN="$CHROME_BIN"
else
  for chrome_candidate in \
    /opt/google/chrome/chrome \
    /usr/lib/chromium/chromium \
    /usr/bin/chromium \
    google-chrome-stable \
    google-chrome \
    chromium \
    chromium-browser; do
    if [[ "$chrome_candidate" == */* ]]; then
      [ -x "$chrome_candidate" ] || continue
      ACS_CHROME_BIN="$chrome_candidate"
    else
      chrome_candidate_path="$(command -v "$chrome_candidate" 2>/dev/null || true)"
      [ -n "$chrome_candidate_path" ] || continue
      ACS_CHROME_BIN="$chrome_candidate_path"
    fi
    break
  done
fi
if [ -n "${ACS_CHROME_BIN:-}" ] && [[ "$ACS_CHROME_BIN" != */* ]]; then
  chrome_candidate_path="$(command -v "$ACS_CHROME_BIN" 2>/dev/null || true)"
  [ -z "$chrome_candidate_path" ] || ACS_CHROME_BIN="$chrome_candidate_path"
fi
ACS_CHROME_PORT="${ACS_CHROME_PORT:-9223}"
ACS_BROKER_PORT="${ACS_BROKER_PORT:-9300}"
ACS_VNC_BASE="${ACS_VNC_BASE:-5910}"
ACS_NOVNC_BASE="${ACS_NOVNC_BASE:-6090}"
ACS_NOVNC_WEB="${ACS_NOVNC_WEB:-$ACS_ROOT/novnc}"
ACS_PROFILE="${ACS_PROFILE:-$ACS_DATA_ROOT/profile}"
ACS_TMP="${ACS_TMP:-$ACS_DATA_ROOT/tmp}"
ACS_RUN="${ACS_RUN:-$ACS_DATA_ROOT/run}"
ACS_MANIFESTS="${ACS_MANIFESTS:-$ACS_RUN/manifests}"
ACS_LOGS="${ACS_LOGS:-$ACS_DATA_ROOT/logs}"
ACS_BIN="${ACS_BIN:-$ACS_ROOT/bin}"

# X display probing. The X11 lock/socket locations are overridable mainly for
# hermetic tests; production uses the standard /tmp locations.
ACS_X11_UNIX_DIR="${ACS_X11_UNIX_DIR:-/tmp/.X11-unix}"
ACS_X11_LOCK_DIR="${ACS_X11_LOCK_DIR:-/tmp}"
ACS_XVFB_BIN="${ACS_XVFB_BIN:-Xvfb}"
ACS_OPENBOX_BIN="${ACS_OPENBOX_BIN:-openbox}"
ACS_XCOMPMGR_BIN="${ACS_XCOMPMGR_BIN:-xcompmgr}"

# Disk hygiene knobs (see bin/cleanup.sh). Set the *_MAX_* values to 0 to
# disable the corresponding cap/cleanup.
ACS_CHROME_CACHE_MAX_MB="${ACS_CHROME_CACHE_MAX_MB:-256}"
ACS_CHROME_DISK_CACHE_MB="${ACS_CHROME_DISK_CACHE_MB:-128}"
ACS_CHROME_MEDIA_CACHE_MB="${ACS_CHROME_MEDIA_CACHE_MB:-64}"
ACS_LOG_MAX_MB="${ACS_LOG_MAX_MB:-10}"
ACS_LOG_KEEP_MB="${ACS_LOG_KEEP_MB:-2}"
ACS_TMP_MAX_AGE_HOURS="${ACS_TMP_MAX_AGE_HOURS:-24}"
ACS_METRICS_MIN_AGE_MIN="${ACS_METRICS_MIN_AGE_MIN:-10}"
ACS_METRICS_KEEP="${ACS_METRICS_KEEP:-2}"
ACS_CRASHPAD_MAX_AGE_HOURS="${ACS_CRASHPAD_MAX_AGE_HOURS:-1}"

export ACS_ROOT ACS_DATA_ROOT ACS_DISPLAY ACS_SCREEN_W ACS_SCREEN_H ACS_DPR ACS_LOGICAL_W ACS_LOGICAL_H
export ACS_CHROME_BIN ACS_CHROME_PORT ACS_BROKER_PORT ACS_VNC_BASE ACS_NOVNC_BASE ACS_NOVNC_WEB
export ACS_PROFILE ACS_TMP ACS_RUN ACS_MANIFESTS ACS_LOGS ACS_BIN
export ACS_X11_UNIX_DIR ACS_X11_LOCK_DIR ACS_XVFB_BIN ACS_OPENBOX_BIN ACS_XCOMPMGR_BIN
export ACS_CHROME_CACHE_MAX_MB ACS_CHROME_DISK_CACHE_MB ACS_CHROME_MEDIA_CACHE_MB
export ACS_LOG_MAX_MB ACS_LOG_KEEP_MB ACS_TMP_MAX_AGE_HOURS
export ACS_METRICS_MIN_AGE_MIN ACS_METRICS_KEEP ACS_CRASHPAD_MAX_AGE_HOURS

mkdir -p "$ACS_PROFILE" "$ACS_TMP" "$ACS_RUN" "$ACS_MANIFESTS" "$ACS_LOGS"

# Parse a non-negative integer env override, falling back to default for
# missing/non-numeric values.
acs_int_env() {
  local name="$1" default="$2" value
  value="${!name:-}"
  if [[ "$value" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$value"
  else
    printf '%s\n' "$default"
  fi
}
