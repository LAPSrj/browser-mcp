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
- **Multi-browser.** Chromium, Firefox, and WebKit for ephemeral calls and
  persistent sessions alike. Optional BrowserStack for remote desktop browsers
  (any OS) and real iOS Safari devices, with Local tunneling to test
  private / localhost URLs.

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

Every core primitive is runnable directly:

```bash
# Ephemeral (spins up a browser, runs one action, shuts down)
node dist/index.js navigate --url=https://example.com
node dist/index.js element_screenshot --url=https://example.com --selector=h1
node dist/index.js multi_screenshot --url=https://example.com --fullPage=true

# With a plugin
BROWSER_MCP_PLUGINS=dev node dist/index.js evaluate_script \
  --url=https://example.com --script="return document.title"
```

`--help` lists every tool.

JSON values work as-is: `--viewports='[{"width":375,"height":812}]'`.

> **Note on sessions via CLI.** `open_session` creates a session inside the
> current process. That session dies with the CLI invocation, so multi-call
> session flows are MCP-only. CLI use is best for one-shot ephemeral tools.

## Core

### Session lifecycle

| Tool | Purpose |
|---|---|
| `open_session` | Start a persistent browser session. Returns `session_id`. Optional `browser`, `viewport`, `url`, `user_agent`, `locale`, `timezone`, `record_video`, `idle_ttl_ms`, `wall_ttl_ms`, `output_dir`, `headless`, `attach_cdp`, `auto_launch`, `executable_path`, `user_data_dir`, `ignore_https_errors`, `has_touch`, `reduced_motion`, `color_scheme`, `forced_colors`, `contrast`, `human_behavior`, `download_dir`, `init_script`, `useBrowserStack`, `browserStackOs`, `browserStackOsVersion`, `browserStackDevice`, `browserStackLocal`, `browserStackLocalLog`. |
| `emulate_media` | Set the reduced motion, color scheme, forced colors and contrast preferences every tab of a session reports. See [Media preferences](#media-preferences-emulate_media). |
| `close_session` | Close a session by id. Returns video paths if recording was on. |
| `list_sessions` | List open sessions with tabs, TTLs, and next expiry. |
| `pause_session` | Snapshot a session's storage state (cookies + local/sessionStorage + launch shape) and close it. The returned `snapshot` is opaque JSON the caller persists. For human-in-loop handovers (captcha / MFA solved in a separate headed window). Not supported on `attach_cdp` sessions or while recording video / tracing. |
| `resume_session` | Reopen from a `pause_session` snapshot. Returns a NEW `session_id` — the resumed context inherits storage state but is a fresh session. Browser engine locked to the snapshot; per-call overrides for `headless`, `idle_ttl_ms`, `wall_ttl_ms`, `output_dir`. |

Primitives that act on a loaded page (interaction, reads, waits, `reload`,
`save_pdf`, `save_html`) require `session_id` (plus `tab_id` for multi-tab
sessions), because they have no `url` to load. `navigate` and the tools that
take a `url` also run without a session, in a throwaway ephemeral context.

#### Touch devices (`has_touch`)

Without it, every page is a desktop with a fine pointer and hover, at any
viewport width, so CSS inside `@media (pointer: coarse)`,
`(any-pointer: coarse)` or `(hover: none)` never applies. `has_touch: true`
emulates a touchscreen so those queries match, for example to measure
touch-target sizes at a phone viewport. It's accepted by `open_session` and by
every tool that runs a one-shot browser (any tool with `useBrowserStack`), in
Chromium, Firefox and WebKit, and `pause_session` keeps it. It sets up a new
browser context, so it's ignored with `session_id` and rejected with
`attach_cdp`. A real BrowserStack device is already touch and ignores it.

#### Media preferences (`emulate_media`)

`emulate_media({ session_id, reduced_motion, color_scheme, forced_colors,
contrast })` sets the user preferences a session's tabs report to CSS media
queries and `matchMedia`: `prefers-reduced-motion`, `prefers-color-scheme`,
`forced-colors` and `prefers-contrast`. The settings apply to every tab of the
session, including tabs it opens later, and last until it closes. A popup gets
them right after it opens. `open_session` takes the same four options and
applies them before the first page loads, and `pause_session` keeps them. An
omitted feature keeps its setting. `null` goes back to the default: light,
no-preference and none in a Playwright session, or the browser's own setting
with `attach_cdp`. CSS updates at once, but a script that read `matchMedia`
while the page loaded sees the change only after a reload. A tab with a
dialog waiting gets the settings once the dialog is answered, and the result
lists it in `applies_after_dialog`. It works in Chromium, Firefox and WebKit
and with `attach_cdp`, and closing an `attach_cdp` session stops the
emulation on tabs that stay open. The CSS media type (`print`) isn't offered, because Chromium drops it on the next
navigation in browser-mcp's sessions; `save_pdf` renders print styles.

#### Scripts before the page's own (`init_script`)

`open_session({ init_script })` runs a string of JavaScript in every page and
frame of the session after the document is created and before any of the
page's scripts, on every navigation. It's how to see what a page sets up at
startup, for example by wrapping `EventTarget.prototype.addEventListener` or
`IntersectionObserver` and logging each call to a global that
`evaluate_script` reads later. It covers the session's popups and `open_tab`
tabs, and `pause_session` keeps it. With `attach_cdp` the browser context is
shared with the user's tabs and other sessions, so the script goes on this
session's tabs only. A popup or a `claim_tab` tab there gets it from its next
navigation, and closing the session removes it from tabs that stay open. The
one-shot `evaluate_script` takes it too, without `session_id`. A script that
doesn't parse is refused before the browser opens.

#### Sessions + video

Enabling `record_video: true` on `open_session` makes Playwright record the
entire browser context. Because videos grow fast, video-enabled sessions
default to a 2-minute wall TTL and cap at 10 minutes. Close the session to
finalize the webm — `close_session` returns the file paths.

#### Sessions + trace

For step-level debugging (DOM snapshots, network, console, action timeline),
enable the `dev` plugin and use `trace_start` / `trace_stop` around the
actions you want to capture. The result is a `trace.zip` openable with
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

`open_session({ useBrowserStack: true })` runs the persistent session on
BrowserStack's cloud grid instead of a local browser — the `session_id` is
reused across calls exactly like a local one. Add `browserStackDevice` (e.g.
`"iPhone 15 Pro Max"`) to run on a **real iOS device (Apple Safari)**;
otherwise it's a desktop OS host (`browserStackOs` / `browserStackOsVersion`).
Requires `BROWSERSTACK_USERNAME` / `BROWSERSTACK_ACCESS_KEY`.

- **Idle ceiling.** BrowserStack force-closes the remote session after 300s
  (5 min) of inactivity — its server-side maximum. Keep the session active
  (any tool call within ~5 min) or the next call surfaces a disconnect.
- **No `record_video`.** Rejected — Playwright's video API needs a
  locally-launched context, not a remote connect. BrowserStack records every
  session server-side regardless; fetch the video from its dashboard / REST API.
- **Mutually exclusive with `attach_cdp`.**
- **Local URLs (`browserStackLocal`).** `browserStackLocal: true` opens a
  BrowserStack Local tunnel so the remote browser / device can reach private
  URLs served from the machine running the MCP (localhost, a dev vhost, an
  internal host). The tunnel is shared and ref-counted — it starts on the first
  tunneled session and stops when the last one closes. Needs
  `BROWSERSTACK_ACCESS_KEY`. See [§ BrowserStack](#browserstack) for the
  host-resolution caveats (notably: `.localhost` is not tunnel-routable on real
  iOS).
- **Real-device uploads.** `upload_file` (setInputFiles) injects a file into an
  `<input>` on a real device, but `click_to_upload` cannot — real iOS Safari
  surfaces no file-chooser event to automation (the picker is native OS UI), so
  it fast-fails with a clear message. To verify a genuine tap would land on the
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

`navigate`, `go_back`, `go_forward`, `reload` — all accept `session_id`. The
ephemeral `navigate` is useful as a "load this page, return status/title"
probe. The session-bound variants require `session_id`.

`navigate` returns actionable diagnostics on page load failures: certificate
errors suggest using `ignore_https_errors` or switching to HTTP; DNS failures,
connection refused, and HTTP 5xx are reported with clear error messages.

### Interaction

`click`, `type_text`, `press_key`, `hover`, `scroll`, `drag`,
`select_option`, `check`, `uncheck`, `upload_file`, `click_to_upload`,
`drop_to_upload`. All need `session_id`.

The selector syntax (CSS, `role=`, `text=`, ` >>> ` into iframes) is sent
once as the server's MCP instructions instead of in every `selector`
parameter.

`click` returns rich context about what happened: the element's metadata
(tag, type, role, href, form action/method, disabled state), whether
navigation occurred (new URL + title), page errors after navigation, and
warnings when `force:true` is used on a disabled element.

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

**Three ways to upload**, pick by how the page is built:

- `upload_file` — inject files straight into an `<input>` (Playwright
  `setInputFiles`). Works everywhere, including real iOS devices, but never
  clicks / triggers user activation.
- `click_to_upload` — perform a genuine click on a trigger that opens the
  browser's file chooser, then supply the files. For buttons/labels that open a
  hidden or synthetic input. **Desktop only** — real iOS Safari surfaces no
  chooser event, so it fast-fails there (use `upload_file`).
- `drop_to_upload` — simulate a drag-and-drop onto a dropzone that has no usable
  `<input>` (dropzone.js / react-dropzone). **Desktop pattern.**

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
  do, it fails and lists one selector per iframe. `wait_for_selector` keeps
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

`wait_for_selector`, `wait_for_url`, `wait_for_load_state`, `wait` (sleep).

Pattern matching in `wait_for_url` is a substring by default; wrap the
string in `/…/flags` form for a regex (e.g. `"/checkout-[0-9]+/i"`).

### Reads

`get_text`, `get_attribute`, `get_html`, `get_url` — all need `session_id`.
Returned content is the element's visible text,
attribute value, outerHTML, or the current URL + title.

### Tabs (session-scoped)

`open_tab`, `switch_tab`, `list_tabs`, `close_tab`. Each session holds an
active tab; every subsequent primitive targets the active tab unless you
pass an explicit `tab_id`.

### Cookies + storage (session-scoped)

`get_cookies`, `set_cookies`, `clear_cookies`, `get_storage`, `set_storage`,
`clear_storage`. Storage tools accept `area: "local" | "session"`.

### Capture + save

| Tool | Scope | Notes |
|---|---|---|
| `screenshot` | Session-bound | Screenshot a session's active (or named) tab. Optional `selector` (crop to element), `full_page`. Returns the page URL and title alongside the file path. |
| `multi_screenshot` | Ephemeral multi-browser / multi-viewport | Launches fresh browsers per call. Returns each result as text + preview image. Returns an error if the page cannot be loaded (certificate errors, DNS, connection refused). |
| `element_screenshot` | Ephemeral | Screenshot one CSS-selected element. Returns an error on page load failure. |
| `save_pdf` | Any | Chromium-only PDF export. |
| `save_html` | Any | Writes `page.content()` to disk. |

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
| `list_prompts` | The session's waiting prompts: `prompt_id`, `kind`, `tab_id`, `url`, plus `dialog_type` / `message` / `default_value`, `permissions`, or `realm` / `scheme` / `credentials_rejected`. |
| `respond_prompt` | `accept` or `dismiss` one. Dialog: `text` for `prompt()`. Permission: accept grants it to the origin and the page's call goes ahead, dismiss rejects only that call. Neither is saved in the profile, so a later session asks again. HTTP login: accept with `username` + `password`; wrong ones open a new prompt with `credentials_rejected: true`; dismiss gives the page the 401. |
| `handle_next_dialog` | Answer the next dialog on a tab without holding it, once. Call before the action that opens it. |

Every tool result on a session lists the session's waiting prompts. When a
prompt opens on the tab a call is working on, the call returns after one
second instead of waiting until it times out; what it started continues
once the prompt is answered. While a dialog is waiting, the page can't run
anything, so tools that touch that tab fail without running. Tools that
don't touch it still run: `list_prompts`, `respond_prompt`, `list_tabs`,
`open_tab`, `close_tab`, `close_session`, cookies, and downloads.
`list_sessions` and `open_session` also return `prompts`. Closing a session
dismisses its dialogs, rejects its permission requests, and cancels its
logins.

### Downloads (session-scoped)

| Tool | Purpose |
|---|---|
| `wait_for_download` | Wait for the oldest download this tool hasn't returned yet to finish, and return it. Call it after the click that starts the download; one that already finished comes back immediately. Optional `timeout` (default 30000). |
| `list_downloads` | Every download in the session with its state, path, and size, plus the folder new downloads go to. |
| `set_download_dir` | Change the folder for downloads that start after the call. Omit `path` to go back to the default. |

Each download comes back as:

```json
{ "id": 1, "tab_id": "main", "url": "https://…/report.pdf", "suggested_filename": "report.pdf",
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
- **`download_dir`** (on `open_session`, or later via `set_download_dir`)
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

| Tool | Purpose |
|---|---|
| `watch_page` | Save a watch for a session tab and start its background watcher. Returns the command to run. |
| `list_watches` | Every watch: URL, selector, whether the watcher is running, unread events, last event, command. |
| `unwatch_page` | Stop the watcher and delete the watch. |

```jsonc
{ "tool": "watch_page", "params": {
  "session_id": "…", "name": "support-chat",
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

- `watch_page` saves the watch in `~/.browser-mcp/watches/<name>/`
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
- `selector` is CSS, matched in the document and in open shadow roots. In
  items mode, pick the element holding only the message text, because a
  timestamp that changes ("now", "1 min") makes the same message look new.
  Only rendered elements count, so a virtualized list reports what it shows.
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

Tools that only DevTools can deliver — stuff a real user can't see.

| Tool | Description |
|---|---|
| `evaluate_script` | Run JS in the page context and return the value. |
| `console_capture` | Capture console logs. |
| `network_log` | Capture network requests. |
| `dom_snapshot` | Simplified DOM tree. |
| `accessibility_snapshot` | Accessibility tree + 6 hand-rolled structural checks. **Not** a full WCAG audit — use `axe_audit` for that. |
| `axe_audit` | Full axe-core WCAG 2.x audit. Session-aware. Returns structured violations / passes / incomplete / inapplicable with rule IDs and CSS selectors. |
| `computed_styles` | Effective CSS for an element; optional CSS source tracing. |
| `style_check` | Assert computed CSS properties match expected values. Pass a selector + expected map; returns pass/fail per property with mismatches. Optional `tolerance_px` for fuzzy numeric comparison. |
| `performance_metrics` | Core Web Vitals + load timing. |
| `visual_diff` | Pixel-diff two PNGs. |
| `compare_screenshot` | Screenshot + diff against a reference. |
| `compare_element` | Screenshot → crop element → diff against a reference. |
| `align_elements` | Find the (dx, dy) translation that aligns each element to a reference image. Pixel-grounded — bypasses DOM-coordinate trust. |
| `schema_extract` | Parse JSON-LD structured data blocks; flag common issues. |
| `page_metadata` | Title, OG tags, meta tags, favicon, lang. |
| `hit_test` | Geometric reachability probe: at a point (selector center or x/y) report the z-ordered hit stack (`elementFromPoint` / `elementsFromPoint`) and whether a genuine tap would land on / forward to a file input. Detects overlays / mispositioned inputs (the iOS file-picker tap bug). Works on real iOS. |
| `trace_start` / `trace_stop` | Playwright tracing bound to a session. |

Dev tools are registered without the `dev_` prefix so agents still call
them by their short, well-known names.

### `wp` — WordPress authenticated session

No tools. Registers the `wordpress` mode — any tool can opt in with
`use: "wordpress"` to attach the cached wp-login.php cookie to the browser
context. For one site, set `WP_URL`, `WP_USERNAME`, `WP_PASSWORD`.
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
`save_before_frontend` step of `screenshot_block` / `compare_block` /
`block_html`) plus the `gutenberg_clear` action. It doesn't cover scripts
passed to `wp-gutenberg_evaluate` / `evaluate_script` or clicks in wp-admin
under `use: "wordpress"`.

### `wp-gutenberg` — Gutenberg editor workflows

Depends on `wp`. Enable with `BROWSER_MCP_PLUGINS=wp,wp-gutenberg`.
Every tool takes an optional `site` (a `WP_SITES` name, any case). Without
it, a tool uses the site of the `session_id` page when that page is on a
configured site, otherwise the first site. Tools that can save also take
`allow_write` (see the write guard above).
Provides block-level tools for WordPress block editor workflows:

- `wp-gutenberg_insert_block` — insert a block via `wp.data`; accepts `inner_blocks` for InnerBlocks parents (recursive tree seeding) and `save: true` to persist (default is in-memory only, ephemeral). On `template-locked` FSE posts (WP 6.5+ block themes) the outer store top level is the locked template canvas — inserting there is silently rejected — so insertion auto-targets the editable post body (the `core/post-content` controlled inner-block list); pass an explicit `root_client_id` to override, and classic / `post-only` posts are unaffected
- `wp-gutenberg_get_blocks` — list blocks in a post
- `wp-gutenberg_screenshot_block` — editor / frontend screenshots
- `wp-gutenberg_inspect_toolbar` — structured block toolbar listing
- `wp-gutenberg_compare_block` — resolve + screenshot + diff in one call
- `wp-gutenberg_evaluate` — run JS in an authenticated editor page
- `wp-gutenberg_check_block` — insert + validate + a11y + screenshots; on `template-locked` FSE posts it inserts into the post body (not the locked canvas root), so the validity verdict reflects the real block instead of a false negative
- `wp-gutenberg_publish` — save / publish a post
- `wp-gutenberg_block_html` — normalized editor + frontend HTML for structural diffing. Strips Gutenberg-universal noise (RichText UX, useBlockProps decoration, components-* / appender chrome, default classes for `supports.className: false` blocks, semantic no-ops). It clears the editor's block selection before reading, so a block that's selected (as `insert_block` leaves the block it adds) is read the way it renders deselected, like the frontend, without the placeholders a selected block shows for its empty fields. `compare_namespaces` (e.g. `["acme"]`) limits the comparison to the blocks you own: each block from another namespace inside the target (core, or a plugin's) becomes `<ignored-block name="core/list">` on both sides, because only its owner can change either side's markup (core/list-item's editor RichText `<div>`, for example). The marker holds the listed-namespace blocks that were inside the ignored block, which are compared as usual, and the response's `ignored_blocks` lists `{ name, count }` per block name, counting only the outermost ignored blocks. The frontend has no block markers, so an ignored block's frontend counterpart is the element at the same position with the same tag, and a kept block inside it pairs with the element that has its tag and default `wp-block-…` class (else its class list), in order per name. An editor block with no counterpart still becomes a marker, so the frontend markup it should have matched shows as a difference. The target block is always compared. Generated ids get the same value on both sides without matching any theme's id format: the editor's `block-{clientId}` wrapper id becomes the block's anchor when it has one; otherwise it and the id on the frontend element at the same position both become `generated-id-{n}` (or the editor id is removed when the frontend element has none). Ids derived from them (`{id}-heading`) and references in `aria-*`, `for` and `href="#…"` follow. Accepts `strip_attributes` / `strip_classes` / `strip_css_vars` / `strip_subtrees` for project-specific runtime artifacts (intersection observers, scroll listeners, hydration markers). On block-theme posts the editor wraps the post body in a canvas template tree (`core/template-part → main → core/post-content → footer`) where `core/post-content` is a renderer leaf and the post body blocks live in a nested `useEntityBlockEditor("postType","post")` provider invisible to `core/block-editor.getBlocks()`. The default `source: "auto"` detects this case (presence of a `core/post-content` leaf in the canvas tree) and resolves the target against the parsed post body instead — strictly a no-op on classic-theme posts (no leaf, behaviorally identical to `source: "template"`). Pass `source: "template"` to force the canvas-tree resolution (legacy behavior) or `source: "post_content"` to force parsing `getEditedPostContent()` regardless of the canvas state. In `post_content` mode `client_id` is rejected (parsed blocks have synthetic clientIds); use `block_name`, `block_path`, or `block_index`. The reported `client_id` in `post_content` mode is the inner-store clientId read off the located `[data-block]` element.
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

Each tool becomes `custom_<name>` and takes `session_id` (required) and
`tab_id`, plus its own `params`. These rules apply:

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

`wp-gutenberg_block_html` and `design-compare_design_audit` accept
`result_path`. The tool then writes its result to that file instead of
returning it, and the response is one line:

```
Result written to /abs/path/audit.json (14128 bytes, sha256 96af…f6f6). elements found 1/1; properties matching 2/2; visual score 0.7806 (no match); …
```

The file holds exactly the text the tool would have returned inline
(several text parts joined by newlines), so its sha256 identifies the result
and a consumer can parse it the same way. Relative paths resolve against the
working directory, like `output_dir`; an existing file is overwritten. Errors
and images are still returned inline. A plugin opts a tool in with
`resultFile: true` and can return a `_summary` string for the line.

### Tool arguments

An argument that differs from one the tool defines only in snake_case vs
camelCase is renamed (`outputDir` works on `screenshot`, `output_dir` on
`multi_screenshot`). Any other argument the tool doesn't define is an error
and the tool doesn't run, so a misspelled destination never falls back to the
default folder.

## Actions

Every ephemeral tool accepts an `actions` array of pre-run steps:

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

Any tool that opens an ephemeral context (no `session_id`) — `multi_screenshot`,
`element_screenshot`, and the `dev` / `design-compare` plugin tools — accepts
`useBrowserStack: true` to run the call on BrowserStack instead of a local
browser. `open_session` accepts the same flags to open a **persistent**
BrowserStack session whose `session_id` is reused across calls (see
[§ Sessions + BrowserStack](#sessions--browserstack)). Set
`BROWSERSTACK_USERNAME` / `BROWSERSTACK_ACCESS_KEY` first.

Per-call targeting:

| Param | Applies to | Notes |
|---|---|---|
| `browserStackOs` | desktop | OS host, e.g. `"Windows"`, `"OS X"`. Default `"Windows"`. Ignored when `browserStackDevice` is set. |
| `browserStackOsVersion` | desktop + device | `"11"` / `"Sequoia"` for desktop, or the iOS version (e.g. `"17"`) for a device. Desktop default `"11"`. |
| `browserStackDevice` | real device | Real device name, e.g. `"iPhone 15 Pro Max"`. Routes the call to a **real iOS device running Apple Safari**. |
| `browserStackLocal` | any | `true` opens a BrowserStack Local tunnel so the session can reach private / localhost URLs served from the MCP host. Needs `BROWSERSTACK_ACCESS_KEY`. See [Local URLs](#local-urls-browserstack-local) below. |
| `browserStackLocalLog` | any | Tunnel log file. Default `$BROWSER_MCP_BROWSERSTACK_LOCAL_LOG`, else `<$BROWSER_MCP_OUTPUT_DIR or .browser>/browserstack-local.log`. Only applies to the call that starts the tunnel. |

```bash
# Desktop WebKit on macOS Sonoma (NOT Safari — Playwright-WebKit on a Mac host)
multi_screenshot --url=https://example.com --useBrowserStack=true \
  --browser=webkit --browserStackOs="OS X" --browserStackOsVersion=Sonoma

# Real iOS Safari on a physical iPhone
multi_screenshot --url=https://example.com --useBrowserStack=true \
  --browserStackDevice="iPhone 15 Pro Max" --browserStackOsVersion=17
```

Notes:
- Desktop `browser: webkit` maps to BrowserStack's `playwright-webkit` — that is
  WebKit on a host OS, **not** Apple Safari. Real Safari requires
  `browserStackDevice` (a real iOS device).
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

`browserStackLocal: true` starts a [BrowserStack Local](https://www.browserstack.com/local-testing)
tunnel (via the `browserstack-local` daemon) so the remote browser / device can
reach URLs served from the machine running the MCP — `localhost`, a dev vhost,
an internal-only host. The tunnel is a shared, ref-counted singleton: it comes
up on the first tunneled session and tears down when the last one closes. Only
`BROWSERSTACK_ACCESS_KEY` is required.

The tunnel writes its log to `.browser/browserstack-local.log` (inside
`BROWSER_MCP_OUTPUT_DIR` when set) instead of the `browserstack-local`
package's default `local.log` in the working directory. Set
`BROWSER_MCP_BROWSERSTACK_LOCAL_LOG` or pass `browserStackLocalLog` to put it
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
| `BROWSER_MCP_OUTPUT_DIR` | `.browser` | Artifacts directory (screenshots, videos, traces, downloads) for any call that doesn't pass `output_dir` / `outputDir`. |
| `BROWSER_MCP_PLUGINS` | — | Comma-separated plugin names to load (e.g. `dev,wp,wp-gutenberg`). |
| `BROWSER_MCP_FILE_ROOT` | — | Folder the browser may read `file://` URLs from (absolute, or relative to the server's working directory). A `file://` request outside it fails with `net::ERR_ACCESS_DENIED` before the file is read, however it was reached: `navigate`, an iframe, a popup, a download, or a script setting `location.href`. Symlinks are followed to where they point, and on WSL a Windows browser's `file:///C:/…` and `file://wsl.localhost/<distro>/…` URLs are mapped to WSL paths. Firefox opens no `file://` URL at all while it's set, inside the folder or not: browser-mcp's own navigations there only accept `http(s):`, `data:`, `blob:` and `about:blank`, and Firefox already refuses file URLs that pages ask for. BrowserStack browsers are remote and aren't affected. Turning it on disables the HTTP cache in the Chromium and WebKit contexts browser-mcp opens; with `attach_cdp` that includes the profile's other tabs while the session is open. |
| `BROWSER_MCP_MAX_BROWSERS` | `3` | Max concurrent ephemeral browser launches. `0` = unlimited. |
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
| `BROWSERSTACK_USERNAME` / `BROWSERSTACK_ACCESS_KEY` | — | Required when any tool is called with `useBrowserStack: true`. The access key also authenticates the `browserStackLocal` tunnel. See [BrowserStack](#browserstack). |
| `BROWSER_MCP_BROWSERSTACK_LOCAL_LOG` | `<BROWSER_MCP_OUTPUT_DIR>/browserstack-local.log` | Log file for the `browserStackLocal` tunnel. A call's `browserStackLocalLog` overrides it. |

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

Core principles for plugins:

1. **Plugins consume core, never bypass it.** No plugin opens its own
   browser or ships its own screenshot path. If you need something core
   doesn't provide, add it to core.
2. **Name plugins by domain, not site.** `wordpress`, `shopify-admin`;
   never `acme-store`.

## License

[PolyForm Strict License 1.0.0](LICENSE.md)
