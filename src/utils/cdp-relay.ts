// WSL2 NAT mode cannot reach Windows-host loopback. Chromium's CDP endpoint
// binds to 127.0.0.1:<port> only, even with --remote-debugging-address=0.0.0.0
// (Chromium silently ignores non-localhost bind addresses since ~2023 hardening
// — affects all Chromium-channel browsers, not just Edge). We launch a small
// PowerShell TCP relay on the Windows side that listens on 0.0.0.0:<relay-port>
// and forwards to 127.0.0.1:<cdp-port>. WSL connects to the relay via the
// WSL-gateway IP. Do NOT remove without restoring an equivalent reachability
// path (mirrored networking detection / netsh portproxy / Go helper EXE).
//
// On native Windows / macOS / Linux, no relay is needed and the same code path
// connects directly to localhost:<cdp-port>.

import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { sanitizeProcessName } from "./browser-products.js";
import { isWsl, isWslMirrored, readWslGatewayIp, windowsSystemBinary, winToWslPath } from "./wsl.js";
import {
  aliveWindowsPids,
  finalizeSidecarTeardown,
  isLocalPidAlive,
  readSidecar,
  removeSession,
  withSidecarLock,
} from "./browser-sidecar.js";

export interface SpawnAttachCdpOptions {
  sessionId: string;
  /** Windows (or native-platform) path to the browser executable, e.g. C:\Program Files\Google\Chrome\Application\chrome.exe */
  executablePath: string;
  /**
   * Windows process name (lowercase, with .exe) used for Win32_Process
   * Name='<x>' filters when finding/killing the spawned procs. Must be the
   * actual process image name, e.g. "msedge.exe" for Edge, "chrome.exe" for
   * Chrome, "brave.exe" for Brave. Sanitized before interpolation into PS.
   */
  processName: string;
  /** Optional Windows path to override user-data-dir. When omitted, a session-scoped temp profile is used. */
  userDataDirOverride?: string;
  /** Browser --remote-debugging-port. Random 9300-9399 if omitted. */
  cdpPort?: number;
  /** PS relay listen port. Random 9400-9499 if omitted. WSL only. */
  relayPort?: number;
  /** How long to wait for CDP /json/version to come up (ms). Default 15000. */
  startupTimeoutMs?: number;
  /** Idle-timeout safety net for the PS relay (sec). Browser-PID-watch is the primary teardown trigger; this only fires if the watch fails. Default 600 (10 min). */
  relayIdleSeconds?: number;
  /**
   * When true, omit the `--hide-crash-restore-bubble` flag so Edge/Chromium
   * actually restores the previous session's tabs. The flag is required by
   * default to keep the "Restore tabs?" yellow bubble from intercepting the
   * agent's first click on a credentialed profile, but it ALSO disables
   * silent auto-restoration — so when the caller has explicitly asked to
   * resume the prior session (`sessionManager.open({ restore_previous_tabs:
   * true })`), the flag has to be left off. Restore mode also drops the
   * about:blank startup URL (it suppresses the restore) and adds
   * --restore-last-session. Default false.
   */
  restorePreviousTabs?: boolean;
}

export interface AttachCdpHandle {
  /** http URL to pass to chromium.connectOverCDP. */
  endpoint: string;
  /** Windows path to the user-data-dir actually used. */
  userDataDir: string;
  /** Browser root PID (the process image with --remote-debugging-port). null if we couldn't resolve it. */
  browserPid: number | null;
  /** PS relay PID. null on native (no relay). */
  relayPid: number | null;
  /** Relay port if WSL, else null. */
  relayPort: number | null;
  /** Browser CDP port. */
  cdpPort: number;
  /** WSL-gateway IP used for the endpoint, if WSL. */
  gateway: string | null;
  /**
   * How this handle was obtained:
   *  - "spawn": we launched Chromium fresh and own the lifecycle.
   *  - "existing": another browser-mcp session was already running on this
   *    profile; we attached to its CDP port instead of spawning a competitor.
   *    Our cleanup must NOT kill the browser unless we're the last attached
   *    session (refcount via the sidecar file).
   *  - "adopted": no live sidecar was found, but a browser-mcp-signature
   *    Chromium was discovered running on the requested user_data_dir
   *    (orphan from a prior Node-side crash). We spawned a fresh PS relay
   *    pointing at the orphan's CDP port and wrote a new sidecar so future
   *    open_session calls take the normal attach path. Lifecycle is treated
   *    the same as "spawn" — we now own the browser and kill it on was_last.
   */
  attachedVia: "spawn" | "existing" | "adopted";
  /** Tear down: kill relay, kill our browser profile procs, remove temp files. Idempotent. Refcount-aware. */
  cleanup: () => Promise<void>;
}

const RELAY_PS = String.raw`param(
    [int]$ListenPort,
    [int]$UpstreamPort,
    [string]$PidFile,
    [string]$LogFile,
    [int]$WatchPid,
    [int]$IdleSeconds = 600
)

# Suppress all error output to console; keep going on individual failures.
$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'

function L($m) {
    try { ('{0:o} {1}' -f (Get-Date), $m) | Out-File -FilePath $LogFile -Append -Encoding utf8 } catch {}
}

try {
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Any, $ListenPort)
    $listener.Start()
} catch {
    L ('bind-failed: {0}' -f $_.Exception.Message)
    exit 2
}

[IO.File]::WriteAllText($PidFile, "$PID")
L ('bound 0.0.0.0:{0} -> 127.0.0.1:{1} watch={2} idle={3}s pid={4}' -f $ListenPort, $UpstreamPort, $WatchPid, $IdleSeconds, $PID)

# Pre-build the per-connection forwarder script (runs in its own runspace).
# Avoids scriptblock-to-Action delegate casts (broken across PS 5 runspaces);
# uses Stream.CopyToAsync (returns Task) for one direction + synchronous
# CopyTo for the other inside this runspace's thread.
$forwarderScript = {
    param($client, $upstreamPort, $logFile)
    function FL($m) { try { ('{0:o} [conn] {1}' -f (Get-Date), $m) | Out-File -FilePath $logFile -Append -Encoding utf8 } catch {} }
    $upstream = $null
    try {
        $upstream = New-Object System.Net.Sockets.TcpClient('127.0.0.1', $upstreamPort)
        $cs = $client.GetStream()
        $us = $upstream.GetStream()

        # client→upstream: async (returns Task; runs on .NET threadpool)
        $upTask = $cs.CopyToAsync($us)
        # upstream→client: synchronous on this runspace's thread.
        try { $us.CopyTo($cs) } catch {}
        try { $cs.Close() } catch {}

        # Wait briefly for the other direction to drain after our side closed.
        try { [void]$upTask.Wait(2000) } catch {}
        try { $us.Close() } catch {}
    } catch {
        FL ('error: {0}' -f $_.Exception.Message)
    } finally {
        try { $client.Close() } catch {}
        if ($upstream) { try { $upstream.Close() } catch {} }
    }
}

$startedAt = Get-Date
$everConnected = $false
$activeRunspaces = New-Object System.Collections.ArrayList

while ($true) {
    if ($WatchPid -gt 0) {
        if (-not (Get-Process -Id $WatchPid -ErrorAction SilentlyContinue)) {
            L 'watched browser pid gone; exiting'
            break
        }
    }
    if (-not $everConnected) {
        $idle = (Get-Date) - $startedAt
        if ($idle.TotalSeconds -gt $IdleSeconds) {
            L 'idle timeout (no connections); exiting'
            break
        }
    }
    if (-not $listener.Pending()) {
        Start-Sleep -Milliseconds 100
        continue
    }

    $client = $listener.AcceptTcpClient()
    $everConnected = $true
    L 'accept'

    # Spawn the forwarder on a dedicated PowerShell runspace so it runs in parallel.
    $ps = [PowerShell]::Create().AddScript($forwarderScript).AddArgument($client).AddArgument($UpstreamPort).AddArgument($LogFile)
    $handle = $ps.BeginInvoke()
    [void]$activeRunspaces.Add(@{ ps = $ps; handle = $handle })

    # Reap completed runspaces opportunistically so they don't pile up.
    $done = @($activeRunspaces | Where-Object { $_.handle.IsCompleted })
    foreach ($r in $done) {
        try { $r.ps.EndInvoke($r.handle) | Out-Null } catch {}
        try { $r.ps.Dispose() } catch {}
        [void]$activeRunspaces.Remove($r)
    }
}

# Drain any in-flight forwarders briefly, then bail.
foreach ($r in $activeRunspaces) {
    try {
        if ($r.handle.AsyncWaitHandle.WaitOne(2000)) {
            $r.ps.EndInvoke($r.handle) | Out-Null
        }
    } catch {}
    try { $r.ps.Dispose() } catch {}
}

try { $listener.Stop() } catch {}
try { Remove-Item -Path $PidFile -ErrorAction SilentlyContinue } catch {}
L 'exited'
`;

function runPS(scriptText: string, timeoutMs = 5000): string {
  return execFileSync(
    windowsSystemBinary("WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", scriptText],
    { encoding: "utf8", timeout: timeoutMs },
  ).trim();
}

/**
 * What setBrowserWindows does to the browser's windows:
 *  - "hide": make every window invisible and click-through, with no taskbar
 *    button and no Alt+Tab entry, and give focus back to the window the user
 *    was in before "show".
 *  - "show": undo "hide", bring the browser to the front and focus it.
 *  - "sweep": hide windows that appeared since the last "hide" (a new window
 *    or popup), only while the browser is hidden.
 *  - "unhide": undo "hide" without focusing the browser (closing a session on
 *    a browser the user started).
 */
export type WindowAction = "hide" | "show" | "sweep" | "unhide";

export interface WindowResult {
  /** Top-level browser windows found. */
  windows: number;
  /** "show": the browser has focus. "hide": the browser doesn't have focus. null for the other actions. */
  focused: boolean | null;
}

/**
 * Hide or show an attach_cdp browser's windows (Windows: WSL or native).
 *
 * A hidden window is a transparent (alpha 0), click-through tool window at the
 * bottom of the window stack, so it has no taskbar button and no Alt+Tab
 * entry but still counts as visible to Chromium. Chromium keeps drawing it, so
 * screenshots work (verified live: 5/5 hidden). Other ways of hiding fail:
 * SW_HIDE and minimizing stop Chromium drawing (0/5 screenshots), and DWM
 * cloaking is refused for another process's window (access denied).
 *
 * The launch uses `start /MIN` so the window never takes focus. A minimized
 * window is hidden first and restored afterwards, so it never appears on screen.
 *
 * Window properties store the state, so every browser-mcp process sharing the
 * browser sees it: "bm-ex" holds a hidden window's original extended style,
 * and "bm-prev-fg" the window that had focus before "show".
 *
 * With waitForWindow, polls up to ~5s for a window to exist (fresh launch).
 */
export function setBrowserWindows(browserPid: number, action: WindowAction, waitForWindow = false): WindowResult {
  const script = String.raw`
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class BmWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);
  [DllImport("user32.dll")] static extern bool GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern bool SetProp(IntPtr h, string name, IntPtr v);
  [DllImport("user32.dll")] static extern IntPtr GetProp(IntPtr h, string name);
  [DllImport("user32.dll")] static extern IntPtr RemoveProp(IntPtr h, string name);
  // WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_TRANSPARENT
  const int HIDE_BITS = 0x80 | 0x80000 | 0x20;
  const int WS_EX_APPWINDOW = 0x40000;
  // Set above any 32-bit style, so a stored style of 0 still reads as hidden.
  const long STORED = 0x100000000L;
  static readonly IntPtr HWND_TOP = IntPtr.Zero, HWND_BOTTOM = (IntPtr)1;
  // SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE
  const uint KEEP = 0x13;

  static List<IntPtr> Wins(uint pid) {
    var wins = new List<IntPtr>();
    EnumWindows((h, l) => {
      uint p; GetWindowThreadProcessId(h, out p);
      if (p != pid || !IsWindowVisible(h)) return true;
      var sb = new System.Text.StringBuilder(64); GetClassName(h, sb, 64);
      if (sb.ToString() == "Chrome_WidgetWin_1") wins.Add(h);
      return true;
    }, IntPtr.Zero);
    return wins;
  }
  static bool Hidden(IntPtr h) { return GetProp(h, "bm-ex") != IntPtr.Zero; }
  static bool Ours(uint pid, IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return p == pid; }

  static void HideOne(IntPtr h) {
    int ex = GetWindowLong(h, -20);
    bool iconic = IsIconic(h);
    // Hide before changing the style so the taskbar drops the button.
    ShowWindow(h, 0);
    SetProp(h, "bm-ex", (IntPtr)(STORED | (uint)ex));
    SetWindowLong(h, -20, (ex | HIDE_BITS) & ~WS_EX_APPWINDOW);
    SetLayeredWindowAttributes(h, 0, 0, 2);
    // SW_SHOWNOACTIVATE restores a minimized window; SW_SHOWNA keeps a maximized one.
    ShowWindow(h, iconic ? 4 : 8);
    SetWindowPos(h, HWND_BOTTOM, 0, 0, 0, 0, KEEP);
  }
  static void UnhideOne(IntPtr h) {
    long stored = (long)GetProp(h, "bm-ex");
    RemoveProp(h, "bm-ex");
    ShowWindow(h, 0);
    SetLayeredWindowAttributes(h, 0, 255, 2);
    SetWindowLong(h, -20, (int)(stored & 0xFFFFFFFFL));
    ShowWindow(h, 8);
  }
  // SetForegroundWindow alone can be refused (Windows' foreground lock);
  // attaching to the foreground thread's input lifts it.
  static void Focus(IntPtr h) {
    if (!SetForegroundWindow(h) || GetForegroundWindow() != h) {
      uint fgPid; uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out fgPid);
      uint me = GetCurrentThreadId();
      AttachThreadInput(me, fgThread, true);
      BringWindowToTop(h);
      SetForegroundWindow(h);
      AttachThreadInput(me, fgThread, false);
    }
  }
  // The window below the browser in the window stack that the user can see:
  // where focus goes when no window was recorded at "show".
  static IntPtr NextUserWindow(uint pid, IntPtr from) {
    for (var w = GetWindow(from, 2); w != IntPtr.Zero; w = GetWindow(w, 2)) {
      if (Ours(pid, w) || !IsWindowVisible(w) || IsIconic(w)) continue;
      int ex = GetWindowLong(w, -20);
      if ((ex & 0x80) != 0 || (ex & 0x20) != 0) continue; // tool or click-through windows
      int cloaked; DwmGetWindowAttribute(w, 14, out cloaked, 4);
      if (cloaked == 0) return w;
    }
    return IntPtr.Zero;
  }
  static bool WaitFocus(uint pid, bool wantOurs) {
    for (int i = 0; i < 10; i++) {
      if (Ours(pid, GetForegroundWindow()) == wantOurs) return true;
      System.Threading.Thread.Sleep(100);
    }
    return false;
  }

  public static string Run(uint pid, string action) {
    var wins = Wins(pid);
    string focused = "null";
    if (action == "hide" || action == "sweep") {
      bool anyHidden = wins.Exists(Hidden);
      if (action == "hide" || anyHidden) {
        IntPtr prev = IntPtr.Zero;
        IntPtr fg = GetForegroundWindow();
        // Before hiding, which moves the browser to the bottom of the stack.
        IntPtr below = Ours(pid, fg) ? NextUserWindow(pid, fg) : IntPtr.Zero;
        foreach (var h in wins) {
          if (prev == IntPtr.Zero) prev = GetProp(h, "bm-prev-fg");
          RemoveProp(h, "bm-prev-fg");
          if (!Hidden(h)) HideOne(h);
        }
        // A hidden browser with focus would take the user's keystrokes.
        if (Ours(pid, fg)) {
          if (prev == IntPtr.Zero || !IsWindow(prev)) prev = below;
          if (prev != IntPtr.Zero) Focus(prev);
        }
        if (action == "hide") focused = WaitFocus(pid, false) ? "false" : "true";
      }
    } else if (action == "show" || action == "unhide") {
      IntPtr fg = GetForegroundWindow();
      foreach (var h in wins) if (Hidden(h)) UnhideOne(h);
      if (action == "show" && wins.Count > 0) {
        if (!Ours(pid, fg)) foreach (var h in wins) SetProp(h, "bm-prev-fg", fg);
        // The largest window is the browser window, not a popup.
        IntPtr main = wins[0]; long best = -1;
        foreach (var h in wins) {
          RECT r; GetWindowRect(h, out r);
          long area = (long)(r.R - r.L) * (r.B - r.T);
          if (area > best) { best = area; main = h; }
        }
        // SWP_NOSIZE | SWP_NOMOVE
        SetWindowPos(main, HWND_TOP, 0, 0, 0, 0, 0x3);
        Focus(main);
        focused = WaitFocus(pid, true) ? "true" : "false";
      }
    }
    return wins.Count + " " + focused;
  }
}
"@
$r = [BmWin]::Run(${browserPid}, '${action}')
for ($i = 0; ${waitForWindow ? "$true" : "$false"} -and $i -lt 25 -and $r.StartsWith('0 '); $i++) {
  Start-Sleep -Milliseconds 200
  $r = [BmWin]::Run(${browserPid}, '${action}')
}
$r`;
  const [count, focused] = runPS(script, 20000).split(" ");
  return { windows: parseInt(count, 10) || 0, focused: focused === "null" ? null : focused === "true" };
}

/**
 * Sessions in other browser-mcp processes attached to this browser, from the
 * sidecar in its --user-data-dir (Windows: WSL or native). 0 when the browser
 * has no sidecar (browser-mcp didn't launch it), or its sidecar records a
 * different browser.
 */
export function otherProcessSessionCount(browserPid: number): number {
  const commandLine = runPS(
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${Math.trunc(browserPid)}").CommandLine`,
    8000,
  );
  const m = commandLine.match(/--user-data-dir=(?:"([^"]+)"|(\S+))/);
  const dir = m?.[1] ?? m?.[2];
  if (!dir) return 0;
  const sidecar = readSidecar(isWsl() ? winToWslPath(dir) : dir);
  if (!sidecar || sidecar.root_pid !== browserPid) return 0;
  return sidecar.attached_sessions.filter(
    (s) => s.browser_mcp_pid !== process.pid && isLocalPidAlive(s.browser_mcp_pid),
  ).length;
}

function resolveWindowsTemp(): string {
  const t = execFileSync("/mnt/c/Windows/System32/cmd.exe", ["/c", "echo %TEMP%"], {
    encoding: "utf8",
    timeout: 3000,
    // From a WSL folder cmd.exe prints a "UNC paths are not supported" warning to stderr.
    cwd: "/mnt/c",
  }).trim();
  if (!t || t.includes("%TEMP%")) {
    throw new Error("Could not resolve %TEMP% on Windows side");
  }
  return t;
}

function wslToWinPath(wslPath: string): string {
  return execFileSync("/usr/bin/wslpath", ["-w", wslPath], {
    encoding: "utf8",
    timeout: 2000,
  }).trim();
}

async function pickFreePort(low: number, high: number): Promise<number> {
  const span = high - low + 1;
  const randomPick = () => low + Math.floor(Math.random() * span);
  // The CDP port (Chromium) and relay port both bind Windows-side, so on
  // WSL/Windows we can ask the OS which ports in the range are already
  // listening and avoid them. This kills the common collision where a
  // long-lived relay or CDP port sits in the same random range (observed:
  // an orphaned relay on 9455 making a fresh session's random pick fail to
  // bind). It is best-effort, not a guarantee — a TOCTOU race remains and is
  // still caught downstream by the relay bind / e2e probe. On native
  // macOS/Linux (no PowerShell, and no long-lived-relay collision to worry
  // about) we keep a plain random pick.
  if (!isWsl() && process.platform !== "win32") return randomPick();
  let inUse: Set<number>;
  try {
    const out = runPS(
      `Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | ` +
        `Where-Object { $_.LocalPort -ge ${low} -and $_.LocalPort -le ${high} } | ` +
        `Select-Object -ExpandProperty LocalPort`,
      5000,
    );
    inUse = new Set(
      out
        .split(/\r?\n/)
        .map((l) => parseInt(l.trim(), 10))
        .filter((n) => Number.isFinite(n)),
    );
  } catch {
    return randomPick(); // query failed — fall back; downstream bind still guards
  }
  if (inUse.size >= span) return randomPick(); // whole range busy (improbable for 100 ports)
  for (let i = 0; i < 20; i++) {
    const p = randomPick();
    if (!inUse.has(p)) return p;
  }
  for (let p = low; p <= high; p++) if (!inUse.has(p)) return p;
  return randomPick();
}

async function probeCdp(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/json/version`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function probeWindowsLocalhostCdp(port: number): Promise<boolean> {
  // Probe via Windows-side curl.exe (System32). Faster than PowerShell (no .NET runtime startup),
  // and bypasses any IE/system proxy that Invoke-RestMethod inherits.
  try {
    const out = execFileSync(
      "/mnt/c/Windows/System32/curl.exe",
      [
        "--silent",
        "--max-time",
        "2",
        "--noproxy",
        "*",
        "-o",
        "NUL",
        "-w",
        "%{http_code}",
        `http://localhost:${port}/json/version`,
      ],
      { encoding: "utf8", timeout: 3000 },
    ).trim();
    return out === "200";
  } catch {
    return false;
  }
}

function escapePsLikePattern(s: string): string {
  // PS -like wildcards: * ? [ ]. Escape any literal occurrence with [c].
  return s.replace(/[\[\]*?]/g, (c) => `[${c}]`);
}

async function findBrowserRootPid(
  cdpPort: number,
  userDataDirWin: string,
  processName: string,
): Promise<number | null> {
  // Find the root browser process: the one whose CommandLine carries both
  // --remote-debugging-port=<port> (only on the root, not on child renderers)
  // and --user-data-dir=<path>. The path uniquely identifies our spawn
  // regardless of whether it was auto-generated (bm-cdp-<sessionId>) or
  // caller-supplied via userDataDirOverride.
  const safe = sanitizeProcessName(processName);
  const safePath = escapePsLikePattern(userDataDirWin);
  try {
    const cmd = String.raw`Get-CimInstance Win32_Process -Filter "Name='${safe}'" | Where-Object { $_.CommandLine -like '*--remote-debugging-port=${cdpPort}*' -and $_.CommandLine -like '*${safePath}*' } | Select-Object -First 1 -ExpandProperty ProcessId`;
    const out = runPS(cmd, 5000);
    const n = parseInt(out, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function killBrowserTreeByPid(pid: number): Promise<void> {
  // taskkill /F /T kills the target AND its entire descendant tree. Chromium
  // spawns many child processes (renderer / gpu-process / utility / etc.) that
  // get reparented if you only kill the root, leaving zombies. The earlier
  // PS Stop-Process by tag implementation hit this — clone procs survived
  // session close when --user-data-dir was overridden.
  try {
    execFileSync(
      windowsSystemBinary("taskkill.exe"),
      ["/F", "/T", "/PID", String(pid)],
      { encoding: "utf8", timeout: 8000, stdio: "pipe" },
    );
  } catch {
    // best-effort: taskkill exits non-zero if the process already vanished
  }
}

async function killBrowserByUserDataDir(
  userDataDirWin: string,
  processName: string,
): Promise<void> {
  // Fallback when findBrowserRootPid couldn't resolve a PID at spawn time.
  // Children inherit --user-data-dir, so a path-based filter sweeps the tree.
  const safe = sanitizeProcessName(processName);
  const safePath = escapePsLikePattern(userDataDirWin);
  try {
    const cmd = String.raw`Get-CimInstance Win32_Process -Filter "Name='${safe}'" | Where-Object { $_.CommandLine -like '*${safePath}*' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }`;
    runPS(cmd, 8000);
  } catch {
    // best-effort
  }
}

async function killProcessByPid(pid: number): Promise<void> {
  try {
    runPS(`try { Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue } catch {}`, 5000);
  } catch {
    // best-effort
  }
}

/**
 * Poll Windows-side until the given PID is no longer alive, or until
 * timeout. Used by cleanup paths to verify that a taskkill actually took
 * effect before unlinking the sidecar file. Returns true if confirmed
 * dead, false on timeout.
 */
async function waitForWindowsPidDead(pid: number, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!aliveWindowsPids([pid]).has(pid)) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/**
 * Scan Windows for an orphaned Chromium that matches the browser-mcp launch
 * signature on the requested user_data_dir. Returned only when EXACTLY one
 * root process is found; multiple matches surface as `{ ambiguous: N }`.
 *
 * Used by the orphan-adoption path in spawnAttachCdpRelay when the sidecar
 * file is absent or has a stale root_pid but a Chromium is still alive on
 * the profile (typical cause: prior browser-mcp Node process died before
 * running its cleanup — terminal closed, conversation killed, OS reboot).
 *
 * Match criteria (all required):
 *   - process Name == processName (e.g. "msedge.exe")
 *   - CommandLine contains `--user-data-dir=<exact path>` at a word boundary
 *   - CommandLine contains `--remote-debugging-port=<digits>` (only root has this)
 *   - CommandLine contains `--remote-allow-origins=*` (browser-mcp signature)
 *
 * Chromium's OS-level profile file lock guarantees at most one root process
 * per user_data_dir, so multi-match is unexpected in practice — but we
 * still defend against it rather than picking arbitrarily.
 */
async function findOrphanedBrowser(
  userDataDirWin: string,
  processName: string,
): Promise<{ rootPid: number; cdpPort: number } | { ambiguous: number } | null> {
  const safe = sanitizeProcessName(processName);
  // [regex]::Escape on the JS side — PS -match uses .NET regex syntax.
  const escapedPath = userDataDirWin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Word-boundary after the path so `C:\edge-cdp-profile` doesn't match
  // a longer `C:\edge-cdp-profile-other`.
  const pathPattern = `--user-data-dir=${escapedPath}(\\s|"|$)`;
  // \* is a literal asterisk in .NET regex.
  const signaturePattern = "--remote-allow-origins=\\*";
  const portPattern = "--remote-debugging-port=(\\d+)";
  // Emit one PID:PORT line per match, terminated newline. Avoids ConvertTo-Json
  // -AsArray (PS 6+ only) and ConvertTo-Json single-item-collapses on PS 5.1.
  const cmd = String.raw`$ErrorActionPreference='SilentlyContinue';
$found = Get-CimInstance Win32_Process -Filter "Name='${safe}'" | Where-Object {
  $_.CommandLine -match '${pathPattern}' -and
  $_.CommandLine -match '${signaturePattern}' -and
  $_.CommandLine -match '${portPattern}'
};
foreach ($p in $found) {
  $m = [regex]::Match($p.CommandLine, '${portPattern}');
  if ($m.Success) {
    Write-Output ("{0}:{1}" -f $p.ProcessId, $m.Groups[1].Value)
  }
}`;
  let raw: string;
  try {
    raw = runPS(cmd, 8000);
  } catch (e) {
    dbg("findOrphanedBrowser: PS query failed:", (e as Error).message);
    return null;
  }
  const lines = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines.length === 0) {
    dbg("findOrphanedBrowser: no orphan match for", { userDataDirWin, processName });
    return null;
  }
  if (lines.length > 1) {
    dbg("findOrphanedBrowser: ambiguous match", { lines });
    return { ambiguous: lines.length };
  }
  const parts = lines[0].split(":");
  const rootPid = parseInt(parts[0] ?? "", 10);
  const cdpPort = parseInt(parts[1] ?? "", 10);
  if (!Number.isFinite(rootPid) || rootPid <= 0 || !Number.isFinite(cdpPort) || cdpPort <= 0) {
    dbg("findOrphanedBrowser: malformed PS output:", lines[0]);
    return null;
  }
  dbg("findOrphanedBrowser: found", { rootPid, cdpPort });
  return { rootPid, cdpPort };
}

/**
 * Spawn a PS relay process pointing at an existing Chromium CDP port and
 * watching a given root PID. Used by both the spawn path and the orphan-
 * adoption path. Writes/refreshes relay.ps1 in the session dir, kicks off
 * powershell.exe detached, and waits for the .pid file to appear.
 *
 * Throws if the relay fails to bind within 5s. Returns the relay PID + the
 * WSL paths to the pid/log files (for diagnostics + later teardown).
 */
async function spawnRelayProcess(opts: {
  sessionDirWin: string;
  sessionDirWsl: string;
  cdpPort: number;
  relayPort: number;
  watchPid: number;
  idleSeconds: number;
}): Promise<{ relayPid: number; relayPidFileWsl: string; relayLogFileWsl: string }> {
  const psPath = `${opts.sessionDirWin}\\relay.ps1`;
  const pidFile = `${opts.sessionDirWin}\\relay.pid`;
  const logFile = `${opts.sessionDirWin}\\relay.log`;
  const psPathWsl = winToWslPath(psPath);
  const relayPidFileWsl = winToWslPath(pidFile);
  const relayLogFileWsl = winToWslPath(logFile);

  if (!existsSync(psPathWsl)) {
    writeFileSync(psPathWsl, RELAY_PS, "utf8");
  }
  try { if (existsSync(relayPidFileWsl)) rmSync(relayPidFileWsl); } catch {}

  spawnDetachedWindows([
    "/c",
    "start",
    '""',
    "/B",
    "/MIN",
    "powershell.exe",
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    psPath,
    "-ListenPort",
    String(opts.relayPort),
    "-UpstreamPort",
    String(opts.cdpPort),
    "-PidFile",
    pidFile,
    "-LogFile",
    logFile,
    "-WatchPid",
    String(opts.watchPid),
    "-IdleSeconds",
    String(opts.idleSeconds),
  ]);

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (existsSync(relayPidFileWsl)) {
      const raw = readFileSync(relayPidFileWsl, "utf8").trim();
      const n = parseInt(raw, 10);
      if (Number.isFinite(n) && n > 0) {
        return { relayPid: n, relayPidFileWsl, relayLogFileWsl };
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `attach_cdp: relay failed to bind on port ${opts.relayPort} within 5s. See log: ${relayLogFileWsl}`,
  );
}

function spawnDetachedWindows(args: string[]): number {
  // Use cmd.exe /c start /B so the spawned Windows process is fully decoupled from the Node parent.
  // Under WSL, interop quotes each argument for us. On native Windows, Node's
  // quoting (backslash-escaped quotes) is not what cmd.exe parses, so pass the
  // command line verbatim and double-quote any argument with spaces or cmd
  // metacharacters (e.g. a --user-data-dir under "C:\Users\First Last").
  const win32 = process.platform === "win32";
  const cmdQuote = (a: string) => (a === '""' || !/[\s&|<>^()]/.test(a) ? a : `"${a}"`);
  const child = spawn(windowsSystemBinary("cmd.exe"), win32 ? args.map(cmdQuote) : args, {
    detached: true,
    stdio: "ignore",
    windowsVerbatimArguments: win32,
  });
  child.unref();
  return child.pid ?? -1;
}

const DBG = process.env.BROWSER_MCP_CDP_DEBUG === "1";
function dbg(...a: unknown[]) {
  if (DBG) console.error("[cdp-relay]", ...a);
}

function readDevToolsActivePort(userDataDirWin: string): number | null {
  try {
    const wslPath = winToWslPath(userDataDirWin) + "/DevToolsActivePort";
    if (!existsSync(wslPath)) return null;
    const raw = readFileSync(wslPath, "utf8");
    const firstLine = raw.split(/\r?\n/)[0]?.trim();
    const n = parseInt(firstLine ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Comparable form of a profile path: Windows paths case-insensitive, no trailing separator. */
function normalizeProfilePath(p: string): string {
  const trimmed = p.trim().replace(/[\\/]+$/, "");
  return /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")
    ? trimmed.replace(/\//g, "\\").toLowerCase()
    : trimmed;
}

/**
 * True when user_data_dir is listed in BROWSER_MCP_AGENT_PROFILES (paths
 * separated by `;`). Other user-supplied profiles are never edited.
 */
export function isAgentProfile(userDataDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const listed = (env.BROWSER_MCP_AGENT_PROFILES ?? "").split(";").filter((p) => p.trim());
  const target = normalizeProfilePath(userDataDir);
  return listed.some((p) => normalizeProfilePath(p) === target);
}

/**
 * Set translate.enabled=false in <profile>/Default/Preferences, keeping every
 * other pref. --disable-features=Translate alone doesn't stop Edge's
 * "Translate this page?" bar; the per-profile pref does. Leaves an unreadable
 * file alone rather than replacing the profile's prefs.
 */
export function disableTranslatePref(defaultDir: string): void {
  const file = `${defaultDir}/Preferences`;
  let prefs: Record<string, any> = {};
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8");
    try {
      prefs = JSON.parse(raw);
    } catch {
      throw new Error(`${file} is not valid JSON; left unchanged`);
    }
    if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) {
      throw new Error(`${file} is not a JSON object; left unchanged`);
    }
  } else {
    mkdirSync(defaultDir, { recursive: true });
  }
  if (prefs.translate?.enabled === false) return;
  prefs.translate = { ...(typeof prefs.translate === "object" && prefs.translate ? prefs.translate : {}), enabled: false };
  writeFileSync(file, JSON.stringify(prefs), "utf8");
}

export async function spawnAttachCdpRelay(
  opts: SpawnAttachCdpOptions,
): Promise<AttachCdpHandle> {
  const wsl = isWsl();
  // In WSL2 mirrored networking, localhost reaches Windows directly — no
  // PowerShell TCP relay needed. needsRelay is the single flag that gates
  // all relay-specific code (spawn, probe, cleanup, sidecar fields).
  const needsRelay = wsl && !isWslMirrored();
  const sessionTag = `bm-cdp-${opts.sessionId}`;

  // ---- 0. Resolve paths ----
  const winTemp = wsl ? resolveWindowsTemp() : "";
  const sessionDirWin = wsl
    ? `${winTemp}\\browser-mcp\\${opts.sessionId}`
    : "";
  const sessionDirWsl = wsl ? winToWslPath(sessionDirWin) : "";
  if (wsl) {
    mkdirSync(sessionDirWsl, { recursive: true });
  }

  // user-data-dir: caller override, or a session-scoped temp dir tagged with sessionTag in the path
  const userDataDirWin = opts.userDataDirOverride
    ?? (wsl
      ? `${sessionDirWin}\\${sessionTag}`
      : (() => {
        // native: use a local temp dir; tag with sessionTag for the kill filter
        const base = process.platform === "win32" ? (process.env.TEMP ?? "C:\\Windows\\Temp") : "/tmp";
        const sep = process.platform === "win32" ? "\\" : "/";
        const dir = `${base}${sep}browser-mcp${sep}${opts.sessionId}${sep}${sessionTag}`;
        mkdirSync(dir, { recursive: true });
        return dir;
      })());

  const cdpPortReq = opts.cdpPort ?? (await pickFreePort(9300, 9399));
  const relayPortReq = needsRelay ? (opts.relayPort ?? (await pickFreePort(9400, 9499))) : null;
  const startupTimeoutMs = opts.startupTimeoutMs ?? 15_000;
  // Sanitize once up front — any per-spec typo blows up before we spawn.
  const processName = sanitizeProcessName(opts.processName);

  // Ensure user_data_dir exists so the sidecar (.bm-browser.json) can live in it.
  // The sidecar is the cross-process coordination point for "multiple browser-mcp
  // servers sharing one profile" — see browser-sidecar.ts.
  const userDataDirWsl = wsl ? winToWslPath(userDataDirWin) : userDataDirWin;
  if (!existsSync(userDataDirWsl)) {
    mkdirSync(userDataDirWsl, { recursive: true });
  }

  // ---- Sidecar-coordinated spawn-or-attach ----
  // Acquire the sidecar lock and hold it across the entire decide → spawn →
  // record sequence. Other concurrent open_session calls on the same profile
  // wait on the lock; that's the desired serialization (without it, two
  // servers could both decide to spawn and one would crash on Chromium's
  // own profile file-lock).
  return withSidecarLock<AttachCdpHandle>(userDataDirWsl, async (current) => {
    // ---- ATTACH path: existing browser is alive ----
    if (current) {
      const rootAlive = aliveWindowsPids([current.root_pid]).has(current.root_pid);
      if (rootAlive) {
        const gateway = needsRelay ? readWslGatewayIp() : null;
        // root_pid being alive is necessary but NOT sufficient to attach. On
        // WSL NAT the relay is a SEPARATE process with its own PID and can die
        // independently of the browser (host sleep, PowerShell crash, relay
        // idle-timeout) while Chromium keeps running. The old attach path
        // returned the sidecar's relay endpoint without ever probing it, so a
        // dead relay made the caller's connectOverCDP hang the full 30s. Health-
        // check the EXACT endpoint we would hand back, with a short timeout,
        // before committing to attach.
        let endpointLive = false;
        if (needsRelay) {
          endpointLive =
            current.relay_port != null &&
            gateway != null &&
            (await probeCdp(gateway, current.relay_port, 2000));
        } else {
          endpointLive = await probeCdp("localhost", current.cdp_port, 2000);
        }

        // Stale-relay recovery (WSL NAT only): browser alive, relay dead. If
        // the browser is still serving CDP on its Windows-side localhost port,
        // respawn ONLY the relay pointing at the existing cdp_port. Cheapest
        // possible recovery — the live browser and its loaded (often
        // credentialed) session are preserved; nothing is killed.
        // Skipped in mirrored mode: no relay to recover.
        if (!endpointLive && needsRelay && gateway != null) {
          const cdpAlive = await probeWindowsLocalhostCdp(current.cdp_port);
          if (cdpAlive) {
            dbg("sidecar: root + CDP alive but relay dead — respawning relay", {
              root_pid: current.root_pid,
              cdp_port: current.cdp_port,
              dead_relay_pid: current.relay_pid,
              dead_relay_port: current.relay_port,
            });
            // Deliberately do NOT kill the old relay_pid: it's already dead
            // (that's why we're here) or wedged, and a relay that died long ago
            // may have had its PID reused by an unrelated Windows process —
            // killing a reused PID is the worse failure. A wedged old relay on
            // the old port can't conflict with a fresh relay on a new port; it
            // idle-times-out on its own.
            const newRelayPort = relayPortReq!;
            const relayInfo = await spawnRelayProcess({
              sessionDirWin,
              sessionDirWsl,
              cdpPort: current.cdp_port,
              relayPort: newRelayPort,
              watchPid: current.root_pid,
              idleSeconds: opts.relayIdleSeconds ?? 600,
            });
            const e2eDeadline = Date.now() + 5000;
            let e2eUp = false;
            while (Date.now() < e2eDeadline) {
              e2eUp = await probeCdp(gateway, newRelayPort, 1500);
              if (e2eUp) break;
              await new Promise((r) => setTimeout(r, 200));
            }
            if (!e2eUp) {
              await killProcessByPid(relayInfo.relayPid);
              throw new Error(
                `attach_cdp: browser pid ${current.root_pid} is alive and serving CDP on ` +
                  `port ${current.cdp_port}, but its relay had died and a respawned relay on ` +
                  `${newRelayPort} failed its end-to-end probe. Relay log: ${relayInfo.relayLogFileWsl}.`,
              );
            }
            // Point the (mutable) sidecar view at the fresh relay so the attach
            // return + cleanup below use the new port/pid, and the updated
            // sidecar persists them for the next open_session.
            current = { ...current, relay_pid: relayInfo.relayPid, relay_port: newRelayPort };
            endpointLive = true;
          }
        }

        if (!endpointLive) {
          // Browser root is alive but its CDP endpoint is unreachable and not
          // recoverable by a relay respawn (browser wedged, or the CDP port
          // itself is dead). Don't hang, and don't silently fall through to
          // spawn — spawning a competitor would deadlock on Chromium's profile
          // file-lock. Surface an actionable error instead.
          throw new Error(
            `attach_cdp: sidecar at ${userDataDirWin} records a live browser ` +
              `(root_pid ${current.root_pid}) but its CDP endpoint is unreachable` +
              (needsRelay
                ? ` (relay port ${current.relay_port} dead AND Windows-localhost CDP ` +
                  `port ${current.cdp_port} not responding)`
                : ` (localhost:${current.cdp_port} not responding)`) +
              `. The browser appears wedged. Recover with close_session({ kill_browser: true, force: true }) ` +
              `on this profile, or manually: Stop-Process -Id ${current.root_pid} -Force.`,
          );
        }

        dbg("sidecar: attaching to existing browser", {
          root_pid: current.root_pid,
          cdp_port: current.cdp_port,
          relay_port: current.relay_port,
          existing_sessions: current.attached_sessions.length,
        });
        const endpoint = needsRelay
          ? `http://${gateway}:${current.relay_port}`
          : `http://localhost:${current.cdp_port}`;
        const updatedInfo = {
          ...current,
          attached_sessions: [
            ...current.attached_sessions,
            { session_id: opts.sessionId, browser_mcp_pid: process.pid, attached_at: new Date().toISOString() },
          ],
        };
        // Snapshot for the cleanup closure: `current` is a reassignable param,
        // so TS widens it back to `SidecarInfo | null` inside the async closure.
        // A const captures the confirmed-non-null (possibly relay-respawned) view.
        const attached = current;
        let cleaned = false;
        const cleanup = async () => {
          if (cleaned) return;
          cleaned = true;
          const removal = await removeSession({ userDataDirWsl, session_id: opts.sessionId });
          if (removal.was_last) {
            dbg("cleanup (attach-via=existing): was_last → killing browser tree + relay");
            if (attached.relay_pid != null) await killProcessByPid(attached.relay_pid);
            await killBrowserTreeByPid(attached.root_pid);
            const dead = await waitForWindowsPidDead(attached.root_pid);
            if (dead) {
              await finalizeSidecarTeardown({ userDataDirWsl });
              if (wsl) {
                try { rmSync(sessionDirWsl, { recursive: true, force: true }); } catch {}
              } else if (!opts.userDataDirOverride) {
                try { rmSync(userDataDirWin, { recursive: true, force: true }); } catch {}
              }
            } else {
              dbg(
                "cleanup (attach-via=existing): browser failed to die within timeout — " +
                "leaving sidecar in place so the next open_session can re-attach " +
                "instead of falling into the spawn path and lock-conflicting.",
              );
            }
          } else {
            dbg(`cleanup (attach-via=existing): ${removal.remaining} sibling session(s) still attached → leaving browser up`);
          }
        };
        return {
          updated: updatedInfo,
          result: {
            endpoint,
            userDataDir: current.user_data_dir,
            browserPid: current.root_pid,
            relayPid: current.relay_pid,
            relayPort: current.relay_port,
            cdpPort: current.cdp_port,
            gateway,
            attachedVia: "existing",
            cleanup,
          },
        };
      }
      dbg("sidecar present but root_pid is dead; falling through to orphan-scan / spawn", { stale_root_pid: current.root_pid });
    }

    // ---- ORPHAN-ADOPTION path ----
    // No live sidecar, or sidecar's recorded root_pid is dead. But there
    // may still be a browser-mcp-signature Chromium running on this
    // user_data_dir from a prior Node-side crash (terminal closed,
    // conversation killed, OS reboot — anywhere cleanup didn't run).
    // Scan for it; if found, spawn a fresh relay pointing at its CDP port
    // and write a new sidecar instead of falling into spawn (which would
    // hit Chromium's OS-level profile file lock).
    if (wsl) {
      let orphan: Awaited<ReturnType<typeof findOrphanedBrowser>> = null;
      try {
        orphan = await findOrphanedBrowser(userDataDirWin, processName);
      } catch (e) {
        dbg("orphan scan failed (non-fatal, falling through to spawn):", (e as Error).message);
      }
      if (orphan && "ambiguous" in orphan) {
        throw new Error(
          `attach_cdp: found ${orphan.ambiguous} ${processName} processes matching ` +
            `--user-data-dir=${userDataDirWin} + browser-mcp signature. ` +
            `Chromium's profile lock should make this impossible — refusing to adopt. ` +
            `Manually inspect: Get-CimInstance Win32_Process -Filter "Name='${processName}'" | ` +
            `Where-Object { $_.CommandLine -match '--user-data-dir=' } | Select ProcessId,CommandLine`,
        );
      }
      if (orphan && "rootPid" in orphan) {
        dbg("orphan-scan: found browser-mcp-signature Chromium; adopting", {
          root_pid: orphan.rootPid,
          cdp_port: orphan.cdpPort,
        });

        let adoptRelayPort: number | null = null;
        let adoptRelayPid: number | null = null;
        let adoptGateway: string | null = null;
        let adoptEndpoint: string;

        if (needsRelay) {
          // NAT mode: spawn a relay and connect via gateway
          adoptRelayPort = relayPortReq!;
          const relayInfo = await spawnRelayProcess({
            sessionDirWin,
            sessionDirWsl,
            cdpPort: orphan.cdpPort,
            relayPort: adoptRelayPort,
            watchPid: orphan.rootPid,
            idleSeconds: opts.relayIdleSeconds ?? 600,
          });
          adoptRelayPid = relayInfo.relayPid;
          adoptGateway = readWslGatewayIp();
          if (adoptGateway == null) {
            await killProcessByPid(adoptRelayPid);
            throw new Error(
              "attach_cdp: orphan adoption requires WSL gateway IP but readWslGatewayIp() returned null.",
            );
          }
          const e2eDeadline = Date.now() + 5000;
          let e2eUp = false;
          while (Date.now() < e2eDeadline) {
            e2eUp = await probeCdp(adoptGateway, adoptRelayPort, 1500);
            if (e2eUp) break;
            await new Promise((r) => setTimeout(r, 200));
          }
          if (!e2eUp) {
            await killProcessByPid(adoptRelayPid);
            throw new Error(
              `attach_cdp: adopted browser pid ${orphan.rootPid} on port ${orphan.cdpPort} ` +
                `but end-to-end probe via relay ${adoptRelayPort} failed. ` +
                `Relay log: ${relayInfo.relayLogFileWsl}. ` +
                `Browser may be deadlocked; manual recovery: Stop-Process -Id ${orphan.rootPid} -Force.`,
            );
          }
          adoptEndpoint = `http://${adoptGateway}:${adoptRelayPort}`;
        } else {
          // Mirrored / native: connect directly to localhost
          const e2eDeadline = Date.now() + 5000;
          let e2eUp = false;
          while (Date.now() < e2eDeadline) {
            e2eUp = await probeCdp("localhost", orphan.cdpPort, 1500);
            if (e2eUp) break;
            await new Promise((r) => setTimeout(r, 200));
          }
          if (!e2eUp) {
            throw new Error(
              `attach_cdp: adopted browser pid ${orphan.rootPid} on port ${orphan.cdpPort} ` +
                `but end-to-end probe on localhost failed. ` +
                `Browser may be deadlocked; manual recovery: Stop-Process -Id ${orphan.rootPid} -Force.`,
            );
          }
          adoptEndpoint = `http://localhost:${orphan.cdpPort}`;
        }

        const adoptedSidecar = {
          schema_version: 1 as const,
          cdp_port: orphan.cdpPort,
          relay_port: adoptRelayPort,
          relay_pid: adoptRelayPid,
          root_pid: orphan.rootPid,
          process_name: processName,
          user_data_dir: userDataDirWin,
          spawned_at: new Date().toISOString(),
          attached_sessions: [
            { session_id: opts.sessionId, browser_mcp_pid: process.pid, attached_at: new Date().toISOString() },
          ],
        };

        const adoptedRootPid = orphan.rootPid;
        let cleanedAdopted = false;
        const cleanupAdopted = async () => {
          if (cleanedAdopted) return;
          cleanedAdopted = true;
          const removal = await removeSession({ userDataDirWsl, session_id: opts.sessionId });
          if (removal.was_last) {
            dbg("cleanup (attach-via=adopted): was_last → killing browser tree + relay");
            if (adoptRelayPid != null) await killProcessByPid(adoptRelayPid);
            await killBrowserTreeByPid(adoptedRootPid);
            const dead = await waitForWindowsPidDead(adoptedRootPid);
            if (dead) {
              await finalizeSidecarTeardown({ userDataDirWsl });
              try { rmSync(sessionDirWsl, { recursive: true, force: true }); } catch {}
            } else {
              dbg(
                "cleanup (attach-via=adopted): browser failed to die within timeout — " +
                "leaving sidecar in place for re-adoption.",
              );
            }
          } else {
            dbg(`cleanup (attach-via=adopted): ${removal.remaining} sibling session(s) still attached → leaving browser up`);
          }
        };

        return {
          updated: adoptedSidecar,
          result: {
            endpoint: adoptEndpoint,
            userDataDir: userDataDirWin,
            browserPid: orphan.rootPid,
            relayPid: adoptRelayPid,
            relayPort: adoptRelayPort,
            cdpPort: orphan.cdpPort,
            gateway: adoptGateway,
            attachedVia: "adopted",
            cleanup: cleanupAdopted,
          },
        };
      }
      // No orphan found → fall through to spawn.
    }

    // ---- SPAWN path: no live browser, launch fresh ----
    const cdpPort = cdpPortReq;
    const relayPort = relayPortReq;

  // ---- 1. Spawn the relay (WSL only) ----
  let relayPid: number | null = null;
  let relayPidFileWsl: string | null = null;
  let relayLogFileWsl: string | null = null;
  if (wsl && relayPort != null) {
    const psPath = `${sessionDirWin}\\relay.ps1`;
    const pidFile = `${sessionDirWin}\\relay.pid`;
    const logFile = `${sessionDirWin}\\relay.log`;
    const psPathWsl = winToWslPath(psPath);
    relayPidFileWsl = winToWslPath(pidFile);
    relayLogFileWsl = winToWslPath(logFile);

    writeFileSync(psPathWsl, RELAY_PS, "utf8");

    // Note: WatchPid is 0 here because the browser isn't spawned yet. We
    // update it after we have a browser PID by writing a sentinel file, OR —
    // simpler — we just spawn the browser first when we have its PID, then
    // start the relay with that PID. So actually: rearrange order. Spawn the
    // browser first, then relay. Skip this branch; we'll re-enter it below
    // after browser spawn.
  }

  // ---- 2. Spawn the browser ----
  // user-data-dir prefilled (sessionTag is part of the path so we can kill only our procs).
  // Use an isolated tmp profile per session so the user's real browser data is untouched.
  if (!opts.userDataDirOverride) {
    // ensure dir exists
    if (wsl) {
      mkdirSync(winToWslPath(userDataDirWin), { recursive: true });
    } else if (process.platform === "win32") {
      mkdirSync(userDataDirWin, { recursive: true });
    }

    // Pre-seed Default/Preferences with translate disabled. --disable-features=Translate
    // alone is not always enough on Edge — the in-page "Translate this page?" infobar
    // is also gated on the per-profile `translate.enabled` boolean (defaults to true).
    // Writing the pref BEFORE first launch is the only way to suppress it on the very
    // first page visit; Edge picks it up at startup and respects it for the session.
    // Skipped when the caller supplies their own user_data_dir — that's their profile,
    // we don't mutate it.
    try {
      const defaultDirWin = `${userDataDirWin}\\Default`;
      const defaultDirNode = wsl ? winToWslPath(defaultDirWin) : defaultDirWin;
      mkdirSync(defaultDirNode, { recursive: true });
      const stubPrefs = JSON.stringify({
        translate: { enabled: false },
        translate_blocked_languages: ["*"],
        // Suppress the OS-account auto-sign-in modal that Edge surfaces on
        // a fresh isolated profile (it inherits the Windows account identity
        // via SSO and pops a "Use Windows credentials to sign in" prompt
        // that intercepts the agent's first interaction). Mirrors the
        // BrowserSignin=0 group policy at the per-profile level; --disable-
        // sync alone is not enough (it kills sync but the sign-in prompt
        // still appears). Skipped when the caller supplies their own
        // user_data_dir — that's their profile, we don't mutate it.
        signin: { allowed: false },
      });
      writeFileSync(`${defaultDirNode}/Preferences`, stubPrefs, "utf8");
    } catch (e) {
      dbg("pre-seed Preferences failed (non-fatal):", (e as Error).message);
    }
  } else if (isAgentProfile(opts.userDataDirOverride)) {
    // A profile listed in BROWSER_MCP_AGENT_PROFILES belongs to the agents, so
    // it gets the same translate pref as a temp profile. The browser isn't
    // running yet (this is the spawn path), so it reads the pref at startup
    // instead of overwriting it on exit.
    try {
      disableTranslatePref(wsl ? winToWslPath(`${userDataDirWin}\\Default`) : `${userDataDirWin}${process.platform === "win32" ? "\\" : "/"}Default`);
    } catch (e) {
      console.error(`[browser-mcp] attach_cdp: could not turn off translation in ${userDataDirWin} (${(e as Error).message})`);
    }
  }

  const browserArgs = [
    `--remote-debugging-port=${cdpPort}`,
    "--remote-allow-origins=*", // accept WS handshakes from non-localhost origins (the relay)
    `--user-data-dir=${userDataDirWin}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-default-apps",
    // --no-first-run alone does NOT suppress Edge's sync-confirmation-dialog
    // landing page on a fresh isolated profile (and Chrome/Brave/Vivaldi/Opera
    // each have their own equivalent FRE/sync flows). --disable-sync is the
    // standard Chromium switch that turns off the Sync subsystem entirely;
    // it also short-circuits the sync FRE flow, so the requested startup URL
    // ("about:blank") wins across all five products.
    "--disable-sync",
    // Translate suppression: belt-and-suspenders.
    //   --disable-features=Translate kills the Chromium feature.
    //   TranslateUI kills the infobar specifically (separate Edge build flag).
    //   The pre-seeded Default/Preferences above sets translate.enabled=false,
    //   which catches the case where Edge honors the per-profile pref over
    //   the feature flag (observed on current Edge 147+ — flag alone isn't enough).
    "--disable-features=Translate,TranslateUI",
    // Crash-restore-bubble suppression: when Edge closes uncleanly (crash,
    // taskkill, OOM, host reboot), the next launch shows "Restore tabs from
    // your last session?". On a user-supplied user_data_dir (CDP attach to
    // the credentialed profile at C:\edge-cdp-profile), that bubble
    // intercepts the agent's first navigate/click. --hide-crash-restore-bubble
    // is the Chromium switch that suppresses the bubble specifically; flag-only
    // (no Preferences mutation), to keep the
    // user-supplied-profile-immutability rule intact (see memory
    // edge-translate-suppression-needs-both-th). Omitted when the caller
    // explicitly asked to restore the previous session — the flag also
    // disables Edge's silent auto-restore path, so leaving it set would
    // make `restore_previous_tabs: true` a no-op. If the bubble ever
    // resurfaces on a newer Edge version where it can't be suppressed any
    // other way, revisit — the Preferences fix (set profile.exit_type=
    // "Normal" + exited_cleanly=true) is the backup.
    ...(opts.restorePreviousTabs ? [] : ["--hide-crash-restore-bubble"]),
    // The Windows launch (WSL or native) hides the window behind the user's
    // windows (see setBrowserWindows). Chromium throttles or stops rendering
    // covered windows and background renderers, which stalls screenshots, rAF
    // and timers; these switches keep a covered window rendering normally.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    // Startup page. A startup URL on the command line makes Edge open only
    // that URL and skip the session restore (verified live on Edge 154), so
    // restore mode passes none. Edge restores on its own after an unclean exit
    // (cleanup() kills the browser) but not after a clean one (the user closed
    // the window); --restore-last-session covers that case without changing
    // the profile's startup setting.
    ...(opts.restorePreviousTabs ? ["--restore-last-session"] : ["about:blank"]),
  ];

  dbg("spawning browser:", { wsl, exe: opts.executablePath, processName, port: cdpPort, profile: userDataDirWin });
  dbg("browserArgs:", browserArgs);
  if (wsl || process.platform === "win32") {
    // /MIN launches with SW_SHOWMINNOACTIVE: the window opens minimized without
    // taking focus, so it doesn't interrupt the user. Once CDP is up, step 3b
    // hides it and restores it (a minimized window can't be screenshotted).
    // The agent shows it with set_window when the user needs to log in.
    const cmdArgs = [
      "/c",
      "start",
      '""',
      "/B",
      "/MIN",
      opts.executablePath,
      ...browserArgs,
    ];
    dbg("cmd.exe args:", cmdArgs);
    spawnDetachedWindows(cmdArgs);
    // brief tasklist diagnostic so we can tell if the browser process ever starts
    if (DBG) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const cnt = runPS(
          String.raw`(Get-CimInstance Win32_Process -Filter "Name='${processName}'" | Where-Object { $_.CommandLine -like '*${sessionTag}*' } | Measure-Object).Count`,
          5000,
        );
        dbg(`tagged ${processName} procs +1s after spawn: ${cnt}`);
      } catch (e) {
        dbg("tasklist diagnostic failed:", e);
      }
    }
  } else {
    // macOS / Linux native — spawn directly
    const child = spawn(opts.executablePath, browserArgs, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }

  // ---- 3. Wait for the browser CDP endpoint to bind on the Windows side ----
  // Probe the port we asked for. Chromium picks the requested port if free; we
  // generated a random port from a wide range so collisions are unlikely.
  // DevToolsActivePort would tell us the actual bound port if we needed it,
  // but some Chromium builds (notably Edge 147+) do not write the file even
  // when the server is up (verified empirically) — don't gate on it.
  const cdpDeadline = Date.now() + startupTimeoutMs;
  let cdpUp = false;
  let attempts = 0;
  while (Date.now() < cdpDeadline) {
    attempts++;
    if (wsl) {
      cdpUp = await probeWindowsLocalhostCdp(cdpPort);
    } else {
      cdpUp = await probeCdp("localhost", cdpPort);
    }
    if (cdpUp) break;
    await new Promise((r) => setTimeout(r, 400));
  }

  const actualCdpPort = cdpUp ? cdpPort : (readDevToolsActivePort(userDataDirWin) ?? cdpPort);

  if (!cdpUp) {
    dbg(`browser did not come up. attempts=${attempts} requested_port=${cdpPort} dev_tools_active_port=${actualCdpPort !== cdpPort ? actualCdpPort : "n/a"}`);
    await killBrowserByUserDataDir(userDataDirWin, processName);
    throw new Error(
      `attach_cdp: browser spawned but did not open CDP port within ${startupTimeoutMs}ms. ` +
        `attempts=${attempts}, asked_port=${cdpPort}, process=${processName}. ` +
        `Possible causes: profile lock (--user-data-dir already in use by another instance), ` +
        `--remote-debugging-port disabled by group policy, or executable_path is wrong (${opts.executablePath}).`,
    );
  }
  dbg(`browser up on ${actualCdpPort} after ${attempts} attempts`);

  const browserPid = await findBrowserRootPid(actualCdpPort, userDataDirWin, processName);
  dbg(`browser root pid: ${browserPid}`);

  // ---- 3b. Hide the minimized window (WSL / Windows) ----
  // Non-fatal: the browser still works, but a window left minimized can't be
  // screenshotted, so say so on stderr.
  if (wsl || process.platform === "win32") {
    try {
      const found = browserPid ? setBrowserWindows(browserPid, "hide", true).windows : 0;
      dbg(`browser windows hidden: ${found}`);
      if (found === 0) {
        console.error(`[browser-mcp] attach_cdp: no browser window found for pid ${browserPid}; if the window stays minimized, screenshots will time out until it is restored.`);
      }
    } catch (e) {
      console.error(`[browser-mcp] attach_cdp: could not hide the browser window (${(e as Error).message}); screenshots time out while it stays minimized.`);
    }
  }

  // ---- 4. Start the PS relay now that we know the browser PID to watch ----
  if (wsl && relayPort != null) {
    const psPath = `${sessionDirWin}\\relay.ps1`;
    const pidFile = `${sessionDirWin}\\relay.pid`;
    const logFile = `${sessionDirWin}\\relay.log`;
    relayPidFileWsl = winToWslPath(pidFile);
    relayLogFileWsl = winToWslPath(logFile);

    if (!existsSync(winToWslPath(psPath))) {
      writeFileSync(winToWslPath(psPath), RELAY_PS, "utf8");
    }
    // remove stale pid file if any
    try { if (existsSync(relayPidFileWsl)) rmSync(relayPidFileWsl); } catch {}

    spawnDetachedWindows([
      "/c",
      "start",
      '""',
      "/B",
      "/MIN",
      "powershell.exe",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      psPath,
      "-ListenPort",
      String(relayPort),
      "-UpstreamPort",
      String(actualCdpPort),
      "-PidFile",
      pidFile,
      "-LogFile",
      logFile,
      "-WatchPid",
      String(browserPid ?? 0),
      "-IdleSeconds",
      String(opts.relayIdleSeconds ?? 600),
    ]);

    // wait for .pid file to appear
    const relayDeadline = Date.now() + 5000;
    while (Date.now() < relayDeadline) {
      if (existsSync(relayPidFileWsl)) {
        const raw = readFileSync(relayPidFileWsl, "utf8").trim();
        const n = parseInt(raw, 10);
        if (Number.isFinite(n) && n > 0) {
          relayPid = n;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (relayPid == null) {
      // tear down everything
      if (browserPid != null) await killBrowserTreeByPid(browserPid);
      else await killBrowserByUserDataDir(userDataDirWin, processName);
      throw new Error(
        `attach_cdp: relay failed to bind on port ${relayPort} within 5s. ` +
          `See log: ${relayLogFileWsl}`,
      );
    }
  }

  // ---- 5. Probe the relay (or localhost) end-to-end ----
  const gateway = needsRelay ? readWslGatewayIp() : null;
  const endpoint = needsRelay
    ? `http://${gateway}:${relayPort}`
    : `http://localhost:${actualCdpPort}`;

  const e2eDeadline = Date.now() + 5000;
  let e2eUp = false;
  while (Date.now() < e2eDeadline) {
    if (needsRelay) {
      e2eUp = await probeCdp(gateway!, relayPort!, 1500);
    } else {
      e2eUp = await probeCdp("localhost", actualCdpPort, 1500);
    }
    if (e2eUp) break;
    await new Promise((r) => setTimeout(r, 200));
  }

  if (!e2eUp) {
    if (relayPid != null) await killProcessByPid(relayPid);
    if (browserPid != null) await killBrowserTreeByPid(browserPid);
    else await killBrowserByUserDataDir(userDataDirWin, processName);
    throw new Error(
      `attach_cdp: end-to-end probe at ${endpoint} failed. ` +
        (needsRelay
          ? `Relay log: ${relayLogFileWsl}. Possible causes: Windows Firewall blocking 0.0.0.0:${relayPort}, gateway IP ${gateway} unreachable.`
          : "Browser CDP did not respond on localhost."),
    );
  }

    if (browserPid === null) {
      throw new Error(
        `attach_cdp: spawned Chromium but could not resolve root PID via Win32_Process. ` +
          `Sidecar refcount semantics require a stable root PID for cross-server coordination. ` +
          `Aborting spawn.`,
      );
    }

    // Build the sidecar record reflecting our fresh spawn.
    const newSidecar = {
      schema_version: 1 as const,
      cdp_port: actualCdpPort,
      relay_port: relayPort,
      relay_pid: relayPid,
      root_pid: browserPid,
      process_name: processName,
      user_data_dir: userDataDirWin,
      spawned_at: new Date().toISOString(),
      attached_sessions: [
        { session_id: opts.sessionId, browser_mcp_pid: process.pid, attached_at: new Date().toISOString() },
      ],
    };

    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) return;
      cleaned = true;
      const removal = await removeSession({ userDataDirWsl, session_id: opts.sessionId });
      if (removal.was_last) {
        dbg("cleanup (attach-via=spawn): was_last → killing browser tree + relay");
        if (relayPid != null) await killProcessByPid(relayPid);
        // Prefer PID-tree teardown (covers all child procs via taskkill /T).
        // Falls back to user_data_dir path filter only when we never resolved
        // a PID at spawn — that path also catches every child since they
        // inherit --user-data-dir on the CommandLine.
        if (browserPid != null) await killBrowserTreeByPid(browserPid);
        else await killBrowserByUserDataDir(userDataDirWin, processName);
        // Verify the browser actually died before unlinking the sidecar.
        // If kill silently partial-fails (Edge tray respawn, watchdog,
        // swallowed PS error), keep the sidecar so the next open_session
        // attaches instead of falling into spawn + lock conflict.
        const dead = browserPid != null
          ? await waitForWindowsPidDead(browserPid)
          : true;
        if (dead) {
          await finalizeSidecarTeardown({ userDataDirWsl });
          if (wsl) {
            try { rmSync(sessionDirWsl, { recursive: true, force: true }); } catch {}
          } else if (!opts.userDataDirOverride) {
            try { rmSync(userDataDirWin, { recursive: true, force: true }); } catch {}
          }
        } else {
          dbg(
            "cleanup (attach-via=spawn): browser failed to die within timeout — " +
            "leaving sidecar in place so the next open_session can re-attach.",
          );
        }
      } else {
        dbg(`cleanup (attach-via=spawn): ${removal.remaining} other session(s) attached to OUR spawned browser → leaving browser up`);
      }
    };

    return {
      updated: newSidecar,
      result: {
        endpoint,
        userDataDir: userDataDirWin,
        browserPid,
        relayPid,
        relayPort,
        cdpPort: actualCdpPort,
        gateway,
        attachedVia: "spawn",
        cleanup,
      },
    };
  });
}

/**
 * Force-nuke an attach_cdp browser tree by reading the sidecar at the given
 * Windows user_data_dir. Used by close_session({kill_browser:true, force:true}) to kill a
 * shared-profile browser even when other browser-mcp servers are still
 * attached. Those servers' Playwright connections will discover the
 * disconnect on their next CDP call.
 *
 * Removes the sidecar file as well so subsequent open_session calls on the
 * same profile see a clean slate.
 *
 * No-op if the sidecar is absent or the recorded root_pid is already dead.
 */
export async function forceKillProfile(userDataDirWin: string): Promise<{
  killed_root_pid: number | null;
  killed_relay_pid: number | null;
  abandoned_sessions: number;
}> {
  const wsl = isWsl();
  const wslPath = wsl ? winToWslPath(userDataDirWin) : userDataDirWin;
  const { readSidecar } = await import("./browser-sidecar.js");
  const sidecar = readSidecar(wslPath);
  if (!sidecar) return { killed_root_pid: null, killed_relay_pid: null, abandoned_sessions: 0 };

  if (sidecar.relay_pid != null) await killProcessByPid(sidecar.relay_pid);
  await killBrowserTreeByPid(sidecar.root_pid);

  // Best-effort sidecar removal — withSidecarLock would block other
  // operations; force mode is meant to be aggressive, not polite.
  try {
    const { unlinkSync, existsSync } = await import("node:fs");
    const sidecarFile = `${wslPath}/.bm-browser.json`;
    if (existsSync(sidecarFile)) unlinkSync(sidecarFile);
  } catch { /* ignore */ }

  return {
    killed_root_pid: sidecar.root_pid,
    killed_relay_pid: sidecar.relay_pid,
    abandoned_sessions: sidecar.attached_sessions.length,
  };
}

export const _internals = {
  RELAY_PS,
  resolveWindowsTemp,
  winToWslPath,
  wslToWinPath,
};
