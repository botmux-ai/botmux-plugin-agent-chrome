#!/usr/bin/env bash
# Shared X display liveness probing and stale lock/socket recovery.
# Sourced by start-display.sh and start-chrome.sh.
#
# A socket path existing under /tmp/.X11-unix is NOT proof that an X server
# is alive: if Xvfb is killed or crashes, both /tmp/.X<n>-lock and the dead
# Unix socket can be left behind. The original "[ -e socket ]" check then made
# the stack believe the display was running forever, so Chrome failed with
# "Missing X server or $DISPLAY" and the service crash-looped.
#
# A display is considered usable only when its Unix socket accepts a
# connection. When it is not usable we inspect the lock file PID:
#   * PID alive and its command line belongs to an X server -> startup race or
#     hung server; wait briefly, but never remove that server's lock.
#   * PID dead / unreadable / reused by a non-X process -> stale; remove only
#     the lock and socket for THIS ACS_DISPLAY and let Xvfb restart.

acs_display_dnum() {
  local display="${ACS_DISPLAY:-:77}" dnum
  case "$display" in
    :[0-9]*) dnum="${display#:}" ;;
    *)
      echo "invalid ACS_DISPLAY (expected :<number>): $display" >&2
      return 1
      ;;
  esac
  case "$dnum" in '' | *[!0-9]*) return 1 ;; esac
  printf '%s\n' "$dnum"
}

acs_x11_unix_dir() { printf '%s\n' "${ACS_X11_UNIX_DIR:-/tmp/.X11-unix}"; }
acs_x11_lock_dir() { printf '%s\n' "${ACS_X11_LOCK_DIR:-/tmp}"; }

acs_x_socket_path() {
  local dnum
  dnum="$(acs_display_dnum)" || return 1
  printf '%s/X%s\n' "$(acs_x11_unix_dir)" "$dnum"
}

acs_x_lock_path() {
  local dnum
  dnum="$(acs_display_dnum)" || return 1
  printf '%s/.X%s-lock\n' "$(acs_x11_lock_dir)" "$dnum"
}

acs_lock_pid() {
  local lock="$1" pid
  [ -f "$lock" ] || return 1
  # X lock files contain the server PID followed by a newline (and may be
  # padded with spaces). Extract digits only.
  pid="$(head -c 64 "$lock" 2>/dev/null | tr -dc '0-9')"
  [ -n "$pid" ] || return 1
  printf '%s\n' "$pid"
}

acs_pid_alive() { kill -0 "$1" 2>/dev/null; }

acs_pid_is_xserver() {
  local pid="$1" cmdline
  kill -0 "$pid" 2>/dev/null || return 1
  if [ -r "/proc/$pid/cmdline" ]; then
    cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
    case "$cmdline" in
      *Xvfb* | *Xorg* | *Xwayland* | *Xephyr* | *Xnest* | *Xvnc*) return 0 ;;
      *) return 1 ;;
    esac
  fi
  # Without /proc (non-Linux) a live lock owner is authoritative.
  return 0
}

# connect(2) probe against the Unix socket. curl exit code 7 is
# CURLE_COULDNT_CONNECT (missing socket / ECONNREFUSED); every other code
# (52 empty reply, 56 reset, 28 timeout after connect, ...) means connect()
# succeeded, so a listener exists even though it speaks the X protocol rather
# than HTTP.
acs_socket_connectable() {
  local sock="$1" rc
  [ -S "$sock" ] || return 1
  if ! command -v curl >/dev/null 2>&1; then
    # Minimal fallback using bash's /dev/tcp does not support Unix sockets;
    # require the optional xdpyinfo when curl is unavailable.
    if command -v xdpyinfo >/dev/null 2>&1; then
      DISPLAY="$ACS_DISPLAY" xdpyinfo >/dev/null 2>&1
      return $?
    fi
    return 1
  fi
  curl -sS --max-time 1 --unix-socket "$sock" "http://127.0.0.1/" >/dev/null 2>&1
  rc=$?
  [ "$rc" -ne 7 ]
}

acs_xdpyinfo_ok() {
  command -v xdpyinfo >/dev/null 2>&1 || return 1
  DISPLAY="$ACS_DISPLAY" xdpyinfo >/dev/null 2>&1
}

# Returns 0 when a live X server is reachable on ACS_DISPLAY.
acs_display_alive() {
  local sock
  sock="$(acs_x_socket_path)" || return 1
  acs_socket_connectable "$sock"
}

# Remove stale artifacts for ACS_DISPLAY only. Returns 0 when it is safe to
# start a new Xvfb (nothing was stale, or stale files were removed), and 1
# when a live X server owns the lock but its socket is not yet usable.
acs_reclaim_stale_display() {
  local sock lock pid i retries interval
  sock="$(acs_x_socket_path)" || return 1
  lock="$(acs_x_lock_path)" || return 1
  retries="${ACS_X_WAIT_RETRIES:-50}"
  interval="${ACS_X_WAIT_INTERVAL:-0.1}"

  if acs_socket_connectable "$sock"; then
    return 0
  fi

  if [ -e "$lock" ]; then
    pid="$(acs_lock_pid "$lock" || true)"
    if [ -n "$pid" ] && acs_pid_is_xserver "$pid"; then
      # Xvfb creates the lock before the socket; wait for the socket to come
      # up instead of deleting a live server's lock.
      for i in $(seq 1 "$retries"); do
        acs_socket_connectable "$sock" && return 0
        sleep "$interval"
      done
      echo "[display] X server pid $pid is alive but $sock is not connectable; leaving its lock untouched" >&2
      return 1
    fi
    echo "[display] removing stale lock $lock (pid ${pid:-unknown} is not a live X server)"
    rm -f "$lock"
  fi

  if [ -e "$sock" ] || [ -S "$sock" ]; then
    echo "[display] removing stale X socket $sock"
    rm -f "$sock"
  fi
  return 0
}

# Remove lock/socket artifacts left by an Xvfb process we started and have
# since terminated. The lock PID is double-checked against the known child so
# an instance owned by another process is never deleted. Returns 0 when the
# artifacts are gone (or were already absent), 1 when left untouched because
# the socket is live or the lock owner differs.
acs_remove_own_xvfb_artifacts() {
  local xp="$1" sock lock pid
  sock="$(acs_x_socket_path)" || return 1
  lock="$(acs_x_lock_path)" || return 1

  if acs_socket_connectable "$sock"; then
    echo "[display] $sock is connectable; leaving display artifacts in place" >&2
    return 1
  fi

  if [ -e "$lock" ]; then
    pid="$(acs_lock_pid "$lock" || true)"
    if [ "$pid" = "$xp" ]; then
      rm -f "$lock" "$sock" 2>/dev/null || true
      echo "[display] removed stale lock/socket left by Xvfb pid $xp" >&2
      return 0
    fi
    echo "[display] lock owner pid ${pid:-unknown} differs from Xvfb pid $xp; leaving it untouched" >&2
    return 1
  fi

  rm -f "$sock" 2>/dev/null || true
  return 0
}

# Launch Xvfb and wait until its socket is connectable, failing fast if the
# child dies. ACS_LOGS must be set by env.sh.
acs_start_xvfb() {
  local xvfb_bin="${ACS_XVFB_BIN:-Xvfb}" sock xp i code retries interval
  sock="$(acs_x_socket_path)" || return 1
  retries="${ACS_X_WAIT_RETRIES:-100}"
  interval="${ACS_X_WAIT_INTERVAL:-0.1}"

  if ! command -v "$xvfb_bin" >/dev/null 2>&1; then
    echo "[display] ERROR: Xvfb executable not found: $xvfb_bin" >&2
    echo "[display] install Xvfb (e.g. apt-get install xvfb) or set ACS_XVFB_BIN" >&2
    return 127
  fi

  mkdir -p "$(dirname "$sock")" "$(acs_x11_lock_dir)" 2>/dev/null || true

  echo "[display] starting Xvfb $ACS_DISPLAY ${ACS_SCREEN_W}x${ACS_SCREEN_H}x24"
  "$xvfb_bin" "$ACS_DISPLAY" -screen 0 \
    "${ACS_SCREEN_W}x${ACS_SCREEN_H}x24" \
    -ac +extension RANDR +extension GLX +render -nolisten tcp \
    >"$ACS_LOGS/xvfb.log" 2>&1 &
  xp=$!

  for i in $(seq 1 "$retries"); do
    if ! kill -0 "$xp" 2>/dev/null; then
      code=0
      wait "$xp" 2>/dev/null || code=$?
      echo "[display] Xvfb exited early (code $code); tail of $ACS_LOGS/xvfb.log:" >&2
      tail -n 40 "$ACS_LOGS/xvfb.log" >&2 || true
      # The dead child may have left its lock behind; remove it only when it
      # still identifies this exact pid.
      acs_remove_own_xvfb_artifacts "$xp" || true
      return 1
    fi
    if acs_socket_connectable "$sock"; then
      echo "[display] Xvfb ready on $ACS_DISPLAY (pid $xp)"
      return 0
    fi
    sleep "$interval"
  done

  echo "[display] Xvfb did not become ready within $((retries * 100))ms; terminating pid $xp" >&2
  tail -n 40 "$ACS_LOGS/xvfb.log" >&2 || true

  # A hung Xvfb that stays alive would keep the lock and block every later
  # self-heal attempt. Terminate and reap this child before touching artifacts.
  kill "$xp" 2>/dev/null || true
  for _ in $(seq 1 20); do
    kill -0 "$xp" 2>/dev/null || break
    sleep 0.05
  done
  if kill -0 "$xp" 2>/dev/null; then
    kill -KILL "$xp" 2>/dev/null || true
  fi
  wait "$xp" 2>/dev/null || true

  acs_remove_own_xvfb_artifacts "$xp" || true
  return 1
}
