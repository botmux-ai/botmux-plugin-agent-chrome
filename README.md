# Agent Chrome Plugin

Botmux plugin packaging for ACS — Agent Chrome Stack. It provides one shared
headful Chrome instance, per-session CDP isolation, and two noVNC viewing modes
for each agent CLI session: Follow Agent and Free Browsing.

GitHub: https://github.com/botmux-ai/botmux-plugin-agent-chrome

The original ACS scripts are kept under `bin/` and `lib/`. Runtime state such as
Chrome profile, logs, screenshots, and manifests is intentionally excluded from
this repository and generated under the installed plugin directory.

## Requirements

- Linux with Node.js 20+, npm, Botmux, and Chrome or Chromium.
- Xvfb, openbox, xcompmgr, wmctrl, x11vnc, websockify, xdotool,
  ImageMagick, and curl.

The noVNC browser client is bundled into the plugin so its low-latency cursor
can be scaled with the embedded Dashboard viewport.

`chrome-devtools-mcp@1.5.0` is a pinned build input vendored into the plugin's
self-contained `dist/`. MCP startup uses that bundled runtime and does not keep
`node_modules`, run `npx`, or access the npm registry on each Codex session. The launcher also selects a Node.js
`>=20.19.0` executable instead of inheriting a potentially stale Node.js from a
long-running Codex daemon. Set `ACS_NODE_BIN` to override that selection.

On Debian or Ubuntu, install the system tools with:

```bash
sudo apt-get update
sudo apt-get install -y xvfb openbox xcompmgr wmctrl x11vnc websockify \
  xdotool imagemagick curl
```

Chrome is detected from common install locations (`/opt/google/chrome/chrome`,
`/usr/lib/chromium/chromium`, `/usr/bin/chromium`) and the
`google-chrome-stable` / `google-chrome` / `chromium` command names. Override
it when needed:

```bash
export ACS_CHROME_BIN=/path/to/chrome
```

## Install From npm

Botmux expands the official short id to `@botmux-ai/plugin-agent-chrome`:

```bash
botmux plugin install agent-chrome
botmux plugin enable agent-chrome
botmux plugin service start agent-chrome
botmux agent-chrome:status
```

## Install From The `.tgz`

Use a `file:` URL so Botmux lets npm unpack the tarball and persist only its
self-contained `dist/` runtime:

```bash
botmux plugin install "file:/absolute/path/botmux-ai-plugin-agent-chrome-0.2.0.tgz"
botmux plugin enable agent-chrome
botmux plugin service start agent-chrome
botmux plugin service status
botmux agent-chrome:status
```

If Chrome was not auto-detected, pass the override when starting or restarting
the service:

```bash
ACS_CHROME_BIN=/path/to/chrome botmux plugin service restart agent-chrome
```

After enable, botmux materializes:

- Skill: `agent-chrome`
- MCP server: `agent-chrome`
- CLI command: `botmux agent-chrome:status`
- Dashboard page under Plugins
- Auto PM2 service that can also be controlled by CLI/Dashboard

The service uses `auto` mode. `botmux start` and the start phase of
`botmux restart` ensure the Xvfb + Chrome + broker stack is running. A normal
`botmux stop` leaves it running; use `botmux stop --with-plugin` when the plugin
service should stop with the core. It remains controllable from Dashboard and
with `botmux plugin service start|stop|restart agent-chrome`.

Profile, session manifests, and logs live under `~/.agent-chrome` by default,
separate from the replaceable plugin runtime. Before reinstalling, updating, or
uninstalling the plugin, stop its service explicitly:

```bash
botmux plugin service stop agent-chrome
```

Botmux rejects the lifecycle operation while the service is still running; it
does not stop the service implicitly.

### Crash-loop resilience and disk hygiene

The display layer verifies that the X11 socket actually accepts connections and
inspects the PID in `/tmp/.X<N>-lock`. A stale lock/socket left by a killed
Xvfb is removed for the configured `ACS_DISPLAY` only; a lock owned by a live X
server is never deleted. If Xvfb is missing or exits immediately, startup fails
with the `xvfb.log` tail instead of falsely reporting "already running".
`openbox` and `xcompmgr` are optional: when absent they are skipped with a
clear notice rather than printing `command not found`.

Chrome launches with crash reporting, Breakpad, component updates and
background networking disabled, and bounded cache sizes
(`ACS_CHROME_DISK_CACHE_MB=128`, `ACS_CHROME_MEDIA_CACHE_MB=64`). Before launch,
`bin/cleanup.sh prelaunch` reclaims stateless products; while the service runs
it is invoked periodically (`ACS_CLEANUP_INTERVAL_MS`, default one hour):

- `BrowserMetrics/*.pma` (historical files before launch; aged, unopened files
  at runtime, keeping the newest `ACS_METRICS_KEEP=2`)
- `Crashpad/` dumps and shader/GPU caches
- `Default/Cache` and `Default/Code Cache` when they exceed
  `ACS_CHROME_CACHE_MAX_MB` (default 256 MiB; `0` disables the cap)
- files older than `ACS_TMP_MAX_AGE_HOURS` (default 24h) in `ACS_TMP`
- `ACS_LOGS/*.log` larger than `ACS_LOG_MAX_MB` (default 10 MiB), keeping the
  `ACS_LOG_KEEP_MB` tail (default 2 MiB)

Login state is never removed: Cookies, Login Data, Local/Session Storage,
Sessions, IndexedDB, Web Data, Preferences, Secure Preferences and the
top-level `Local State` file are outside every cleanup target.

The service runner records consecutive startup failures in
`$ACS_RUN/start-failure-state.json` and backs off
`2s → 5s → 15s → 30s → 60s` before exiting for the external supervisor to
restart it. The delay is interrupted immediately by SIGINT/SIGTERM, and the
counter resets after a stable health window (`ACS_HEALTHY_RESET_MS`, default
60s). The schedule and intervals are overridable via
`ACS_BACKOFF_SCHEDULE_MS`, `ACS_HEALTH_CHECK_INTERVAL_MS` and
`ACS_CLEANUP_INTERVAL_MS`.

Note: on current Chromium builds, `BrowserMetrics-*.pma` files are created
during early startup (even when the X server is unreachable) and are not fully
suppressed by `--disable-metrics`; the pre-launch and periodic cleanup above
is the guaranteed bound.

Start a new Codex/agent session after enabling the plugin so it reloads the
`agent-chrome` MCP configuration and skill.

Open the Agent Chrome page from the Botmux Dashboard after an agent creates its
first browser page. The page joins each browser connection to its Botmux CLI
session and provides:

- A session list, with the Bot name and CLI shown as secondary context.
- **Follow Agent**, which tracks the page currently operated by the agent.
- **Free Browsing**, which keeps one stable noVNC URL while you switch among the
  pages owned by that session.
- View-only mode by default, with an explicit switch for keyboard and mouse
  input.
- Copy-link and independent-window actions for the current noVNC stream.

The independent-window action currently opens the raw noVNC view. A dedicated
standalone viewer with its own page switcher is intentionally deferred.

## Local Development

Build and test use [Bun 1.5](https://bun.sh/) (`packageManager` is pinned to
`bun@1.5.0`); the packaged CJS runtime is also verified under Node 22+.

```bash
bun install --frozen-lockfile
bun run build      # Bun.build -> dist/（Node 入口 target:node + CJS，Dashboard/noVNC target:browser + ESM）
bun run validate   # dist 结构与契约标记校验
bun test           # 单元 + 集成（hermetic，假 Chrome/临时目录）；主机 e2e 默认 skip
bun run test       # build + validate + unit/integration（等价 prepublishOnly）
botmux plugin install . --link
botmux plugin enable agent-chrome
botmux plugin service start agent-chrome
botmux agent-chrome:status
```

`bun.lock` only references the public `https://registry.npmjs.org/` registry and
passes a fresh empty-cache `bun install --frozen-lockfile --no-cache`.

Publish from the repository root with `npm publish` (OIDC Trusted Publishing via
the `publish.yml` tag workflow). The root `package.json` is the npm envelope;
Botmux installs only `dist/`.

## ACS Architecture

ACS provides:

- Single shared Chrome profile for live login reuse.
- Stable Botmux session binding and per-session target filtering.
- Per-session kiosk windows and noVNC views.
- MCP connection through `bin/mcp-launch.sh`.
- Structured native browser-session tools through the Agent Chrome MCP.

Default ports:

- Xvfb: `:77`
- Chrome DevTools: `127.0.0.1:9223`
- ACS broker: `9300`
- per-session VNC: `5910+`
- per-session noVNC: `6090+`

## Runtime Commands

```bash
bash bin/acs-up.sh
bash bin/acs-down.sh --all
curl http://127.0.0.1:9300/health
curl http://127.0.0.1:9300/sessions
```

### Remote access

The broker listens on all interfaces, but only local processes (loopback, no
`Origin` header) are trusted. Remote or browser requests to the dashboard,
`/sessions` and `/s/*` need `?token=<admin token>`; the token is generated in
`~/.agent-chrome/admin-token` (override with `ACS_ADMIN_TOKEN_FILE` or
`ACS_ADMIN_TOKEN`). CDP WebSockets are never accepted remotely.

noVNC links stay protected by the VNC password (see "VNC Access Control") and
don't contain the admin token, so sharing one doesn't expose the dashboard or
browser control. Before this gate, `/sessions` handed out every noVNC URL
(password included) and session token to anyone who could reach the port.

The Agent Chrome MCP adds two session-scoped tools alongside the standard Chrome
DevTools tools:

- `browser_session_info`
- `browser_session_set_writable`

Four entry tools require the exact current Botmux `<session_id>` in a
`sessionId` argument: `list_pages`, `new_page`, `browser_session_info`, and
`browser_session_set_writable`. The wrapper consumes that argument, binds its
short-lived MCP transport to the stable Botmux session, and does not forward the
extra argument to the upstream Chrome DevTools MCP. All other Chrome tools reuse
the established binding. The stable session id is identity only; broker access
continues to use a separate random transport token.

If the CLI/MCP process reconnects, a new transport can rebind to the same
`sessionId` during the broker grace period, preserving its pages and noVNC view.
`browser_session_info` includes both follow and free-view noVNC URLs.

`bin/browser-session` remains available for operator diagnostics only and
requires an explicit `ACS_SESSION_TOKEN`. Agents should use the MCP tools.

Stop or restart the browser stack with:

```bash
botmux plugin service stop agent-chrome
botmux plugin service restart agent-chrome
```

The broker overview and per-session noVNC ports expose browser-session metadata
and interactive views. Keep ports `9300` and `6090+` on a trusted network or
restrict them with the host firewall.

## VNC Access Control

Per-session x11vnc no longer runs with `-nopw`: on first start the broker
generates a random 16-character password and persists it under
`<ACS_DATA_ROOT>/private/` (`vnc-password.txt` in plain text with mode `0600`,
plus the `x11vnc -storepasswd` obfuscated file used by `-rfbauth`). The same
password is reused across restarts; override it with `ACS_VNC_PASSWORD`.

The noVNC URL returned by `browser_session_info` carries the password in the
URL fragment (`#password=...`), so the viewer connects and authenticates
without a prompt while the password stays out of server-side access logs.
Treat the noVNC URL itself as a secret: anyone with the link can view and (in
Free Browsing / writable mode) control the session desktop.

If `x11vnc -storepasswd` is unavailable, the broker falls back to the
`-passwd` argument (still authenticated, but visible in the process list).

## Test Coverage From ACS

The hermetic gate suite is migrated to `bun:test` under `test/unit` and
`test/integration` (cursor scaling, runtime-home layout, MCP launcher/merge,
stable session binding, broker binding/remote access, VNC password lifecycle,
dashboard copy helper, and tarball packaging with Node + Bun dual-runtime
probes, MCP handshake, and a service-runner process smoke). It uses fake Chrome
and temporary directories and needs no real X/Chrome.

The original full-stack ACS scenarios are preserved as `test/check-*.js` and
require Chrome, Xvfb, xdotool, x11vnc, websockify, and the local runtime:

- `check-dpr.js`
- `check-window-map.js`
- `check-isolation.js`
- `check-vnc.js`
- `check-puppeteer.js`
- `check-writable-toggle.js`
- `check-view-modes.js`
- `check-3session.js`
- `check-concurrent-create.js`
- `check-mcp-e2e.js`

They are collected by `test/e2e/host-stack.test.ts` but skipped unless
`ACS_RUN_HOST_E2E=1` and a broker is reachable; `test/run-all.sh` remains the
direct host-stack orchestrator.
