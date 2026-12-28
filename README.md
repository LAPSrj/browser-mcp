# browser-mcp

A real browser for AI agents — an MCP (Model Context Protocol) server that
exposes navigation, interaction, inspection, and capture primitives built on
[Playwright](https://playwright.dev/). Extensible via domain plugins.

Features:

- **User-replicable core.** Every core tool corresponds to something a human
  can do in a browser: navigate, click, type, hover, scroll, read text,
  upload files, open tabs, capture screenshots, save PDFs.
- **Persistent sessions.** `open_session` → use the same page across many
  tool calls → `close_session`. Idle and wall-clock TTLs keep sessions from
  outliving their usefulness; every session dies with the MCP server.
- **Video recording.** Sessions opened with `record_video: true` capture a
  `.webm` per tab. Wall-clock TTL is clamped short on purpose so you can't
  accidentally record a 30-min video.
- **Trace recording.** Start and stop Playwright tracing around any set of
  actions in a session — returns a `trace.zip` you can scrub through in
  Playwright's Trace Viewer.
- **Plugin system.** Dev-only inspection, WordPress auth, and Gutenberg
  workflows live in separate plugins you opt into via an env var.
- **Multi-browser.** Chromium, Firefox, and WebKit for one-shot calls and
  persistent sessions alike. Optional BrowserStack for remote desktop browsers
  (any OS) and real iOS Safari devices, with Local tunneling to test
  private / localhost URLs.

## Upgrading

Each minor and major version has a
[GitHub release](https://github.com/LAPSrj/browser-mcp/releases) whose notes
list what changed since the previous release, and for breaking changes, how
to update your calls. Read them with `gh release view v<version> --repo LAPSrj/browser-mcp`.

## Install

```bash
bun install              # or npm install / pnpm install
npx playwright install chromium   # or `playwright install` for all three
bun run build
```

On Linux with glibc, the build also copies a small native addon to
`dist/trim.node`. The server uses it to give freed memory back to the OS
after 15 seconds without tool calls. A server that captured large pages
otherwise stays about 100 MB bigger until it exits. x64 uses the prebuilt
file in `native/prebuilt/`, and other CPUs compile `native/trim.c` when gcc
is installed. On other systems, or without gcc, the step is skipped and the
server works the same.

## Use as an MCP server

Add to your MCP client configuration (e.g. Claude Desktop's
`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "browser": {
      "command": "node",
      "args": ["/absolute/path/to/browser-mcp/dist/index.js"],
      "env": {
        "BROWSER_MCP_BASE_URL": "https://mysite.com",
        "BROWSER_MCP_OUTPUT_DIR": ".browser",
        "BROWSER_MCP_PLUGINS": "dev"
      }
    }
  }
}
```

Only the core primitives load by default. Enable plugins with
`BROWSER_MCP_PLUGINS` (comma-separated, dependency-ordered).

## Use from the command line

Every page tool is runnable directly, with `--url` to open a one-shot browser:

```bash
# One-shot (spins up a browser, runs one action, shuts down)
node dist/index.js navigate --url=https://example.com
node dist/index.js screenshot --url=https://example.com --selector=h1
node dist/index.js screenshot --url=https://example.com --full_page=true
node dist/index.js screenshot --url=https://example.com \
  --browsers='["chromium","webkit"]' --viewports='[{"width":390,"height":844,"label":"phone"},{"width":1440,"height":900}]'

# With a plugin
BROWSER_MCP_PLUGINS=dev node dist/index.js evaluate_script \
  --url=https://example.com --script="return document.title"
BROWSER_MCP_PLUGINS=dev node dist/index.js compare \
  --actual='{"url":"https://example.com"}' --expected='{"image":"design.png"}'
```

`--help` lists every tool.

Option names are the tool's snake_case parameter names. A camelCase name at the
top level (`--fullPage`) is mapped to its snake_case form; nested keys inside
a JSON value aren't mapped. JSON values work as-is:
`--viewports='[{"width":375,"height":812}]'`.

> **Note on sessions via CLI.** `open_session` creates a session inside the
> current process. That session dies with the CLI invocation, so multi-call
> session flows are MCP-only. CLI use is best for one-shot tools.

## Core

### Session lifecycle

| Tool | Purpose |
|---|---|
| `open_session` | Start a persistent browser session. Returns `session_id`, `active_tab_id` (the first tab's id, like `tab7`), `viewport` and `tabs[]`. Optional `browser`, `viewport`, `url`, `user_agent`, `locale`, `timezone`, `record_video`, `idle_ttl_ms`, `wall_ttl_ms`, `output_dir`, `headless`, `attach_cdp`, `auto_launch`, `executable_path`, `user_data_dir`, `restore_previous_tabs`, `ignore_https_errors`, `has_touch`, `reduced_motion`, `color_scheme`, `forced_colors`, `contrast`, `human_behavior`, `download_dir`, `init_script`, `use_browser_stack`, `browser_stack_os`, `browser_stack_os_version`, `browser_stack_device`, `browser_stack_local`, `browser_stack_local_log`, `snapshot`, `use`. |
| `emulate_media` | Set the reduced motion, color scheme, forced colors and contrast preferences every tab of a session reports. See [Media preferences](#media-preferences-emulate_media). |
| `close_session` | Close a session by id. Returns video paths if recording was on. `save: true` first returns a `snapshot` of the session's storage state (cookies, localStorage, sessionStorage, the active tab's URL and page size, and the launch options) that `open_session({ snapshot })` reopens as a new session; for human-in-loop handovers (captcha / MFA solved in a separate headed window). `save` isn't supported on `attach_cdp` sessions or while recording video / tracing. `kill_browser: true` also kills an `attach_cdp` browser's process tree (`force` to do it while other servers are attached). |
| `list_sessions` | List open sessions with their tabs (url, page size), TTLs, and next expiry. With `session_id`, return that session alone plus `shared_browser` (for `attach_cdp`: the shared browser's ports, root pid, attached sessions, how this server attached, own and orphan tab counts, peer count; `null` otherwise). |
| `set_window` | Show or hide an `attach_cdp` browser's window (Windows). See [Hidden window](#sessions--cdp-attach-mode). |

#### Choosing the page

Every tool that works on a page (`navigate`, `click`, `type_text`,
`press_key`, `hover`, `scroll`, `drag`, `select_option`, `check`,
`upload_file`, `wait`, `dom_query`, `page_metadata`, `screenshot`,
`save_page`, and every page tool of the plugins) picks its page with the same
fields:

| Field | Meaning |
|---|---|
| `url` | Without `session_id` or `tab_id`: open a one-shot browser at this URL. With one: navigate that tab here first (the result notes where it went). |
| `session_id` | Use this session's active tab. |
| `tab_id` | Use this tab. Tab ids are unique across all sessions of a server, so `tab_id` works alone. Tab ids look like `tab7`; read the first tab's from `open_session`'s `active_tab_id`, and any session's from `tabs[]`. |
| `viewport` | One-shot: the page size (default 1440x900). With `tab_id`: resize that tab. With only `session_id`: resize every tab of the session and the tabs it opens later. The size stays for later calls. `attach_cdp` tabs have the browser window's size until a call sets one. |
| `actions`, `wait_for_network_idle`, `delay` | Steps to run after the page loads (see [Actions](#actions)), whether to wait for the network to go idle after loading `url` (default true), and extra ms to wait after the actions. |
| `browser`, `init_script`, `keep_session`, `use_browser_stack`, `browser_stack_*`, `has_touch`, `use` | Only when the call opens a browser. With `session_id` or `tab_id` they are an error that names `open_session`, and nothing runs. |

Interaction tools work with `url` too, in a one-shot browser. The browser
closes when the call ends, so what the call changed on the page is gone, and
the result says so. `keep_session: true` keeps the browser open as a session
and returns its `session_id` and `tab_id` (it counts toward
`BROWSER_MCP_MAX_SESSIONS`; close it with `close_session`). A one-shot call to
a site where an open session already has a tab notes that session and tab,
because the one-shot browser has none of its cookies.

A call on a closed session or tab fails with when and why it closed
(`close_session`, `idle_ttl_ms`, `wall_ttl_ms`, the browser closed or crashed,
the tab closed).

Every selector takes the full syntax (CSS, `role=`, `text=`, ` >>> ` into
iframes). The exceptions are `watches` (`selector`, `logged_in_selector`) and
`axe_audit`'s `include` / `exclude`, because the page reads those with its
own script. A selector that matches several elements acts on the first, and
the result reports `match_count`.

Every parameter and result key is snake_case. The main result is always
`content[0]`. Notes and warnings (a capture taken while content was still
animating, a navigation, a resized tab, a one-shot browser closing) follow it
as separate text parts.

#### Touch devices (`has_touch`)

Without it, every page is a desktop with a fine pointer and hover, at any
viewport width, so CSS inside `@media (pointer: coarse)`,
`(any-pointer: coarse)` or `(hover: none)` never applies. `has_touch: true`
emulates a touchscreen so those queries match, for example to measure
touch-target sizes at a phone viewport. It's accepted by `open_session` and by
every call that opens a one-shot browser, in Chromium, Firefox and WebKit,
and the `close_session` snapshot keeps it. It sets up a new browser context,
so it's an error with `session_id` or `tab_id` and rejected with
`attach_cdp`. A real BrowserStack device is already touch and ignores it.

#### Media preferences (`emulate_media`)

`emulate_media({ session_id, reduced_motion, color_scheme, forced_colors,
contrast })` sets the user preferences a session's tabs report to CSS media
queries and `matchMedia`: `prefers-reduced-motion`, `prefers-color-scheme`,
`forced-colors` and `prefers-contrast`. The settings apply to every tab of the
session, including tabs it opens later, and last until it closes. A popup gets
them right after it opens. `open_session` takes the same four options and
applies them before the first page loads, and the `close_session` snapshot
keeps them. An omitted feature keeps its setting. `null` goes back to the default: light,
no-preference and none in a Playwright session, or the browser's own setting
with `attach_cdp`. CSS updates at once, but a script that read `matchMedia`
while the page loaded sees the change only after a reload. A tab with a
dialog waiting gets the settings once the dialog is answered, and the result
lists it in `applies_after_dialog`. It works in Chromium, Firefox and WebKit
and with `attach_cdp`, and closing an `attach_cdp` session stops the
emulation on tabs that stay open. The CSS media type (`print`) isn't offered, because Chromium drops it on the next
navigation in browser-mcp's sessions; `save_page` with `format: "pdf"` renders
print styles.

#### Scripts before the page's own (`init_script`)

`open_session({ init_script })` runs a string of JavaScript in every page and
frame of the session after the document is created and before any of the
page's scripts, on every navigation. It's how to see what a page sets up at
startup, for example by wrapping `EventTarget.prototype.addEventListener` or
`IntersectionObserver` and logging each call to a global that
`evaluate_script` reads later. It covers the session's popups and tabs opened
with `tabs`, and the `close_session` snapshot keeps it. With `attach_cdp` the
browser context is shared with the user's tabs and other sessions, so the
script goes on this session's tabs only. A popup or a claimed tab there gets
it from its next navigation, and closing the session removes it from tabs that
stay open. Every call that opens a one-shot browser takes `init_script` too
(with `session_id` or `tab_id` it's an error naming `open_session`). A script
that doesn't parse is refused before the browser opens.

#### Sessions + video

Enabling `record_video: true` on `open_session` makes Playwright record the
entire browser context. Because videos grow fast, video-enabled sessions
default to a 2-minute wall TTL and cap at 10 minutes. Close the session to
finalize the webm — `close_session` returns the file paths.

#### Sessions + trace

For step-level debugging (DOM snapshots, network, console, action timeline),
enable the `dev` plugin and call `trace` with `action: "start"` and later
`action: "stop"` around the actions you want to capture. The result is a `trace.zip` openable with
`npx playwright show-trace <file>` — much richer than video when you want to
understand what the agent did.

#### Sessions + CDP attach mode

`open_session({ attach_cdp: true })` skips Playwright's bundled Chromium and
launches (or connects to) a real Chromium-channel browser instead. Two
modes:

- **Auto-launch** — `attach_cdp: true` spawns an isolated browser instance
  of the configured product on a session-scoped temp profile with
  `--remote-debugging-port` enabled, and attaches via
  `chromium.connectOverCDP()`. Product is picked by `BROWSER_MCP_PRODUCT`
  (one of `edge`, `chrome`, `brave`, `vivaldi`, `opera`); platform default
  is `edge` on Windows/WSL and `chrome` on macOS/Linux. Useful when the
  real browser engine, real cookies, or installed extensions matter.
- **Endpoint** — `attach_cdp: "http://localhost:9222"` attaches to a
  user-managed browser already running with CDP exposed. The MCP never
  spawns or closes the browser in this mode. On Windows it hides the
  browser's window like an auto-launched one, and shows it again when the
  last session on it closes.

Per-call overrides: `executable_path` (path to the browser binary —
overrides `BROWSER_MCP_EXECUTABLE_PATH`), `user_data_dir` (reuse an
existing profile instead of the temp profile), `auto_launch` (explicit
override of the config default), `headless: false` (visible window — on
WSL, attached Windows browsers are naturally headed),
`restore_previous_tabs: true` (opt into Chromium's session-restore — by
default browser-mcp closes restored tabs on attach so the agent isn't
greeted by tabs from a prior run). Tabs are never closed on a browser
that other active sessions use, in this or another browser-mcp process;
the new session gets its own tab instead. For an endpoint browser that
isn't a Windows browser, only sessions in the same browser-mcp process are
recognized.

**The browser keeps its own settings.** browser-mcp connects with
Playwright's `noDefaults`, so attaching changes nothing on the browser's
tabs: `prefers-color-scheme`, `prefers-reduced-motion`, `forced-colors` and
`prefers-contrast` keep the browser's and the OS's values, and so do the
user's own tabs and other sessions' tabs. Without it, Playwright set light
/ no-preference on every tab for as long as browser-mcp stayed connected.
The session's own tabs act focused (`document.hasFocus()`, focus events)
even while the window is hidden, and `emulate_media` changes only them.

**Page size.** The session's tabs have the browser window's own size, and the
device's screen size and pixel ratio, and `open_session` and `list_sessions`
report `viewport: null`. Passing `viewport`, to `open_session` or to a later
call, overrides only the page size; the window, screen and pixel ratio stay
the device's. Screenshots have one pixel per CSS px in both cases, scaled down
when the display's scaling is above 100%.

**Translate popup suppression.** Auto-generated temp profiles get
`--disable-features=Translate,TranslateUI` AND a pre-seeded
`Default/Preferences` with `translate.enabled = false` before the browser
starts — the feature flag alone isn't sufficient on current Edge because
the infobar is also gated on the per-profile pref. A user-supplied
`user_data_dir` is only touched when it's listed in
`BROWSER_MCP_AGENT_PROFILES`: when browser-mcp launches the browser on it,
it sets `translate.enabled = false` in that profile's `Default/Preferences`
and keeps every other pref.

**Hidden window (Windows / WSL).** The browser starts hidden: its window
is transparent and click-through, has no taskbar button and no Alt+Tab
entry, never takes focus, and covers the screen's work area (the screen
minus the taskbar). Chromium keeps drawing it, so screenshots and every
other tool work while it's hidden. When the user has to log in, solve MFA
or a captcha, or answer a prompt, the agent calls
`set_window({ session_id, state: "show" })` to bring the window to the
front with focus, on the session's active tab, then `state: "hide"` to hide it again and give focus
back to the window the user was in. The state belongs to the browser, so
every session on a shared profile sees the same window. A session that
attaches to a browser another session already uses leaves its window as
it is.

**WSL transparency.** WSL2's NAT can't reach Windows-host loopback, so on
WSL the auto-launch path additionally spawns a session-scoped Windows-side
PowerShell TCP relay (`0.0.0.0:<relay-port>` → `127.0.0.1:<cdp-port>`).
The relay tears down with the browser; a 10-minute idle backup timeout
fires only if browser-PID watching fails. Set `BROWSER_MCP_CDP_DEBUG=1` to
log relay activity to `%TEMP%\browser-mcp\<session>\relay.log`.

**Footgun.** Never OS-kill the attached browser (Task Manager,
`taskkill /IM msedge.exe`) — the browser shares its process group with
the user's real Edge/Chrome/etc, so this kills both. `close_session` is
the only safe teardown: it kills the spawned browser tree via the root
PID captured at spawn (`taskkill /F /T`) and leaves any unrelated browser
windows untouched. Playwright's `browser.close()` is skipped internally
for attach_cdp sessions for the same reason.

**Multi-server shared profile.** Multiple browser-mcp servers (typically
one per Claude Code conversation) can share a single `user_data_dir`. The
first to open spawns Chromium and writes a sidecar file
(`<user_data_dir>/.bm-browser.json`) recording the root PID + CDP port +
attached sessions. Subsequent opens detect the sidecar and attach to the
existing browser instead of trying to spawn a competitor. `close_session`
removes the session from the sidecar; when the last session leaves,
the browser tree is taskkill'd. Per-tab ownership uses each popup's
`Page.opener()` parent-child link — each session only sees, controls,
and closes its own tabs. `rel="noopener"` popups become orphans (no
opener; not auto-claimed by any session). See § Multi-server in
`llms-full.txt` for the full contract.

**Per-product validation status (Windows/WSL).** Edge ✓, Chrome ✓. Brave
/ Vivaldi / Opera are code-supported via the same spawn + relay + teardown
path but not live-validated — per-product FRE dialogs or default-browser
prompts may surface that aren't documented yet.

**Downloads.** Files land in the browser's Downloads folder under their
real names. Older browser-mcp versions let Playwright point the browser's
downloads at a temp folder on the machine running browser-mcp, which a
Windows browser driven from WSL can't write to, so every download failed
with "Couldn't download"; attach_cdp sessions set the browser's own
download settings again in case such a version changed them. A download
belongs to the session whose tab started it. See
[§ Downloads](#downloads-session-scoped).

**Limits.** Chromium-channel only (no Firefox / WebKit). Cannot combine
with `record_video`.

#### Sessions + BrowserStack

`open_session({ use_browser_stack: true })` runs the persistent session on
BrowserStack's cloud grid instead of a local browser — the `session_id` is
reused across calls exactly like a local one. Add `browser_stack_device` (e.g.
`"iPhone 15 Pro Max"`) to run on a **real iOS device (Apple Safari)**;
otherwise it's a desktop OS host (`browser_stack_os` /
`browser_stack_os_version`).
Requires `BROWSERSTACK_USERNAME` / `BROWSERSTACK_ACCESS_KEY`.

- **Idle ceiling.** BrowserStack force-closes the remote session after 300s
  (5 min) of inactivity — its server-side maximum. Keep the session active
  (any tool call within ~5 min) or the next call surfaces a disconnect.
- **No `record_video`.** Rejected — Playwright's video API needs a
  locally-launched context, not a remote connect. BrowserStack records every
  session server-side regardless; fetch the video from its dashboard / REST API.
- **Mutually exclusive with `attach_cdp`.**
- **Local URLs (`browser_stack_local`).** `browser_stack_local: true` opens a
  BrowserStack Local tunnel so the remote browser / device can reach private
  URLs served from the machine running the MCP (localhost, a dev vhost, an
  internal host). The tunnel is shared and ref-counted — it starts on the first
  tunneled session and stops when the last one closes. Needs
  `BROWSERSTACK_ACCESS_KEY`. See [§ BrowserStack](#browserstack) for the
  host-resolution caveats (notably: `.localhost` is not tunnel-routable on real
  iOS).
- **Real-device uploads.** `upload_file` with `via: "input"` (the default,
  setInputFiles) injects a file into an `<input>` on a real device, but
  `via: "click"` cannot, because real iOS Safari surfaces no file-chooser event
  to automation (the picker is native OS UI), so it fast-fails with a clear
  message. To verify a genuine tap would land on the
  upload control (the z-index / overlay class of bug), use the `dev` plugin's
  `hit_test`; to actually pick a file through the native sheet, use BrowserStack
  Live (manual).

#### Safeguards

- **Idle TTL** — default 5 min. Reset on every tool call.
- **Wall TTL** — default 30 min (2 min with video).
- **Max concurrent sessions** — `BROWSER_MCP_MAX_SESSIONS` (default 5, `0` = unlimited).
- **Process lifetime** — sessions die when the MCP server does. SIGINT /
  SIGTERM / `beforeExit` all run cleanup.

### Navigation

`navigate` goes to `url`, or with `history: "back" | "forward" | "reload"` moves
in a tab's history (that needs `session_id` or `tab_id`). Without a session
it's a "load this page, return status/title" probe in a one-shot browser. It
takes `wait_until` (`load` by default) and `timeout`, and not
`wait_for_network_idle`. In a session its result adds `from`, `session_id` and
`tab_id`.

`navigate` returns actionable diagnostics on page load failures: certificate
errors suggest using `ignore_https_errors` or switching to HTTP; DNS failures,
connection refused, and HTTP 5xx are reported with clear error messages.

### Interaction

`click`, `type_text`, `press_key`, `hover`, `scroll`, `drag`,
`select_option`, `check`, `upload_file`. They take the page fields above:
`session_id` or `tab_id` for an open page, or `url` for a one-shot browser.

The selector syntax (CSS, `role=`, `text=`, ` >>> ` into iframes) is sent
once as the server's MCP instructions instead of in every `selector`
parameter.

Each interaction returns JSON with `selector`, `match_count` and
`resolved_selector` (when the element was found inside an iframe), plus the
action's own keys: `typed_chars` (`type_text`), `pressed: [{ key, focus }]`
(`press_key`, which takes `key` or a `keys` list), `hovered`, `scroll_x` and
`scroll_y` (`scroll`, plus `moved_x` and `moved_y` for `x` / `y`), `from` and
`to` or `by` (`drag`), `selected` (`select_option`) and `checked` (`check`).

`click` returns rich context about what happened: the element's metadata
(`element`: tag, type, role, href, form action/method, disabled state) and
whether navigation occurred (`navigated_to` with the new URL and title, and
`page_error`). A note after the result says when `force: true` was used on a
disabled element, and when the element was found inside an iframe.

`click` with `hold_ms` (up to 30000) keeps the button down that long, for
press-and-hold checks. With `human_behavior` the hold varies by up to 500 ms
either way on each click, and is at least 50 ms.

`click`, `hover` and `drag` aim at the middle of the part of the element that
its ancestors leave visible. Playwright alone aims at the middle of Chromium's
content box, which an `overflow: hidden` ancestor cuts but an `overflow: clip`
or `contain: paint` one doesn't, so on a partly clipped element it could aim at
whatever sits beside the clipping box. `click` and `hover` (and their `actions`
steps) also take `position`, px from the element's top-left corner inside its
border (Playwright's origin), to aim at a part that another element doesn't
cover.

`drag` drops `from_selector` onto `to_selector`, onto a point inside it with
`to_position` (px from its top-left inside its border), or `by` a px offset from where it
grabbed, for sliders and slider puzzles whose drop point isn't an element.
With `human_behavior`, `drag` shifts the pointer a pixel or two while
gripping, carries it slower than a plain move with a small wobble and
sometimes a pause, and settles over the target before releasing. A drag
within about 6 degrees of horizontal or vertical stays close to the line
instead of arcing.

```json
{ "tool": "drag", "params": { "session_id": "...", "from_selector": ".slider-handle", "by": { "x": 137, "y": 0 } } }
```

```json
{ "tool": "click", "params": { "session_id": "...", "selector": "#submit", "button": "left" } }
{ "tool": "type_text", "params": { "session_id": "...", "selector": "#email", "text": "a@b.com", "press_enter": true } }
{ "tool": "press_key", "params": { "session_id": "...", "key": "Control+A" } }
{ "tool": "scroll", "params": { "session_id": "...", "to": "bottom" } }
```

**Three ways to upload**, pick by how the page is built. `upload_file` takes
`selector`, `paths` and `via`:

- `via: "input"` (default): inject files straight into an `<input>`
  (Playwright `setInputFiles`), where `selector` is the file input. Works
  everywhere, including real iOS devices, but never clicks / triggers user
  activation.
- `via: "click"`: perform a genuine click on `selector` (a button or label
  that opens the browser's file chooser), then supply the files. For hidden or
  synthetic inputs. **Desktop only.** Real iOS Safari surfaces no chooser
  event, so it fast-fails there (use `via: "input"`). The result adds
  `chooser_accepts_multiple`.
- `via: "drop"`: simulate a drag-and-drop onto the dropzone `selector` points
  at, for pages with no usable `<input>` (dropzone.js / react-dropzone).
  **Desktop pattern.**

```json
{ "tool": "upload_file", "params": { "tab_id": "tab3", "selector": "role=button[name=\"Upload\"]", "paths": ["/tmp/a.png"], "via": "click" } }
```

To check whether a genuine tap would actually reach the upload control (vs being
covered by an overlay or a mispositioned input — the iOS picker-tap bug), use
the `dev` plugin's `hit_test`.

**Iframes** (consent banners, chat widgets, payment forms, challenge
checkboxes). Every selector argument reaches into iframes, cross-origin ones
included:

- `iframe[title="Consent"] >>> role=button[name="Accept all"]` goes through
  the iframe that CSS selector matches. Chain ` >>> ` for nested frames.
- `frame-url=challenges.cloudflare.com >>> input` picks the one iframe whose
  URL contains the text. Use it when CSS can't reach the `<iframe>` element,
  such as one inside a closed shadow root.
- A plain selector that matches nothing on the page is also looked up inside
  the iframes. If exactly one iframe has it, the tool acts there and returns
  the frame-prefixed selector (`resolved_selector` on `click`). If several
  do, it fails and lists one selector per iframe. `wait` with `selector` keeps
  checking the iframes while it waits.

You rarely need to write these by hand, because the `dev` plugin's
`list_interactive_elements` lists iframe contents with the prefix already in
each `selector_hint`. Overlay iframes (fixed position and on top, such as
modals, consent banners, and chat widgets) come before the page's own
elements, and other iframes (video, ads, maps) come after them, so embeds
can't push the page's elements past the cap. Its `frames` field lists every
iframe with its element count, and `scope: "<frame selector> >>> body"` lists
one iframe on its own. `accessibility_snapshot` adds each iframe's
tree, and `hit_test` follows a point into the iframe on top of it. A click
blocked by an iframe fails after 5 s with an error that points to
`list_interactive_elements`.

### Waits

`wait` waits for one thing: `ms` to pass, a `selector` to reach a `state`
(`attached`, `detached`, `visible` by default, `hidden`), the tab's URL to match
`url_pattern`, or a `load_state` (`load`, `domcontentloaded`, `networkidle`).
Pass exactly one of `ms`, `selector`, `url_pattern` and `load_state`. With
only `ms` it needs no page. The result is `{ waited_ms }`,
`{ selector, state, match_count }`, `{ url_pattern, url }` or
`{ load_state, url }`.

`url_pattern` is a substring by default; wrap the string in `/…/flags` form
for a regex (e.g. `"/checkout-[0-9]+/i"`).

### Reads

`dom_query` reads many elements in one call. Each query is a `selector` plus
`fields` out of `rect`, `tag`, `id`, `classes`, `text`, `html`, `role`,
`visible`, `attributes` (with `attributes: [names]`) and `computed` (with
`computed: [properties]`, or the presets `box`, `text` and `flex`). Use it for
every small read: `{ selector, fields: ["text"] }` for an element's text,
`fields: ["attributes"]` with `attributes: ["href"]` for an attribute (add
`require_visible: false` for a hidden element), `fields: ["html"]` for its
outerHTML, and `{ selector: "html", fields: ["html"] }` for the whole
document. `match: "all"` returns up to 50 elements per query.
`max_chars` cuts each text and html value (default: no limit). `rect` is in
px from the page's top-left corner, like every position a tool takes or
returns; for an element inside an iframe it's measured on the top page.

`page_metadata` returns the page's `url`, title, description, Open Graph
(`og_tags`) and other meta tags (`meta_tags`), favicon, language and charset.
`json_ld: true` also parses every JSON-LD block (`summary_only` drops the
parsed bodies). Both tools are core tools and take the page fields.

### Tabs (session-scoped)

`tabs` works with a session's tabs through its `action`:

| `action` | Fields | Result |
|---|---|---|
| `open` | `session_id`, `url?`, `tab_id?` (your own id, unique across sessions) | The new tab, made active. |
| `switch` | `tab_id` | `{ session_id, active_tab_id }`. |
| `list` | `session_id` or `tab_id`, `include_other_agents?` | The session's tabs (url, page size, active). |
| `close` | `tab_id` | `{ session_id, closed_tab_id, active_tab_id }`. Not the last tab; close the session instead. |
| `claim` | `session_id`, `url_pattern`, `target_index?` | Takes over an unowned tab in a shared `attach_cdp` browser. |

Each session holds an active tab; every call that passes only `session_id`
targets the active tab unless you pass a `tab_id`. A field the chosen action
doesn't take is an error that names the action.

### Cookies + storage (session-scoped)

`cookies` takes `action: "get" | "set" | "clear"` with `session_id` (or
`tab_id`). `get` takes `url` to list only the cookies sent there, `set` takes
`cookies`, and cookie objects use `http_only` and `same_site`. A partitioned
cookie also has `partition_key` and, in Chromium, `has_cross_site_ancestor`;
pass both back to `set` to change that cookie, or it adds a separate one.
`set` returns `{ session_id, added }` and `clear` `{ session_id, cleared }`.

`storage` takes `action: "get" | "set" | "clear"`, `area: "local" | "session"`
(default `local`), and for `set` a `key` and `value`. Every action returns
`{ session_id, tab_id, origin, area, entries }`.

### Capture + save

| Tool | Notes |
|---|---|
| `screenshot` | Saves a PNG of the window, the full page (`full_page`), a clip (`start_x`, `start_y`, `end_x`, `end_y`, in page px) or one element (`selector`, with `padding` as a number or `{ top, right, bottom, left }`; negative values shrink the box), and returns its `path`, `width`, `height`, `area` (`element`, `clip`, `full_page` or `viewport`), `page_x` and `page_y` (where the image's top-left sits on the page), `url` and `title` as `content[0]`, then the image when `inline_image` is on (default for one capture). `browsers` and `viewports` (one-shot only) capture every combination, each in its own one-shot browser, and return `{ screenshots: [{ browser, viewport, path, preview, … }] }`. `capture_console` and `console_to_file` also return the console messages logged while the page loads. A full-page or clipped capture first scrolls the page to the bottom and back, so scroll-revealed content shows. Fails if the page can't load (certificate errors, DNS, connection refused). |
| `save_page` | `format: "pdf"` (Chromium only; `paper_format`, `landscape`, `print_background`) or `format: "html"` (writes `page.content()`). Returns `{ path, bytes, url }`. |

### Prompts (session-scoped)

A session holds every prompt its tabs open until the agent answers it, so
nothing is answered for the agent and nothing hangs unseen:

- **Dialogs**: `alert`, `confirm`, `prompt`, `beforeunload`. All engines.
- **Permission requests** (Chromium): camera, microphone, geolocation,
  notifications, clipboard read, MIDI, local fonts, window management,
  idle detection, storage access. CDP has no event for a permission
  prompt, so an init script wraps the APIs that ask and waits for the
  answer. A call whose permission is already granted or denied isn't held.
- **HTTP logins** (Chromium): Basic / Digest / NTLM challenges on the
  tab's page loads, including same-site iframes but not cross-site ones
  (Chrome runs those in their own process). The navigation waits for
  credentials.

| Tool | Purpose |
|---|---|
| `list_prompts` | The session's waiting prompts (`session_id` or `tab_id`): `prompt_id`, `kind`, `tab_id`, `url`, plus `dialog_type` / `message` / `default_value`, `permissions`, or `realm` / `scheme` / `credentials_rejected`. |
| `respond_prompt` | `action: "accept"` or `"dismiss"` one, named by `prompt_id`. Dialog: `text` for `prompt()`. Permission: accept grants it to the origin and the page's call goes ahead, dismiss rejects only that call. Neither is saved in the profile, so a later session asks again. HTTP login: accept with `username` + `password`; wrong ones open a new prompt with `credentials_rejected: true`; dismiss gives the page the 401. With `next: true` instead of `prompt_id`, it answers the next dialog on `tab_id` (default the active tab) once, without holding it. Call it before the action that opens the dialog. It returns `{ session_id, tab_id, next_dialog }`. |

Every tool result on a session lists the session's waiting prompts. When a
prompt opens on the tab a call is working on, the call returns after one
second instead of waiting until it times out; what it started continues
once the prompt is answered. While a dialog is waiting, the page can't run
anything, so tools that touch that tab fail without running. Tools that
don't touch it still run: `list_prompts`, `respond_prompt`, `list_sessions`,
`close_session`, `set_window`, `emulate_media`, `cookies`, `downloads`, the
`tabs` actions `open`, `list`, `close` and `claim`, and the `watches` actions
`unwatch` and `list`. `list_sessions` and `open_session` also return
`prompts`. Closing a session dismisses its dialogs, rejects its permission
requests, and cancels its logins.

### Downloads (session-scoped)

`downloads` takes an `action` and `session_id` (or `tab_id`):

| `action` | Purpose |
|---|---|
| `wait` | Wait for the oldest download this action hasn't returned yet to finish, and return it. Call it after the click that starts the download; one that already finished comes back immediately. Optional `timeout` (default 30000). |
| `list` | Every download in the session with its state, path, and size, plus the `download_dir` new downloads go to. |
| `set_dir` | Change the folder for downloads that start after the call, with `download_dir`. Omit it to go back to the default. |

Each download comes back as:

```json
{ "id": 1, "tab_id": "tab3", "url": "https://…/report.pdf", "suggested_filename": "report.pdf",
  "state": "completed", "path": "/mnt/c/Users/me/Downloads/report.pdf",
  "browser_path": "C:\\Users\\me\\Downloads\\report.pdf", "bytes": 48213 }
```

`state` is `in_progress`, `completed`, or `failed` (with `error`). `path` is
always a path the MCP host can open. When a Windows browser is driven from
WSL, `path` is the `/mnt/c/...` form and `browser_path` holds the Windows
path the browser reported.

Where files go:

- **attach_cdp sessions** save into the browser's own download folder (its
  Downloads setting) under the real filename. If the profile is set to ask
  where to save each file, the browser shows its Save dialog and the
  download stays `in_progress` until someone answers it.
- **Other sessions** (Playwright-launched, BrowserStack) save into
  `<output_dir>/downloads`. Playwright's own copy is a GUID-named temp file
  that's deleted with the session, so browser-mcp copies it out under the
  real filename.
- **`download_dir`** (on `open_session`, or later via `downloads` with `action: "set_dir"`)
  sends files to a folder you pick. It accepts a Linux/WSL path (absolute,
  relative, or `~/...`) and, on WSL, a Windows path (`C:\...` or
  `\\wsl.localhost\<distro>\...`). On attach_cdp sessions the browser still
  saves into its own folder first and the file is then moved.

A name that's already taken gets a ` (1)`, ` (2)`… suffix. Downloads are
tracked per tab, so sessions sharing one attach_cdp profile only see their
own.

### Page watches

Watch a page for changes, such as new chat messages or a status that
changes, and get a shell command that reports them. The watch keeps running
after the MCP server and the agent exit, and it picks up again after a crash
or a reboot.

`watches` takes an `action`:

| `action` | Purpose |
|---|---|
| `watch` | Save a watch for a session tab (`session_id` or `tab_id`) and start its background watcher. Needs `name`. Returns the command to run. |
| `list` | Every watch: URL, selector, whether the watcher is running, unread events, last event, command. |
| `unwatch` | Stop the watcher and delete the watch (`name`). |

```jsonc
{ "tool": "watches", "params": {
  "action": "watch", "session_id": "…", "name": "support-chat",
  "selector": ".message .text",        // one match per message
  "logged_in_selector": "#avatar"      // only there while logged in
}}
// → { "matched": 12, "last_items": […], "command": "browser-mcp watch --name=support-chat", … }
```

```bash
browser-mcp watch --name=support-chat          # print new events, then exit
browser-mcp watch --name=support-chat --wait   # wait for the next event (run as a background command)
browser-mcp watch --name=support-chat --follow # keep printing (e.g. for Claude Code's Monitor)
browser-mcp watch                              # list watches
browser-mcp unwatch --name=support-chat
```

Each event is one JSON line, and the last line is the verdict:

```
{"seq":4,"time":"2026-10-17T21:02:11.204Z","url":"https://…/chat","type":"added","text":"Your refund was approved"}
VERDICT: EVENTS
```

| Verdict | Exit | Meaning |
|---|---|---|
| `EVENTS` | 0 | New events were printed. |
| `NONE` | 0 | Nothing new (without `--wait`). |
| `TIMEOUT` | 2 | `--timeout=<ms>` passed with nothing new. |
| `ENDED` | 3 | The watcher ended: logged out, the browser closed, or an error (see the `ended` event's `reason`). The next run starts it again. |
| `ERROR` | 1 | No such watch, or the watcher didn't start (its log is `watcher.log` in the watch folder). |

Event types: `added` (items mode: a text new under `selector`), `changed`
(value mode: `from` / `to`), `title` (`from` / `to`), `notification`
(the site's `new Notification` / `showNotification`, with `title` and
`body`), `prompt` (a dialog or permission request, dismissed so the page
keeps running), and `ended` (`reason`: `logged_out`, `browser_closed`,
`error`).

How it works:

- `watches` with `action: "watch"` saves the watch in `~/.browser-mcp/watches/<name>/`
  (`BROWSER_MCP_WATCH_DIR` to change it): the URL, the selector, the
  session's open options, and its `BROWSER_MCP_*` settings. The watcher is
  a background process that opens its own session from those options. For
  attach_cdp it opens a tab in the same profile, starting the browser hidden
  if it isn't running. A Playwright-launched session's cookies and storage
  are saved with the watch (`storage.json`, readable by you only).
- Every run of `browser-mcp watch` starts the watcher if it isn't running,
  and a lock file keeps two runs from starting two watchers. A run prints
  the events after the last ones printed, so an agent and a scheduled task
  can run the same command and only get what's new.
- The watch folder keeps what was last reported: a count per message text
  in items mode (a second identical "ok" is new, and a message re-rendered
  by scrolling or a reload isn't), or the last value in value mode, plus the
  title. A restarted watcher compares the page with it and reports what
  changed while no watcher was running. Notifications and titles shown while
  it was down can't be recovered.
- `selector` is CSS only (not `role=` or `text=`, because the watcher reads
  the page with its own script), matched in the document and in open shadow
  roots. In items mode, pick the element holding only the message text,
  because a timestamp that changes ("now", "1 min") makes the same message
  look new. Only rendered elements count, so a virtualized list reports what it
  shows.
- A login that ends is reported as `ended` with `reason: "logged_out"` when
  the page goes to `logged_out_url`, or when `logged_in_selector` is missing
  15 s after a load. Each later run reports it again until you log back in.
- `reload_ms` reloads the page on a timer, for sites that only update on
  reload.

Not supported: BrowserStack sessions, and attach_cdp sessions on the default
temporary profile (it's deleted when the session closes, so open the session
with `user_data_dir`).

## Plugins

Plugins are opt-in. Enable with `BROWSER_MCP_PLUGINS=name1,name2,…` —
dependencies must come before dependents.

### `dev` — developer inspection

Tools that only DevTools can deliver — stuff a real user can't see. The plugin
has 12 tools. Every one that works on a page takes the same
[page fields](#choosing-the-page) as the core tools (`url`, `session_id`,
`tab_id`, `viewport`, `actions`, `wait_for_network_idle`, `delay`, and the
one-shot browser fields). Calling one with neither `url` nor `session_id` /
`tab_id` is an error. `compare` and `align_elements` take the page fields on
each of their sides instead.

| Tool | Description |
|---|---|
| `evaluate_script` | Run JS in the page context and return the value. |
| `page_log` | Record console messages, page errors and network requests (`console` and `network`, both default true) while the call loads `url` and runs its `actions`. `filter_url`, `to_file`, `summary_only`. |
| `dom_snapshot` | Simplified DOM tree (`selector`, `max_depth`, `summary_only`). |
| `accessibility_snapshot` | Accessibility tree + 6 hand-rolled structural checks (`assert_rules`). **Not** a full WCAG audit — use `axe_audit` for that. |
| `axe_audit` | Full axe-core WCAG 2.x audit. Returns structured violations / passes / incomplete / inapplicable with rule IDs and selectors. |
| `computed_styles` | Effective CSS for an element; optional CSS source tracing. With `expected` (and `tolerance_px`) it also asserts computed values and returns pass/fail per property in `check`. |
| `performance_metrics` | Core Web Vitals + load timing. |
| `compare` | Pixel-compare two sides, `actual` and `expected`, each a PNG or a live page. See [compare](#compare). |
| `align_elements` | Find the (dx, dy) translation that aligns each element of `actual` to `expected`. Pixel-grounded — bypasses DOM-coordinate trust. |
| `hit_test` | Geometric reachability probe: at a point (selector center or x/y) report the z-ordered hit stack (`elementFromPoint` / `elementsFromPoint`) and whether a genuine tap would land on / forward to a file input. Detects overlays / mispositioned inputs (the iOS file-picker tap bug). Works on real iOS. |
| `trace` | Playwright tracing bound to a session: `action: "start"` (`screenshots`, `snapshots`, `sources`) and `action: "stop"` (`output_path`, `output_dir`). It takes `session_id` or `tab_id`. |
| `list_interactive_elements` | Every clickable or typable element with role, name, rect and a click-ready `selector_hint`. Includes iframe contents unless you pass `scope`. |

`dom_query` and `page_metadata` are core tools (see [Reads](#reads)), so they
work without the `dev` plugin.

Dev tools are registered without the `dev_` prefix so agents still call
them by their short, well-known names.

#### `compare`

Pixel-compare two sides. `actual` is what you check and `expected` is what
it should look like. Each side is `{ image }` (a PNG path) or a live page:
`url` (a one-shot browser), `session_id` or `tab_id`, with what to capture:
the window (default), `selector` (with `padding`), a page clip
(`start_x`, `start_y`, `end_x`, `end_y`, measured from the page's top-left
corner, not the window), or `full_page`. So a comparison can be a design
against a page, staging against production, a static build against the CMS,
or two screenshots.

```json
{ "tool": "compare", "params": {
    "actual": { "url": "https://staging.example.com/pricing", "selector": ".hero", "padding": { "bottom": 180 } },
    "expected": { "image": "designs/hero.png" } } }
{ "tool": "compare", "params": {
    "actual": { "url": "https://staging.example.com/" },
    "expected": { "url": "https://www.example.com/" } } }
{ "tool": "compare", "params": { "actual": { "image": "after.png" }, "expected": { "image": "before.png" } } }
```

- Two live sides load at the same time. Both on the same tab is an error.
- A one-shot side that captures the window takes the other side's image size
  as its page size when that side is a PNG, so the two line up.
- The images line up at their top-left corners. Pixels only one image has
  count as mismatched, so a capture that misses part of the design scores
  worse instead of matching on the overlap. `size_difference` explains the
  count.
- `align: "center"` centers `expected` on `actual`. `anchor` lines up an
  element or box on each side: `{ actual_selector | actual_rect,
  expected_selector | expected_rect, mode }` (`mode` `"top-left"` by default or
  `"center"`). A selector needs a live side; a rect is in that side's image px.
- `crop_to_other_side: true` on an image side treats the image as a capture of
  the whole page and cuts the page area the live side captured.
- Masks on a live side (`ignore_images`, `ignore_backgrounds`,
  `ignore_all_images`, `ignore_text`, `ignore_elements`) apply to both images.
  `ignore_regions` are rects in `actual`'s image px.
- Diff options, the same in every tool that diffs two images: `mode`
  (`"design"` by default, per-pixel threshold 0.3, or `"precise"`, 0.1),
  `threshold`, `max_diff_percent` (default 5), `background` (the color
  translucent pixels are composited over), `summary_only`, `clusters_top_n`
  (default 5).
- Result: `match`, `score` (0 to 1, higher is better), `diff_percent`,
  `mismatched_pixels`, `total_pixels`, `max_diff_percent`, `mode`, `threshold`,
  `size_difference` (when the sizes differ), `transparency`, `actual` and
  `expected` (source, path or URL, `capture`, size, `area`, `page_x` / `page_y`,
  `match_count`, `tab_id` for sessions), `mask` (`regions`,
  `coverage_percent`), `diff_image`, `diff_preview` (left out with
  `summary_only`), and `diff_areas` (largest first, in diff-image px, each with
  `actual_elements` / `expected_elements` on live sides unless
  `summary_only`).

#### `align_elements`

For each element on `actual`'s page, finds the integer `translate(dx, dy)`
that makes its pixels best match `expected`. `actual` has to be a live page
(an image can't move), captured as the window, a clip or the full page, not
one element (`selector`), because the capture area would move with it.
`expected` is a PNG or a live page, as in `compare`.

```json
{ "tool": "align_elements", "params": {
    "actual": { "url": "http://localhost:3000/", "viewport": { "width": 800, "height": 600 } },
    "expected": { "image": "ref.png" } } }
```

Candidates come from diff areas inside `scope` (default `body`) unless
`selectors` is given. Elements that share a shift are moved at their common
ancestor. The result has `candidates`, `baseline` and `aligned` (the diff
fields above), `counts` per class, `parent_transforms`, `elements` (each with
`element`, `bbox` in `actual`'s image px, `delta`, `search_radius`,
`baseline_score`, `aligned_score`, `improvement`, `classification`,
`warnings`, `committed_at`), `actual`, `expected` and `images` (`before`,
`diff_before`, `after`, `diff_after`). `classification` is `translation`,
`rigid-with-parent`, `content-change`, `size-mismatch`, `ambiguous` or
`no-clusters`. Tuning: `refine_radius`, `max_radius`, `uniformity_tolerance`,
`min_improvement`, `top_clusters`. With `apply_transform` (default true) the
shifts are applied to `actual`'s page with inline transforms, which stay on a
session's page until it reloads, and a note says so.

### `design-compare` — design audit

One tool, `design-compare_design_audit`. It checks a live page against a
design. The CSS checks compare each element's computed styles with the
design's values (colors normalized, numeric `tolerance`, `::before` and
`::after`, `layout` gaps and containment). With `expected`, it also captures
`actual` and pixel-diffs it with `expected`, then sorts each diff area:
`explained` when it covers an element with a property mismatch, `excluded`
when it covers a `known_exclusions` element, else `unexplained`.

- `actual` is the audited page and has to be live: `url`, `session_id` or
  `tab_id`, with the page fields and, for the diff, what to capture
  (`selector` is the root element, `padding`, a page clip, `full_page`) and the
  mask fields. An `image` there is an error.
- `expected` is the design: `{ image }` for a PNG, or a live page with the
  same fields as `actual`. Without it, only the CSS and layout checks run, and
  the diff options and the capture fields on `actual` are an error.
- A one-shot `actual` that captures the window takes the `expected` image's
  size as its page size. A live `expected` has its own `viewport` (default
  1440x900), so pass the same size on both sides.
- `elements` is `[{ name, selector, expected, pseudo_elements?, expected_tag?,
  expected_text? }]`. `known_exclusions` covers every match of each selector.
  `hide_selectors` and `freeze_animations` are undone when the call ends.
- `coverage_manifest` (`node_names`, `property_counts`) adds a `coverage`
  block. `result_path` writes the result to a file (see
  [Large results](#large-results-result_path)).
- The diff options are the same as in `compare` (`mode`, `threshold`,
  `max_diff_percent`, `background`, `ignore_regions`, `summary_only`,
  `clusters_top_n`).

```json
{ "tool": "design-compare_design_audit", "params": {
    "actual": { "url": "https://site.test/page", "selector": ".hero" },
    "expected": { "image": "designs/hero.png" },
    "elements": [{ "name": "heading", "selector": "h1", "expected": { "font-size": "72px" } }],
    "known_exclusions": [".map"], "result_path": "audit.json" } }
```

The result has `url`, `viewport`, `tolerance`, `summary` (`total_elements`,
`elements_found`, `total_properties`, `property_matches`, `property_mismatches`,
`layout_checks`, `layout_passed`, `layout_failed`, `fonts_not_loaded`),
`elements` (each with `match_count`, `bounding_box` in page px, per-property
results), `layout`, `coverage`, and, when `expected` is given, `visual`: the
diff fields of `compare`, `actual` and `expected`, `mask`,
`hidden_area_percent` (with `hide_selectors`), `explained_areas`,
`excluded_areas`, `unexplained_areas` and `diff_areas`. A missing root, a
font still loading, or an `expected` that can't be loaded gives `visual.error`
with the CSS results kept. Notes (navigation, action stops, assertions, fonts,
unsettled captures) are text parts after the JSON.

### `wp` — WordPress authenticated session

No tools. Registers the `wordpress` mode — any call that opens a browser (a
page tool with `url`, or `open_session`) can opt in with `use: "wordpress"` to
attach the cached wp-login.php cookie to the browser context, so a session can
start logged in. With `session_id` or `tab_id`, or with `attach_cdp`, `use` is
an error. For one site, set `WP_URL`, `WP_USERNAME`, `WP_PASSWORD`.
Optional: `WP_LOGIN_URL`, `WP_SESSION_TTL`, `WP_REQUIRE_ALLOW_WRITE`.

```bash
BROWSER_MCP_PLUGINS=wp WP_URL=https://mysite.com WP_USERNAME=admin \
  WP_PASSWORD=... node dist/index.js navigate \
  --url=https://mysite.com/wp-admin/users.php --use=wordpress
```

**Several sites** (e.g. local and production): list their names in
`WP_SITES`, then give each site the same variables with `_<NAME>` appended.
Each password is its own variable, so it can contain commas. When `WP_SITES`
is set, the unsuffixed `WP_URL` set is ignored.

```bash
WP_SITES=LOCAL,PROD
WP_URL_LOCAL=https://mysite.local   WP_USERNAME_LOCAL=admin  WP_PASSWORD_LOCAL=...
WP_URL_PROD=https://mysite.com      WP_USERNAME_PROD=admin   WP_PASSWORD_PROD=p,a,s,s
WP_REQUIRE_ALLOW_WRITE_PROD=1       # optional, see below
```

Login goes through the `wp-login.php` form, so it needs the account's real
password; WordPress application passwords don't work there. When
WordPress shows its "Confirm your administration email" screen after login
(every 6 months for admins), the login counts as successful and the prompt
is left for a person to answer; a line on stderr says so.

Each site logs in separately and caches its own cookie. `use: "wordpress"`
picks the site from the call's `url`: a full URL uses the site it belongs to
(same host, path under the site's path), and a relative URL or no URL uses
the first site in `WP_SITES`. A full URL outside every site is an error.
`use: "wordpress:<name>"` (e.g. `wordpress:prod`, any case) picks a site by
name, whatever the URL.

**Write guard.** Writes are allowed by default. With
`WP_REQUIRE_ALLOW_WRITE_<NAME>=1` (or `true` / `yes` / `on`), the
`wp-gutenberg` tools refuse to save posts on that site unless the call passes
`allow_write: true`, and they refuse before opening the editor. The guard
covers every save the plugin makes (`publish`, `clear_blocks`,
`check_block`, `insert_block` with `save: true`, and the
`save_before_frontend` step of `screenshot_block` / `block_html`) plus the
`gutenberg_clear` action. It doesn't cover scripts
passed to `wp-gutenberg_evaluate` / `evaluate_script` or clicks in wp-admin
under `use: "wordpress"`.

### `wp-gutenberg` — Gutenberg editor workflows

Depends on `wp`. Enable with `BROWSER_MCP_PLUGINS=wp,wp-gutenberg`.
Every tool takes an optional `site` (a `WP_SITES` name, any case). Without
it, a tool uses the site of the `session_id` page when that page is on a
configured site, otherwise the first site. Tools that can save also take
`allow_write` (see the write guard above).

Every tool also takes `session_id`, `tab_id` (works alone; tab ids are unique
across sessions), `viewport` (a one-shot browser defaults to 1440x900; with a
session it resizes the tab, or every tab of the session) and `keep_session`
(keep the one-shot browser, logged in to the site, as a session; the result
says its `session_id` and `tab_id`; it fails with `session_id` or `tab_id`).
Without `session_id` and `tab_id` a tool runs in a one-shot browser logged in
to the site. `output_dir` and `inner_blocks[].inner_blocks` are snake_case,
and `frontend_selector` takes any selector syntax. A one-shot call that
doesn't save (`insert_block` without `save`, `clear_blocks` with `skip_save`,
`evaluate`) says that the browser closed and the change is gone.

Provides block-level tools for WordPress block editor workflows:

- `wp-gutenberg_insert_block` — insert a block via `wp.data`; accepts `inner_blocks` for InnerBlocks parents (recursive tree seeding) and `save: true` to persist (default is in-memory only, ephemeral). On `template-locked` FSE posts (WP 6.5+ block themes) the outer store top level is the locked template canvas — inserting there is silently rejected — so insertion auto-targets the editable post body (the `core/post-content` controlled inner-block list); pass an explicit `root_client_id` to override, and classic / `post-only` posts are unaffected
- `wp-gutenberg_get_blocks`: list blocks in a post (`client_id`, `name`, `attributes`, `is_valid`, `inner_block_count`, and `inner_blocks` with `include_inner`)
- `wp-gutenberg_screenshot_block`: editor / frontend screenshots. With `expected` (a PNG, or a live page such as a static build or another site: `{ url, selector, padding }`, `{ session_id }` or `{ tab_id }`, with a clip or `full_page` and the mask fields, which apply to both images) the frontend capture is pixel-compared with it, and the result has the same diff fields as `compare` next to `frontend` (`url`, `screenshot`, `area`, `matched_by`, `match_count`, `width`, `height`, `page_x`, `page_y`). `context` defaults to `"editor"`, or `"frontend"` with `expected`. `block_anchor` finds the block by its anchor attribute, `frontend_padding` is a number or `{ top, right, bottom, left }` (negative values shrink the box) and needs `frontend_crop: true`, and the diff options are the same as in `compare`. `expected` can't be the tab the tool works in. Pass the design frame's width as `viewport` when `expected` is a PNG cropped to the block
- `wp-gutenberg_inspect_toolbar` — structured block toolbar listing
- `wp-gutenberg_evaluate` — run JS in an authenticated editor page
- `wp-gutenberg_check_block` — insert + validate + a11y + screenshots; on `template-locked` FSE posts it inserts into the post body (not the locked canvas root), so the validity verdict reflects the real block instead of a false negative
- `wp-gutenberg_publish` — save / publish a post
- `wp-gutenberg_block_html` — normalized editor + frontend HTML for structural diffing. Strips Gutenberg-universal noise (RichText UX, useBlockProps decoration, components-* / appender chrome, default classes for `supports.className: false` blocks, semantic no-ops). It clears the editor's block selection before reading, so a block that's selected (as `insert_block` leaves the block it adds) is read the way it renders deselected, like the frontend, without the placeholders a selected block shows for its empty fields. `compare_namespaces` (e.g. `["acme"]`) limits the comparison to the blocks you own: each block from another namespace inside the target (core, or a plugin's) becomes `<ignored-block name="core/list">` on both sides, because only its owner can change either side's markup (core/list-item's editor RichText `<div>`, for example). The marker holds the listed-namespace blocks that were inside the ignored block, which are compared as usual, and the response's `ignored_blocks` lists `{ name, count }` per block name, counting only the outermost ignored blocks. The frontend has no block markers, and a block can save no wrapper (the classic block, Custom HTML) or several elements, so the children of each element are aligned with the frontend's by every node that isn't an ignored block: a kept block by its tag and default `wp-block-…` class (else class list), any other element by its tag, with shared classes and the same text choosing between candidates (so a class a theme script adds on the frontend still pairs and shows as a difference), and text by the same text. The frontend nodes between two aligned nodes are the output of the ignored blocks between them, and a kept block inside those blocks pairs with the matching element in that output, in order per name. When that output is empty, only the editor gets markers, so the missing blocks show as a difference. The target block is always compared. Generated ids get the same value on both sides without matching any theme's id format: the editor's `block-{clientId}` wrapper id becomes the block's anchor when it has one; otherwise it and the id on the frontend element at the same position both become `generated-id-{n}` (or the editor id is removed when the frontend element has none). Ids derived from them (`{id}-heading`) and references in `aria-*`, `for` and `href="#…"` follow. Accepts `strip_attributes` / `strip_classes` / `strip_css_vars` / `strip_subtrees` for project-specific runtime artifacts (intersection observers, scroll listeners, hydration markers). On block-theme posts the editor wraps the post body in a canvas template tree (`core/template-part → main → core/post-content → footer`) where `core/post-content` is a renderer leaf and the post body blocks live in a nested `useEntityBlockEditor("postType","post")` provider invisible to `core/block-editor.getBlocks()`. The default `source: "auto"` detects this case (presence of a `core/post-content` leaf in the canvas tree) and resolves the target against the parsed post body instead — strictly a no-op on classic-theme posts (no leaf, behaviorally identical to `source: "template"`). Pass `source: "template"` to force the canvas-tree resolution (legacy behavior) or `source: "post_content"` to force parsing `getEditedPostContent()` regardless of the canvas state. In `post_content` mode `client_id` is rejected (parsed blocks have synthetic clientIds); use `block_name`, `block_path`, or `block_index`. The reported `client_id` in `post_content` mode is the inner-store clientId read off the located `[data-block]` element.
- `wp-gutenberg_clear_blocks` — wipe the post body's blocks; on `template-locked` FSE posts it empties only the `core/post-content` inner blocks and leaves the surrounding template intact (returns the count removed)

Plus custom actions usable in any tool's `actions[]`: `gutenberg_insert`,
`gutenberg_set_attribute`, `gutenberg_select_block`, `gutenberg_remove`,
`gutenberg_clear`.

### `custom` — tools from a JSON file

Registers tools described in the JSON file named by
`BROWSER_MCP_CUSTOM_CONFIG` (a `~/` path works). Each tool runs a command
from the file. It either returns the command's output, or types the output
into fields the agent names and never returns it, which keeps values such
as passwords out of the agent's context. The file is checked at startup,
and the server doesn't start when it has an unknown key or version.

```json
{
  "version": 1,
  "tools": {
    "accounts": {
      "description": "List the logins saved for the current page.",
      "run": ["my-vault", "list", "{url}"],
      "output": "return"
    },
    "login": {
      "description": "Type a saved login into the form. Doesn't submit it.",
      "params": {
        "account": { "description": "Account id from custom_accounts", "required": true },
        "username_selector": { "description": "Username field" },
        "password_selector": { "description": "Password field" }
      },
      "fill": [
        { "target": "{username_selector}", "run": ["my-vault", "get", "{url}", "username", "{account}"] },
        { "target": "{password_selector}", "run": ["my-vault", "get", "{url}", "password", "{account}"] }
      ],
      "errors": { "1": "Not saved for this site.", "4": "The vault is locked: {stderr}" },
      "timeout_ms": 15000
    }
  }
}
```

Each tool becomes `custom_<name>` and takes the same [page
fields](#choosing-the-page) as every page tool (`url` for a one-shot browser,
`session_id`, `tab_id`, `viewport`, `actions`, `wait_for_network_idle`,
`delay`, `keep_session` and the other one-shot browser fields), plus its own
`params`. A `fill` tool in a one-shot browser types into a page that closes
when the call ends, so pass a session or `keep_session: true`. A config file
can't name a param after any of those fields, or `timeout`; the loader reports
it as reserved. These rules apply:

- A tool has either `run` with `"output": "return"`, or `fill` steps. A
  `fill` step's `target` is one placeholder naming the param that holds the
  field's selector. Steps whose selector wasn't passed are skipped.
- `{url}` is the page's URL, or for a fill step the URL of the frame that
  holds the field. The agent can't set it. Other placeholders must be
  declared params, and a value starting with `-` is refused.
- Commands run without a shell, with the server's environment, so put the
  command's folder (and its interpreter's) on the server's `PATH`.
- Exit code 0 is success, whatever is on stderr. Other codes return
  `errors[code]` or `errors.default`, where `{stderr}` is the command's
  stderr. One trailing newline is removed from a value before typing it.
- Values are only typed on https pages or on localhost (including
  `*.localhost` names), not while a trace
  is recording, and not when the page has moved to another origin since the
  command started. Results only say how many characters were typed.

The agent can still read a typed value back from the page (for example with
`evaluate_script`), so this keeps values out of tool results but doesn't
hide them from an agent that looks for them.

### Large results: `result_path`

These tools accept `result_path`: `page_log`, `dom_snapshot`,
`accessibility_snapshot`, `axe_audit`, `compare`, `align_elements`,
`computed_styles`, `evaluate_script`, `list_interactive_elements`,
`design-compare_design_audit`, `wp-gutenberg_check_block` and
`wp-gutenberg_block_html`. The tool then writes its result to that file instead
of returning it, and the response is one line:

```
Result written to /abs/path/audit.json (14128 bytes, sha256 96af…f6f6). elements found 1/1; properties matching 2/2; visual score 0.7806 (no match); …
```

The file holds exactly the text the tool would have returned inline
(several text parts joined by newlines), so its sha256 identifies the result
and a consumer can parse it the same way. When the result has notes after the
main result, the line ends with "The file has N notes after the result."
Relative paths resolve against the
working directory, like `output_dir`; an existing file is overwritten. Errors
and images are still returned inline. A plugin opts a tool in with
`resultFile: true` and can return a `_summary` string for the line.

### Tool arguments

Every parameter and result key is snake_case. A top-level argument that
differs from one the tool defines only in snake_case vs camelCase is renamed
(`fullPage` reaches `screenshot` as `full_page`). Keys nested inside objects
(`actual`, `expected`, `elements[]`, `cookies[]`, `inner_blocks[]`) aren't
mapped, so write them in snake_case. Any other argument the tool doesn't
define is an error and the tool doesn't run, so a misspelled destination never
falls back to the default folder.

## Actions

Every page tool accepts an `actions` array of steps that run on the page after
it loads (and, on each side of `compare`, `align_elements` and
`design_audit`, before the capture):

| Action | Params |
|---|---|
| `click` | `selector`, `optional?`, `timeout?`, `force?`, `position?` |
| `type` | `selector`, `text`, `optional?`, `timeout?` |
| `wait_for_selector` | `selector`, `optional?`, `timeout?` |
| `wait` | `ms` |
| `scroll_to` | `selector`, `optional?`, `timeout?` |
| `evaluate` | `script` (fire-and-forget; use `evaluate_script` to get a value) |
| `hover` | `selector`, `optional?`, `timeout?`, `force?`, `position?` |
| `select` | `selector`, `value`, `optional?`, `timeout?` |
| `assert_visible` / `assert_hidden` | `selector`, `timeout?` |
| `assert_attribute` | `selector`, `attribute`, `equals?` or `absent?` |
| `assert_text` | `selector`, `contains?` or `equals?` |
| `assert_count` | `selector`, `equals` |

Assertion actions never abort the sequence — they collect pass/fail and
return a summary alongside the tool's main result.

A core step with a missing or wrong-type field (`click` without `selector`,
`wait` with a string `ms`) is rejected before the tool launches a browser.
The tool schema describes each step as `{action, ...fields}` and lists the
fields in its description, so the schema stays small.

Plugins can register custom action types (e.g. `gutenberg_insert`,
`gutenberg_set_attribute`).

## BrowserStack

Any call that opens a one-shot browser (a page tool with `url` and no
`session_id` or `tab_id`) accepts `use_browser_stack: true` to run the call on
BrowserStack instead of a local browser. `open_session` accepts the same
fields to open a **persistent** BrowserStack session whose `session_id` is
reused across calls (see [§ Sessions + BrowserStack](#sessions--browserstack)).
With `session_id` or `tab_id` these fields are an error that names
`open_session`. Set `BROWSERSTACK_USERNAME` / `BROWSERSTACK_ACCESS_KEY` first.

Per-call targeting:

| Param | Applies to | Notes |
|---|---|---|
| `browser_stack_os` | desktop | OS host, e.g. `"Windows"`, `"OS X"`. Default `"Windows"`. Ignored when `browser_stack_device` is set. |
| `browser_stack_os_version` | desktop + device | `"11"` / `"Sequoia"` for desktop, or the iOS version (e.g. `"17"`) for a device. Desktop default `"11"`. |
| `browser_stack_device` | real device | Real device name, e.g. `"iPhone 15 Pro Max"`. Routes the call to a **real iOS device running Apple Safari**. |
| `browser_stack_local` | any | `true` opens a BrowserStack Local tunnel so the session can reach private / localhost URLs served from the MCP host. Needs `BROWSERSTACK_ACCESS_KEY`. See [Local URLs](#local-urls-browserstack-local) below. |
| `browser_stack_local_log` | any | Tunnel log file. Default `$BROWSER_MCP_BROWSERSTACK_LOCAL_LOG`, else `<$BROWSER_MCP_OUTPUT_DIR or .browser>/browserstack-local.log`. Only applies to the call that starts the tunnel. |

```bash
# Desktop WebKit on macOS Sonoma (NOT Safari — Playwright-WebKit on a Mac host)
screenshot --url=https://example.com --use_browser_stack=true \
  --browser=webkit --browser_stack_os="OS X" --browser_stack_os_version=Sonoma

# Real iOS Safari on a physical iPhone
screenshot --url=https://example.com --use_browser_stack=true \
  --browser_stack_device="iPhone 15 Pro Max" --browser_stack_os_version=17
```

Notes:
- Desktop `browser: webkit` maps to BrowserStack's `playwright-webkit` — that is
  WebKit on a host OS, **not** Apple Safari. Real Safari requires
  `browser_stack_device` (a real iOS device).
- Real devices boot slowly; the first navigation can take 60–90s (handled
  automatically with a longer timeout).
- The BrowserStack-side idle timeout is set to its 5-minute max so sessions
  survive gaps between calls.
- **Video:** Playwright's `record_video` does not work over the BrowserStack
  connection (no local webm is produced). BrowserStack records every session
  server-side automatically — retrieve the video from its dashboard or REST API
  (`builds.json` → build sessions → `video_url`).
- **Real Android is not supported yet.** The device allocates, but BrowserStack
  serves a Playwright connection that neither `connect()` nor `connectOverCDP()`
  can consume (reproduced with BrowserStack's own SDK); tracked as a
  BrowserStack-side issue. Use a desktop OS or a real iOS device.

### Local URLs (BrowserStack Local)

`browser_stack_local: true` starts a [BrowserStack Local](https://www.browserstack.com/local-testing)
tunnel (via the `browserstack-local` daemon) so the remote browser / device can
reach URLs served from the machine running the MCP — `localhost`, a dev vhost,
an internal-only host. The tunnel is a shared, ref-counted singleton: it comes
up on the first tunneled session and tears down when the last one closes. Only
`BROWSERSTACK_ACCESS_KEY` is required.

The tunnel writes its log to `.browser/browserstack-local.log` (inside
`BROWSER_MCP_OUTPUT_DIR` when set) instead of the `browserstack-local`
package's default `local.log` in the working directory. Set
`BROWSER_MCP_BROWSERSTACK_LOCAL_LOG` or pass `browser_stack_local_log` to put it
elsewhere. The path is fixed when the tunnel starts, so a call that joins an
already-running tunnel doesn't move its log.

The URL you navigate to is not constrained by the MCP — you pass any host in
`url` / `navigate`. Two things determine whether it actually resolves:

- **The host must resolve from the MCP machine.** The tunnel daemon runs where
  the MCP runs (e.g. inside WSL, not Windows), so the hostname has to resolve
  there — add it to that box's `/etc/hosts` / resolver if it's a custom name.
- **On real iOS, `.localhost` is not tunnel-routable.** Safari treats the
  `.localhost` TLD as loopback (RFC 6761) and never sends it through the tunnel.
  Use a public host that resolves to loopback instead — BrowserStack's own
  `bs-local.com` (apex only, no subdomains), or a wildcard dev domain you
  control (`*.dev.example.com → 127.0.0.1`), which also preserves per-subdomain
  vhosts. Host-sensitive apps (e.g. WordPress, whose `siteurl`/`home` pin a
  canonical host and would otherwise 301-redirect the device away) must be told
  to accept the alternate `Host`.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `BROWSER_MCP_BASE_URL` | — | Prefix for relative URLs in tool params. |
| `BROWSER_MCP_OUTPUT_DIR` | `.browser` | Artifacts directory (screenshots, videos, traces, downloads) for any call that doesn't pass `output_dir`. |
| `BROWSER_MCP_PLUGINS` | — | Comma-separated plugin names to load (e.g. `dev,wp,wp-gutenberg`). |
| `BROWSER_MCP_FILE_ROOT` | — | Folder the browser may read `file://` URLs from (absolute, or relative to the server's working directory). A `file://` request outside it fails with `net::ERR_ACCESS_DENIED` before the file is read, however it was reached: `navigate`, an iframe, a popup, a download, or a script setting `location.href`. Symlinks are followed to where they point, and on WSL a Windows browser's `file:///C:/…` and `file://wsl.localhost/<distro>/…` URLs are mapped to WSL paths. Firefox opens no `file://` URL at all while it's set, inside the folder or not: browser-mcp's own navigations there only accept `http(s):`, `data:`, `blob:` and `about:blank`, and Firefox already refuses file URLs that pages ask for. BrowserStack browsers are remote and aren't affected. Turning it on disables the HTTP cache in the Chromium and WebKit contexts browser-mcp opens; with `attach_cdp` that includes the profile's other tabs while the session is open. |
| `BROWSER_MCP_MAX_BROWSERS` | `3` | Max concurrent one-shot browser launches. `0` = unlimited. |
| `BROWSER_MCP_MAX_SESSIONS` | `5` | Max persistent sessions open at once. `0` = unlimited. |
| `BROWSER_MCP_LAUNCH_TIMEOUT` | `30000` | Per-launch timeout in ms. |
| `BROWSER_MCP_LAUNCH_RETRIES` | `2` | Launch retries. |
| `BROWSER_MCP_TOOL_TIMEOUT` | `90000` | Hard tool timeout in ms. |
| `BROWSER_MCP_REALISTIC_UA` | `1` | Send the user-agent string a visible window of the same Chromium sends (`Chrome/<major>.0.0.0`) instead of the headless one (`HeadlessChrome/...`). Firefox and WebKit headless UAs are already the same as headed. On a Linux host, headless Chromium sessions also send a visible window's client hints (`sec-ch-ua` and `navigator.userAgentData` without the `HeadlessChrome` brand) and, when no `locale` is set, its `Accept-Language` header. This covers pages, tabs, iframes, dedicated workers and popups, except a popup's first request and service workers. An explicit `user_agent` turns this off. Set `0` to keep the raw headless UA and client hints. |
| `BROWSER_MCP_GPU` | `0` | Hardware-accelerated (GPU) rendering for local browsers. Off by default, so Chromium renders with CPU SwiftShader and Firefox keeps Playwright's stock WebGL-off setting. Set `1` (or `true`/`on`/`yes`) to turn it on. **Chromium**: routes ANGLE→D3D12 so WebGL/canvas rasterization runs on the GPU instead of CPU SwiftShader (much lower CPU on shader-heavy pages). **Firefox**: enables WebGL, which is then GPU-accelerated automatically. **WebKit**: already GPU by default, unchanged. GPU and SwiftShader produce different pixels, so regenerate screenshot baselines after turning it on or off. On WSL, Chromium always gets `--disable-gpu-rasterization` (with or without this setting): Mesa's d3d12 driver mis-paints rounded boxes with a semi-transparent border (an X / "bowtie") and concave SVG arcs when page content is rasterized on the GPU. Compositing and WebGL stay on the GPU. |
| `BROWSER_MCP_NETWORK_IDLE_TIMEOUT` | `15000` | Navigation `networkidle` timeout before falling back to `load`. |
| `BROWSER_MCP_PRODUCT` | `edge` (WSL/Win) / `chrome` (macOS/Linux) | Which Chromium-channel browser auto-launch uses. One of `edge`, `chrome`, `brave`, `vivaldi`, `opera`. Throws on typo. |
| `BROWSER_MCP_EXECUTABLE_PATH` | per-product default | Path to the browser executable for `open_session({ attach_cdp: true })` auto-launch. Overrides the product's canonical default; required for Opera on Windows (no machine-wide path). Per-call `executable_path` overrides this. |
| `BROWSER_MCP_AGENT_PROFILES` | — | `;`-separated `user_data_dir` paths that belong to the agents (e.g. `C:\edge-cdp-profile`). Before launching a browser on one, browser-mcp turns off translation in its `Default/Preferences`. Other user-supplied profiles are never edited. |
| `BROWSER_MCP_CDP_DEBUG` | `0` | When `1`, the WSL CDP relay logs activity to `%TEMP%\browser-mcp\<session>\relay.log`. |
| `BROWSER_MCP_CUSTOM_CONFIG` | — | JSON file defining the `custom` plugin's tools. Required by that plugin. |
| `WP_URL` / `WP_USERNAME` / `WP_PASSWORD` | — | One WordPress site for the `wp` and `wp-gutenberg` plugins. The plugins need either `WP_URL` or `WP_SITES`. |
| `WP_SITES` | — | Comma-separated site names (e.g. `LOCAL,PROD`). Each site reads `WP_URL_<NAME>`, `WP_USERNAME_<NAME>`, `WP_PASSWORD_<NAME>`, and optionally `WP_LOGIN_URL_<NAME>`, `WP_SESSION_TTL_<NAME>`, `WP_REQUIRE_ALLOW_WRITE_<NAME>`. When set, the unsuffixed `WP_URL` set is ignored. |
| `WP_LOGIN_URL` | `{WP_URL}/wp-login.php` | Custom WP login page. |
| `WP_SESSION_TTL` | `3600` | Seconds to cache the WP login session. Also the default for `WP_SESSION_TTL_<NAME>`. |
| `WP_REQUIRE_ALLOW_WRITE` | off | When `1`/`true`/`yes`/`on`, `wp-gutenberg` tools refuse to save posts on the site unless the call passes `allow_write: true`. |
| `BROWSERSTACK_USERNAME` / `BROWSERSTACK_ACCESS_KEY` | — | Required when any tool is called with `use_browser_stack: true`. The access key also authenticates the `browser_stack_local` tunnel. See [BrowserStack](#browserstack). |
| `BROWSER_MCP_BROWSERSTACK_LOCAL_LOG` | `<BROWSER_MCP_OUTPUT_DIR>/browserstack-local.log` | Log file for the `browser_stack_local` tunnel. A call's `browser_stack_local_log` overrides it. |

## Writing a plugin

A plugin implements `ScreenshotPlugin`:

```ts
import type { ScreenshotPlugin, PluginContext, PluginConfigSchema } from "../types.js";

const myPlugin: ScreenshotPlugin = {
  name: "my-plugin",
  version: "0.1.0",

  // Optional — enforce declared prereqs.
  dependencies: ["wp"],

  // Optional — when false, registered tool names are NOT prefixed with
  // the plugin name. Default: true.
  prefixTools: true,

  getConfigSchema(): PluginConfigSchema {
    return {
      myApiKey: { envVar: "MY_API_KEY", required: true, description: "API token" },
    };
  },

  async register(ctx: PluginContext, resolvedConfig) {
    ctx.registerTool({
      name: "do_thing",
      description: "Do a domain-specific thing.",
      schema: { target: z.string() },
      handler: async (params) => ({ content: [{ type: "text", text: "done" }] }),
      // Optional — adds a `result_path` param for large results (see
      // § Large results). The handler may return `_summary` for the line.
      resultFile: false,
    });

    ctx.registerMode("my-mode", [async (context, page) => { /* hook */ }],
      "Short description of what this mode attaches to a context.");

    ctx.registerAction("my_plugin_do", async (page, params) => { /* ... */ });
  },
};
```

Register the plugin in `src/plugins/loader.ts` as a lazy import.

A tool that works on a page spreads `pageTargetFields()` (from
`utils/schemas.ts`) into its schema and runs its work inside
`withTarget(params, { tool: "do_thing" }, async ({ page }) => …)` (from
`utils/target.ts`), so it takes the same page fields and gets the same
one-shot and session handling as every core tool. Warnings and notes go in
`content` as text parts after the main result (`withNotes`, from
`utils/result.ts`).

Core principles for plugins:

1. **Plugins consume core, never bypass it.** No plugin opens its own
   browser or ships its own screenshot path. If you need something core
   doesn't provide, add it to core.
2. **Name plugins by domain, not site.** `wordpress`, `shopify-admin`;
   never `acme-store`.

## License

[PolyForm Strict License 1.0.0](LICENSE.md)
