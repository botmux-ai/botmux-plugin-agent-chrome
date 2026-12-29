#!/usr/bin/env bash
# Agent Chrome disk hygiene.
#
# Two modes:
#   prelaunch  - run by start-chrome.sh before a browser is launched. When no
#                Chrome process owns ACS_PROFILE, all stateless products are
#                reclaimed: BrowserMetrics/*.pma, Crashpad dumps, shader caches
#                and over-size HTTP/Code caches.
#   runtime    - safe to run periodically while Chrome is running. Only
#                unopened/aged BrowserMetrics .pma files and old crash dumps
#                are removed; active caches are left alone.
#
# Hard invariant: login state and personal session data are NEVER deleted.
# Only the explicit cache/metrics/crash/tmp/log paths below are touched. In
# particular Cookies*, Login Data*, Local Storage, Session Storage, Sessions,
# IndexedDB, Web Data*, Preferences, Secure Preferences and the top-level
# "Local State" file are outside every cleanup target.
#
# The script is best-effort: it always exits 0 so cleanup problems can never
# block Chrome startup.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=env.sh
source "$SCRIPT_DIR/env.sh"

# env.sh enables errexit; disk cleanup is best-effort and must never abort the
# Chrome launch or the periodic runner tick.
set +e

MODE="${1:-prelaunch}"
case "$MODE" in
  prelaunch | runtime) ;;
  *)
    echo "usage: cleanup.sh [prelaunch|runtime]" >&2
    exit 2
    ;;
esac

CACHE_MAX_MB="$(acs_int_env ACS_CHROME_CACHE_MAX_MB 256)"
LOG_MAX_MB="$(acs_int_env ACS_LOG_MAX_MB 10)"
LOG_KEEP_MB="$(acs_int_env ACS_LOG_KEEP_MB 2)"
TMP_AGE_HOURS="$(acs_int_env ACS_TMP_MAX_AGE_HOURS 24)"
METRICS_MIN_AGE_MIN="$(acs_int_env ACS_METRICS_MIN_AGE_MIN 10)"
METRICS_KEEP="$(acs_int_env ACS_METRICS_KEEP 2)"
CRASHPAD_AGE_HOURS="$(acs_int_env ACS_CRASHPAD_MAX_AGE_HOURS 1)"

PROFILE="$ACS_PROFILE"
LOGS="$ACS_LOGS"
TMPDIR_TO_CLEAN="$ACS_TMP"

# /proc/<pid>/fd symlinks report the canonical target path. If ACS_PROFILE is
# reached through a symlink/bind mount (common for /root or session tmp dirs),
# canonicalize for fd matching while keeping the configured path for process
# cmdline matching.
acs_canonical() {
  readlink -f -- "$1" 2>/dev/null || printf '%s' "$1"
}
PROFILE_REAL="$(acs_canonical "$PROFILE")"

acs_note() { echo "[cleanup] $*"; }

# Returns 0 if a Chrome main process with this exact --user-data-dir is alive.
# Prefer pgrep/ps (fast); only fall back to a /proc sweep on minimal hosts,
# where scanning every cmdline with fork+exec per PID can take many seconds on
# a busy machine. Both the configured and canonical paths are matched because
# the two may differ through a symlink/bind mount.
acs_chrome_running() {
  local needle proc cmdline arg
  local needles=("--user-data-dir=$PROFILE")
  if [ -n "${PROFILE_REAL:-}" ] && [ "$PROFILE_REAL" != "$PROFILE" ]; then
    needles+=("--user-data-dir=$PROFILE_REAL")
  fi
  if command -v pgrep >/dev/null 2>&1; then
    for needle in "${needles[@]}"; do
      pgrep -f -- "$needle" >/dev/null 2>&1 && return 0
    done
    return 1
  fi
  if command -v ps >/dev/null 2>&1; then
    for needle in "${needles[@]}"; do
      ps -eo args= 2>/dev/null | grep -F -- "$needle" >/dev/null 2>&1 && return 0
    done
    return 1
  fi
  for proc in /proc/[0-9]*; do
    [ -r "$proc/cmdline" ] || continue
    cmdline="$(tr '\0' '\n' < "$proc/cmdline" 2>/dev/null || true)"
    while IFS= read -r arg; do
      for needle in "${needles[@]}"; do
        [ "$arg" = "$needle" ] && return 0
      done
    done <<< "$cmdline"
  done
  return 1
}

# Truncate an oversized log while keeping its newest tail. Writers that keep
# the file open may continue at their old offset; the copy-truncate still
# releases allocated blocks immediately and bounds growth on every launch.
acs_rotate_log() {
  local file="$1" max_bytes keep_bytes size tmp
  [ -f "$file" ] && [ ! -L "$file" ] || return 0
  size="$(stat -c '%s' "$file" 2>/dev/null || echo 0)"
  max_bytes=$((LOG_MAX_MB * 1024 * 1024))
  [ "$size" -gt "$max_bytes" ] || return 0
  keep_bytes=$((LOG_KEEP_MB * 1024 * 1024))
  tmp="$file.__tail.$$"
  if [ "$keep_bytes" -gt 0 ]; then
    tail -c "$keep_bytes" "$file" > "$tmp" 2>/dev/null || { rm -f "$tmp"; return 0; }
    cat "$tmp" > "$file" 2>/dev/null || true
    rm -f "$tmp"
  else
    : > "$file" 2>/dev/null || true
  fi
  acs_note "rotated $file (was ${size} bytes)"
}

acs_clean_logs() {
  [ "$LOG_MAX_MB" -gt 0 ] || return 0
  local f
  shopt -s nullglob
  for f in "$LOGS"/*.log; do
    acs_rotate_log "$f"
  done
  shopt -u nullglob
}

acs_clean_tmp() {
  [ "$TMP_AGE_HOURS" -gt 0 ] || return 0
  [ -d "$TMPDIR_TO_CLEAN" ] || return 0
  # -depth so old directory trees are removed bottom-up; the tmp root itself
  # is never matched (mindepth 1).
  find "$TMPDIR_TO_CLEAN" -mindepth 1 -depth \
    -mmin "+$((TMP_AGE_HOURS * 60))" -delete 2>/dev/null || true
}

# Filled with absolute paths of BrowserMetrics files currently held open by
# any process (Chrome's active .pma handle). Match both the configured and
# canonical prefix because /proc fd targets are resolved paths.
acs_open_metrics_targets() {
  {
    find /proc/[0-9]*/fd \
      \( -lname "*$PROFILE/BrowserMetrics/*" \
         -o -lname "*$PROFILE_REAL/BrowserMetrics/*" \) \
      -print 2>/dev/null \
      | while IFS= read -r fd; do
          readlink "$fd" 2>/dev/null || true
        done \
      | sort -u
  } || true
}

acs_file_is_open() {
  local file="$1" file_real
  [ -n "${open_targets:-}" ] || return 1
  if grep -Fxq -- "$file" <<< "$open_targets"; then
    return 0
  fi
  file_real="$(acs_canonical "$file")"
  if [ "$file_real" != "$file" ] && grep -Fxq -- "$file_real" <<< "$open_targets"; then
    return 0
  fi
  return 1
}

acs_clean_browser_metrics_prelaunch() {
  local dir="$PROFILE/BrowserMetrics"
  [ -d "$dir" ] || return 0
  local count
  count="$(find "$dir" -maxdepth 1 -type f -name '*.pma' 2>/dev/null | wc -l | tr -d ' ')"
  [ "$count" -gt 0 ] && acs_note "removing $count historical BrowserMetrics .pma file(s)"
  find "$dir" -maxdepth 1 -type f -name '*.pma' -delete 2>/dev/null || true
}

acs_clean_browser_metrics_runtime() {
  local dir="$PROFILE/BrowserMetrics"
  [ -d "$dir" ] || return 0

  local open_targets
  open_targets="$(acs_open_metrics_targets)"

  # Newest files first; the newest METRICS_KEEP are retained as a safety margin.
  local files=()
  while IFS= read -r line; do
    [ -n "$line" ] && files+=("$line")
  done < <(find "$dir" -maxdepth 1 -type f -name '*.pma' \
    -printf '%T@ %p\n' 2>/dev/null | sort -rn | cut -d' ' -f2-)

  local now idx file mtime age_sec removed=0
  now="$(date +%s)"
  idx=0
  for file in "${files[@]:-}"; do
    [ -n "$file" ] || continue
    idx=$((idx + 1))
    [ "$idx" -le "$METRICS_KEEP" ] && continue

    mtime="$(stat -c %Y "$file" 2>/dev/null || echo 0)"
    age_sec=$((now - mtime))
    if [ "$METRICS_MIN_AGE_MIN" -gt 0 ] && \
       [ "$age_sec" -lt "$((METRICS_MIN_AGE_MIN * 60))" ]; then
      continue
    fi

    # Never unlink a file that is still open by a live process.
    if acs_file_is_open "$file"; then
      continue
    fi

    rm -f -- "$file" 2>/dev/null && removed=$((removed + 1))
  done
  [ "$removed" -gt 0 ] && acs_note "runtime removed $removed aged BrowserMetrics .pma file(s)"
}

acs_clean_crashpad_prelaunch() {
  local dir="$PROFILE/Crashpad"
  [ -d "$dir" ] || return 0
  acs_note "clearing Crashpad reports/database at $dir"
  find "$dir" -mindepth 1 -delete 2>/dev/null || true
}

acs_clean_crashpad_runtime() {
  local base="$PROFILE/Crashpad" sub
  [ -d "$base" ] || return 0
  for sub in reports completed; do
    [ -d "$base/$sub" ] || continue
    find "$base/$sub" -type f \
      -mmin "+$((CRASHPAD_AGE_HOURS * 60))" -delete 2>/dev/null || true
  done
}

acs_clean_shader_caches() {
  local rel
  for rel in \
    ShaderCache \
    GrShaderCache \
    GraphiteDawnCache \
    Default/GPUCache \
    Default/DawnWebGPUCache \
    Default/DawnGraphiteCache; do
    [ -e "$PROFILE/$rel" ] || continue
    rm -rf -- "$PROFILE/$rel" 2>/dev/null || true
  done
}

acs_clean_http_caches() {
  [ "$CACHE_MAX_MB" -gt 0 ] || return 0
  local rel dir size_mb
  for rel in "Default/Cache" "Default/Code Cache"; do
    dir="$PROFILE/$rel"
    [ -d "$dir" ] || continue
    size_mb="$(du -sm "$dir" 2>/dev/null | awk '{print $1}' || echo 0)"
    size_mb="${size_mb:-0}"
    if [ "$size_mb" -gt "$CACHE_MAX_MB" ]; then
      acs_note "$rel is ${size_mb} MiB > ${CACHE_MAX_MB} MiB limit; clearing contents"
      # Delete contents but keep the cache directory itself (Chrome expects it).
      find "$dir" -mindepth 1 -delete 2>/dev/null || true
    fi
  done
}

acs_clean_logs
acs_clean_tmp

if [ "$MODE" = "prelaunch" ]; then
  if acs_chrome_running; then
    acs_note "Chrome still owns $PROFILE; skipping profile cache/metrics wipe"
  else
    acs_clean_browser_metrics_prelaunch
    acs_clean_crashpad_prelaunch
    acs_clean_shader_caches
    acs_clean_http_caches
  fi
else
  acs_clean_browser_metrics_runtime
  acs_clean_crashpad_runtime
fi

exit 0
