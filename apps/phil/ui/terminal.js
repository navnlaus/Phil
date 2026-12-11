import { copyText, pasteText } from "/engine/ui/kit.js";
import { Blocks } from "./blocks.js";

export const shellQuote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * One bash in the terminal panel (TerminalPanel, below, has two: its own, and
 * one in the background shown). The shell reports its directory after every
 * command (OSC 7, see src/shell-init.bash):
 *  - when the shell's directory changes, the file view follows (onCwd)
 *  - when the file view changes folder and the shell sits at an empty prompt,
 *    the shell changes directory too, without a command being typed: the
 *    server leaves the target for the prompt hook (__phil_follow) and sends an
 *    empty Enter, and the old prompt is erased so the new one replaces it.
 *    The prompt counts as empty again when what was typed is erased.
 */
class Shell {
  constructor({ panel, container, onCwd, onBack, onOpen, onKey, isLocal, toLocal, toRemote, viewer = false, onExit }) {
    this.panel = panel;
    this.container = container; // (its own box, in the panel)
    this.viewer = viewer; // it shows those in the background (not the panel's own)
    this.onExit = onExit; // (viewer) its shell's gone, or shown in another window now
    this.onCwd = onCwd;
    this.onBack = onBack; // the shell is back on this machine after ssh
    this.onOpen = onOpen; // phil-editor in the shell asks for an app in this window
    this.onKey = onKey; // (keydown) => true when the app took it (Esc, Ctrl+F: see app.js)
    // ssh'd into another machine (phil's ssh, shell-init.bash): its folders
    // map to and from local ones on a network mount of it.
    this.isLocal = isLocal; // (host) => is this machine
    this.toLocal = toLocal; // (host, dir) => local path, or null
    this.toRemote = toRemote; // (path) => { host, dir }, or null
    this.remote = null; // the host the shell is on, when not this machine
    this.term = null;
    this.ws = null;
    this.cwd = null; // last directory the shell reported
    this.idle = false; // at a prompt with nothing typed since
    this.typedAt = null; // where the cursor was, and what followed it, at the first key typed at this prompt
    this.running = false; // a command was entered and its prompt hasn't come back
    this.promptMark = null; // the buffer line where the current prompt began, if at column 0 (a marker: it follows the lines' rewrapping)
    this.following = null; // the folder a follow() asked the shell to go to, till its prompt's back
    this.wanted = null; // where the view last was (follow)
    this.dropEcho = false; // swallow the newline bash echoes for a silent cd's Enter
    this.hideLine = false; // swallow what the shell echoes up to the end of the line (a command run quietly)
    this.exited = false;
    this.replaying = false; // an earlier shell's screen being given again (restore)
    this.needsShell = false; // the last one went to the background: a new one when shown
    this.backgrounded = null; // (answer) => …: waiting for the server's word on {background}
    this.session = null; // the shell shown (its host's id: the sidebar's Processes')
    this.kept = false; // it's one of those in the background (shown here now)
    this.onSession = null; // () => …: which it is changed
  }

  /** A command is running (entered, and its prompt hasn't come back). */
  get busy() {
    return this.running;
  }

  get isRunning() {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  // On screen (the panel open, its box the one shown).
  get visible() {
    return !this.panel.hidden && !this.container.hidden;
  }

  /** Its shell, started (in `cwd`) if it has none. */
  async ensure(cwd) {
    // (Not started, xterm.js not loaded, say: tried again the next time, not failed for good.)
    await (this.starting ??= this.start(cwd).catch((err) => ((this.starting = null), Promise.reject(err))));
    if (this.needsShell) {
      this.needsShell = false;
      this.term.reset();
      this.connect(cwd);
    }
  }

  /** Shell `session` (one in the background) shown in it (the one it showed let go). */
  async attach(session, cwd) {
    if (!this.starting) return void await (this.starting = this.start(cwd, session).catch((err) => ((this.starting = null), Promise.reject(err))));
    await this.starting;
    if (this.session === session && this.isRunning) return;
    this.letGo();
    this.needsShell = false;
    this.term.reset();
    this.connect(cwd, session);
  }

  /** Its font's size (px), the terminal fitted to it again. */
  setFontSize(px) {
    if (!this.term || this.term.options.fontSize === px) return;
    this.term.options.fontSize = px;
    this.fitNow();
  }

  /** Fits the terminal to its panel now (after the panel changed size), not on the next frame. */
  fitNow() {
    if (this.fit && this.visible) this.fit.fit();
  }

  async start(cwd, session = null) {
    // xterm.js is big; it's only loaded once the panel is first opened.
    const [{ Terminal }, { FitAddon }, { ImageAddon }] = await Promise.all([
      import("/ui/vendor/xterm.mjs"),
      import("/ui/vendor/addon-fit.mjs"),
      import("/ui/vendor/addon-image.mjs"),
    ]);
    // The theme's colors: now, and again when its stylesheets change (kit.js: once they've loaded).
    const colors = () => {
      const css = getComputedStyle(document.documentElement);
      const color = (name) => css.getPropertyValue(name).trim();
      return { background: color("--bg"), foreground: color("--text"), cursor: color("--accent"), selectionBackground: color("--accent-bg") };
    };
    this.term = new Terminal({
      fontFamily: "monospace",
      fontSize: this.panel.fontSize,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      theme: colors(),
    });
    document.addEventListener("themes-changed", () => setTimeout(() => ((this.term.options.theme = colors()), this.blocks?.retheme()), 1000));
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    // Pictures drawn in it (iTerm's inline images, sixel): vu's (engine/vu.js), fitted to it.
    this.term.loadAddon(new ImageAddon({ storageLimit: 256 }));
    this.term.open(this.container);
    this.fit.fit();
    // Pages in it: vu's Markdown as textedit shows it (blocks.js).
    this.blocks = new Blocks(this.term, {
      answer: (text) => this.send(text),
      replaying: () => this.replaying,
      openLink: (what) => fetch("/api/open", { method: "POST", body: JSON.stringify(what) }),
      copy: copyText,
    });

    this.term.parser.registerOscHandler(7, (data) => {
      // An earlier shell's screen given again: where it was is all that counts (applied once given).
      if (this.replaying) return (this.cwd = data), true;
      let path, host;
      try {
        const url = new URL(data);
        path = decodeURIComponent(url.pathname);
        host = url.hostname;
      } catch {
        return true;
      }
      // On another machine: the view follows if it's a folder on a mount of it.
      const wasRemote = !!this.remote;
      this.remote = host && !this.isLocal(host) ? host : null;
      if (this.remote) path = this.toLocal(host, path) ?? `ssh://${host}${path}`;
      const changed = path !== this.cwd;
      const buf = this.term.buffer.active;
      this.promptMark?.dispose();
      this.promptMark = (buf.cursorX === 0 && this.term.registerMarker(0)) || null;
      this.cwd = path;
      this.idle = true;
      this.typedAt = null;
      this.running = false;
      const followed = this.following;
      this.following = null;
      // Back from ssh: the view stays where the remote shell left it, and this
      // shell follows it there instead.
      if (wasRemote && !this.remote) setTimeout(() => this.onBack?.(), 200); // once the prompt is drawn, so it's replaced
      // The prompt after a cd the view asked for (follow): not the shell's own move, the view's
      // not taken there (it had gone on to another folder meanwhile, and was pulled back to this
      // one); the shell follows it to where it is now instead.
      else if (followed !== null) this.wanted !== followed && setTimeout(() => this.wanted && this.follow(this.wanted), 200);
      else if (changed && path.startsWith("/")) this.onCwd(path);
      return true;
    });
    // A program's copy (OSC 52: "c;<base64>"), what one over ssh has (Claude Code's, Neovim's,
    // tmux's): to the desktop's clipboard. Never read back ("?": not answered), nor copied
    // again from an earlier shell's screen given again.
    this.term.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(";") + 1);
      if (this.replaying || !b64 || b64 === "?") return true;
      try {
        copyText(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
      } catch { /* not base64 */ }
      return true;
    });
    // Questions to the terminal in an earlier shell's screen given again (vu's for its cell
    // size, a program's for what terminal this is): long answered, not answered again into
    // what runs there now.
    for (const id of [{ final: "t" }, { final: "c" }, { prefix: ">", final: "c" }, { final: "n" }, { prefix: "?", final: "n" }]) {
      this.term.parser.registerCsiHandler(id, () => this.replaying);
    }
    this.term.onData((data) => {
      if (this.exited) {
        if (data === "\r") (this.needsShell = false), this.connect(this.restartCwd ?? cwd);
        return;
      }
      this.noteLine(data);
      this.typed(data);
      this.send(data);
    });
    this.term.onResize(({ cols, rows }) => {
      if (this.isRunning) this.ws.send(JSON.stringify({ resize: [cols, rows] }));
    });
    // Let the panel and focus shortcuts reach the app instead of the shell.
    // Copying and pasting (Ctrl+Insert / Shift+Insert) go through the desktop's
    // clipboard (kit.js); xterm.js pastes into the shell as a paste.
    this.term.attachCustomKeyEventHandler((e) => {
      if (isToggleKey(e) || isFocusKey(e) || isBackgroundKey(e) || switchKey(e) !== null) return false;
      if (e.type === "keydown" && this.onKey?.(e)) {
        e.preventDefault();
        return false;
      }
      const action = clipboardAction(e);
      if (action && e.type === "keydown") {
        e.preventDefault();
        // (Without its control characters: an Esc[201~ in what's pasted ended the bracketed paste, and the rest was typed, Enter and all.)
        // deno-lint-ignore no-control-regex
        if (action === "paste") pasteText().then((text) => (text = text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")) && this.term.paste(text));
        else if (this.term.hasSelection()) copyText(this.term.getSelection());
      }
      return !action;
    });
    // (Once its size has settled: fitted at every step of a window being resized, its lines were
    // wrapped again and what runs there told, each time.)
    let fitting = 0;
    new ResizeObserver(() => (clearTimeout(fitting), (fitting = setTimeout(() => this.visible && this.fit.fit(), 60)))).observe(this.container);

    this.connect(cwd, session);
  }

  // A new shell in `cwd`, or (`session`) an earlier one, in the background, shown here again.
  connect(cwd, session = null) {
    this.exited = false;
    this.idle = false;
    this.running = false;
    this.typedAt = null;
    this.cwd = null;
    this.following = null;
    this.hideLine = this.dropEcho = false; // (an earlier shell's)
    this.replaying = !!session;
    const params = new URLSearchParams({ ...(session ? { session } : { cwd }), cols: this.term.cols, rows: this.term.rows });
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/term?${params}`);
    ws.binaryType = "arraybuffer";
    // What's been gone through of its output, told its host every so often ({ack: bytes so far}):
    // it holds the shell's output back while much is waiting here (a flood, `yes`: xterm.js
    // throws what it's given away past 50 MB waiting, and the page stood still).
    let got = 0, told = 0;
    const parsed = (bytes) => {
      got += bytes;
      if (got - told < 65536 || ws.readyState !== WebSocket.OPEN) return;
      told = got;
      ws.send(JSON.stringify({ ack: got }));
    };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") { // not terminal output: {open: {app, params}}, {replayed}, {background}
        const { session: id, open, replayed, atPrompt, keep, background, taken } = JSON.parse(e.data);
        if (id) (this.session = id), this.onSession?.();
        if (open) this.onOpen?.(open);
        if (replayed) this.term.write("", () => this.replayed(atPrompt, keep)); // (once xterm.js has gone through it)
        if (background !== undefined) this.backgrounded?.(background);
        if (taken) {
          // Shown in another panel now (another window's): not here.
          this.letGo();
          if (this.viewer) return void this.onExit?.();
          this.term.write("\r\n\x1b[2m[shown in another window now: Enter or Alt+1 for a new shell here]\x1b[0m\r\n");
          this.exited = true;
          this.restartCwd ??= cwd;
        }
        return;
      }
      let data = new Uint8Array(e.data);
      const bytes = data.length;
      if (this.hideLine) {
        const nl = data.indexOf(10);
        if (nl === -1) return parsed(bytes);
        this.hideLine = false;
        data = data.subarray(nl + 1);
      }
      if (this.dropEcho) {
        this.dropEcho = false;
        if (data[0] === 13 && data[1] === 10) data = data.subarray(2);
      }
      this.term.write(data, () => parsed(bytes));
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // (one that went to the background: closed on purpose)
      if (this.viewer) return void (this.letGo(), (this.needsShell = false), this.onExit?.()); // (the panel's own shown again)
      this.exited = true;
      this.term.write("\r\n\x1b[2m[shell exited, press Enter to start a new one]\x1b[0m\r\n");
    };
    this.ws = ws;
  }

  send(data) {
    if (this.isRunning) this.ws.send(new TextEncoder().encode(data));
  }

  // An earlier shell's screen is all there: where it is (the last OSC 7) followed by the view.
  // What's on its command line isn't known, so nothing's typed there for it (follow, run)
  // till its next prompt; a program running there (not at its prompt): busy.
  replayed(atPrompt, keep) {
    const was = this.replaying;
    this.replaying = false;
    this.kept = !!keep;
    this.onSession?.();
    if (!was) return; // (a new shell: nothing given)
    this.running = !atPrompt;
    const at = this.cwd;
    this.cwd = null;
    if (at) {
      // (as its OSC 7 would have done; this.cwd as it said, then)
      try {
        const url = new URL(at);
        const host = url.hostname, path = decodeURIComponent(url.pathname);
        this.remote = host && !this.isLocal(host) ? host : null;
        this.cwd = this.remote ? this.toLocal(host, path) ?? `ssh://${host}${path}` : path;
        if (this.cwd.startsWith("/")) this.onCwd(this.cwd);
      } catch { /* not a URL */ }
    }
  }

  /**
   * Puts this shell in the background (Super+<): it goes on without the panel, the window and
   * the engine (the sidebar's Processes show it); the panel's next shell is a new one. Resolves
   * to whether it went (not in incognito).
   */
  background() {
    if (!this.isRunning || this.backgrounded) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.backgrounded?.(false), 3000);
      this.backgrounded = (ok) => {
        clearTimeout(timer);
        this.backgrounded = null;
        if (ok) this.letGo();
        resolve(ok);
      };
      this.ws.send(JSON.stringify({ background: true }));
    });
  }

  // This shell no longer shown here (in the background, or ended at an empty prompt).
  letGo() {
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.session = null;
    this.kept = false;
    this.onSession?.();
    this.needsShell = true;
    this.cwd = null;
    this.idle = false;
    this.running = false;
    this.following = null;
  }

  focusSoon(focus = true) {
    requestAnimationFrame(() => {
      if (!this.term) return;
      this.fit.fit();
      if (focus) this.term.focus();
    });
  }

  // Enter: the line it's pressed on, to the host (what's run, over ssh too: the sidebar's
  // Processes); Ctrl+C: nothing (whatever ran is stopped).
  noteLine(data) {
    if (!this.isRunning || data.startsWith("\x1b[200~") || (data !== "\x03" && !/\r/.test(data))) return; // (a paste's lines aren't Enter)
    const buf = this.term.buffer.active;
    const line = data === "\x03" ? "" : buf.getLine(buf.baseY + buf.cursorY)?.translateToString(true).trim() ?? "";
    this.ws.send(JSON.stringify({ line }));
  }

  // Keys (or text) about to go to the shell. The first ones at a prompt note
  // where the line began; Enter means a command runs.
  typed(data) {
    if (this.idle) {
      const buf = this.term.buffer.active;
      const row = buf.baseY + buf.cursorY;
      this.typedAt = { x: buf.cursorX, row, rest: this.textFrom(row, buf.cursorX) };
    }
    this.idle = false;
    this.following = null; // (typed since: the next prompt is its own)
    if (/[\r\n]/.test(data) && !data.startsWith("\x1b[200~")) this.running = true; // (not a paste's lines, bracketed: the shell only puts them in)
  }

  // The screen's text from (row, x) to the end of the buffer.
  textFrom(row, x) {
    const buf = this.term.buffer.active;
    const lines = [];
    for (let y = row; y < buf.length; y++) lines.push(buf.getLine(y)?.translateToString(true, y === row ? x : 0) ?? "");
    return lines.join("\n").trimEnd();
  }

  /**
   * At a prompt with an empty command line: nothing typed since the prompt, or
   * everything typed erased again (the cursor is back where typing began, and
   * the screen after it reads as it did then).
   */
  get atEmptyPrompt() {
    if (this.idle) return true;
    const at = this.typedAt;
    if (!at || this.running) return false;
    const buf = this.term.buffer.active;
    return buf.baseY + buf.cursorY === at.row && buf.cursorX === at.x && this.textFrom(at.row, at.x) === at.rest;
  }

  /**
   * The file view moved to `path`: follow it if the shell is at an empty
   * prompt. ssh'd in, if the folder is on the same machine (a mount of it).
   */
  follow(path) {
    if (!this.remote) this.restartCwd = path;
    this.wanted = path;
    if (!this.isRunning || !this.atEmptyPrompt || path === this.cwd) return;
    let message = { cd: path };
    if (this.remote) {
      const there = this.toRemote(path);
      if (!there || !this.isSameHost(there.host, this.remote)) return;
      message = { cd: there.dir || ".", host: this.remote };
    }
    this.idle = false;
    this.running = true;
    this.following = path;
    this.erasePrompt();
    this.ws.send(JSON.stringify(message));
  }

  isSameHost(a, b) {
    const name = (h) => h.replace(/^.*@/, "").split(".")[0].toLowerCase();
    return name(a) === name(b);
  }

  /**
   * Runs a command at the prompt (typed, as if by hand); false if the shell is
   * busy running something. Anything typed at the prompt is cleared first.
   * `clear`: on an empty screen (what was on it scrolls up into the
   * scrollback), without the prompt and the command line, so its output
   * starts at the top.
   */
  run(command, { clear = false } = {}) {
    if (!this.isRunning || this.running) return false;
    if (!this.atEmptyPrompt) this.send("\x05\x15"); // something typed: Ctrl+E, Ctrl+U
    if (clear) {
      const buf = this.term.buffer.active;
      // The prompt's line goes; the lines above it scroll off the top (into the scrollback).
      this.term.write(`\x1b[2K\x1b[${this.term.rows};1H${"\n".repeat(buf.cursorY)}\x1b[H`);
      this.hideLine = true;
    }
    this.typed(command + "\r");
    this.send(command + "\r");
    this.term.focus();
    return true;
  }

  // Clears the idle prompt and leaves the cursor where it began; the newline
  // bash echoes for the empty Enter is dropped, so the redrawn prompt takes
  // its exact place (even on the top row). Display-only: nothing is sent to
  // the shell. Skipped when the prompt's start isn't on screen.
  erasePrompt() {
    const buf = this.term.buffer.active;
    const promptRow = this.promptMark && !this.promptMark.isDisposed ? this.promptMark.line : -1;
    const promptLine = promptRow - buf.baseY; // viewport row
    if (promptRow < 0 || promptLine < 0) return;
    const up = buf.cursorY - promptLine;
    this.term.write(`${up > 0 ? `\x1b[${up}A` : ""}\r\x1b[J`);
    this.dropEcho = true;
  }

  /** Types text at the prompt (e.g. a quoted file path) and focuses the terminal. */
  insert(text) {
    if (!this.isRunning) return;
    this.typed(text);
    this.send(text);
    this.term.focus();
  }
}

/**
 * Bash in a panel under the grid: its own shell (the main one: scripts run in
 * it; it ends with the window), and, in its place for a while, one of those in
 * the background (Super+<, Alt+2…), which goes back there when another's shown,
 * the panel's own again (Alt+1), or when it ends. The panel's own stays as it
 * was meanwhile, its place 1. The file view and the one shown follow each
 * other (one shown: the view goes where it is).
 */
export class TerminalPanel {
  constructor(options) {
    const { panel, container, onCwd, onBack } = options;
    this.panel = panel;
    panel.fontSize ??= 13; // (its shells' font, px: setFontSize)
    this.onCwd = onCwd;
    const box = () => container.appendChild(Object.assign(document.createElement("div"), { className: "term-box" }));
    // (Each followed by the view while it's the one shown.)
    const whenShown = (viewer, fn) => (...args) => this.viewing === viewer && fn?.(...args);
    this.main = new Shell({ ...options, container: box(), onCwd: whenShown(false, onCwd), onBack: whenShown(false, onBack) });
    this.view = new Shell({ ...options, container: box(), viewer: true, onCwd: whenShown(true, onCwd), onBack: whenShown(true, onBack), onExit: () => this.showMain({ focus: true }) });
    this.view.container.hidden = true;
    this.viewing = false; // the box shown: the view's (one from the background), not the main one
    this.lastCwd = null; // where the panel was last asked to be (a main shell started again: there)
    this.wasOpen = false; // the panel was open when one from the background was first shown (Esc: as it was)
    this.onSession = null; // () => …: which one's shown changed
    this.view.onSession = () => this.onSession?.();
  }

  get current() {
    return this.viewing ? this.view : this.main;
  }

  /** Its shells' font size (px). */
  setFontSize(px) {
    this.panel.fontSize = px;
    this.main.setFontSize(px);
    this.view.setFontSize(px);
  }

  get isOpen() {
    return !this.panel.hidden;
  }

  /** What's shown runs a command (its prompt hasn't come back). */
  get busy() {
    return this.current.busy;
  }

  get isRunning() {
    return this.current.isRunning;
  }

  // The shown one's: where it is, its prompt (the file view and it follow each other).
  get cwd() {
    return this.current.cwd;
  }
  get remote() {
    return this.current.remote;
  }
  get atEmptyPrompt() {
    return this.current.atEmptyPrompt;
  }
  follow(path) {
    this.current.follow(path);
  }

  /** Runs a command in the one shown (runInTerminal's scripts: showMain() first). */
  run(command, options) {
    return this.current.run(command, options);
  }

  send(data) {
    this.current.send(data);
  }

  insert(text) {
    this.current.insert(text);
  }

  /** The one from the background shown (its host's id), if one is. */
  get session() {
    return this.viewing ? this.view.session : null;
  }

  get kept() {
    return this.viewing;
  }

  async show(cwd, { focus = true } = {}) {
    this.lastCwd = cwd;
    this.panel.hidden = false;
    if (this.viewing && this.view.isRunning) return this.view.focusSoon(focus);
    this.showMain();
    await this.main.ensure(cwd);
    this.main.focusSoon(focus);
  }

  hide() {
    this.panel.hidden = true;
  }

  fitNow() {
    this.current.fitNow();
  }

  /**
   * The panel's own shell in it again (the one from the background let go: back there); it
   * has none (it went to the background, or ended): a new one, where the one shown was.
   */
  showMain({ focus = false } = {}) {
    if (!this.viewing) return;
    this.viewing = false;
    const at = this.view.cwd?.startsWith("/") ? this.view.cwd : this.lastCwd;
    this.view.letGo();
    this.view.needsShell = false;
    this.view.container.hidden = true;
    this.main.container.hidden = false;
    this.onSession?.();
    if (!this.main.isRunning) {
      if (this.main.exited) this.main.needsShell = true;
      return void this.main.ensure(at).then(() => this.main.focusSoon(focus));
    }
    if (this.main.cwd?.startsWith("/")) this.onCwd?.(this.main.cwd); // (the view where it is)
    this.main.focusSoon(focus);
  }

  /**
   * Shows `session` (one in the background) in the panel, opening it, the panel's own shell
   * kept as it is meanwhile; null: the panel's own (a new one, in `cwd`, if it has none).
   */
  async restore(session, cwd) {
    this.lastCwd = cwd;
    if (session && !this.viewing) this.wasOpen = !this.panel.hidden; // (from the main one: as it was, for Esc)
    this.panel.hidden = false;
    if (!session) {
      this.showMain();
      await this.main.ensure(cwd);
      return this.main.focusSoon();
    }
    this.viewing = true;
    this.main.container.hidden = true;
    this.view.container.hidden = false;
    await this.view.attach(session, cwd);
    this.view.focusSoon();
  }

  /**
   * Super+<: the panel's own shell into the background (its next one a new one); one from
   * the background shown: back there. Resolves to whether it went (not in incognito).
   */
  background() {
    if (this.viewing) return this.showMain(), Promise.resolve(true);
    return this.main.background();
  }
}

// Ctrl+Shift+C copies the selection, Ctrl+Shift+V pastes (a terminal's keys: what Omarchy's
// universal Super+C / Super+V send a window tagged "terminal", as phil is, see README; Super
// still held as they come, so with it or without); Ctrl+Insert, Shift+Insert too (what Omarchy
// sent before). Plain Ctrl+C / Ctrl+V stay the shell's.
function clipboardAction(e) {
  if (e.altKey) return null;
  if (e.ctrlKey && e.shiftKey && (e.code === "KeyC" || e.key.toLowerCase() === "c")) return "copy";
  if (e.ctrlKey && e.shiftKey && (e.code === "KeyV" || e.key.toLowerCase() === "v")) return "paste";
  if (e.key !== "Insert" || e.ctrlKey === e.shiftKey) return null;
  return e.ctrlKey ? "copy" : "paste";
}

// Ctrl+` is the key left of 1, wherever a layout has it (Ctrl+° on an Icelandic one).
export function isToggleKey(e) {
  return e.type === "keydown" && (e.key === "F4" || (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "`" || e.code === "Backquote")));
}

/**
 * Ctrl+Tab / Ctrl+Shift+Tab, Alt+1…9: the terminal shown, among the panel's own shell (1) and
 * those in the background (2 on). "next", "previous", or the number; null: not one of those.
 */
export function switchKey(e) {
  if (e.type !== "keydown" || e.metaKey) return null;
  if (e.ctrlKey && !e.altKey && e.key === "Tab") return e.shiftKey ? "previous" : "next";
  const digit = /^Digit([1-9])$/.exec(e.code)?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : null);
  return e.altKey && !e.ctrlKey && !e.shiftKey && digit ? Number(digit) : null;
}

/** Super+< (the key left of Z): the terminal's shell, and what runs there, into the background. */
export function isBackgroundKey(e) {
  return e.type === "keydown" && e.metaKey && !e.ctrlKey && !e.altKey && (e.code === "IntlBackslash" || e.key === "<");
}

/** Alt+↑ / Alt+↓: focus the folder view / the terminal (Tab belongs to the shell). */
export function isFocusKey(e) {
  return e.type === "keydown" && e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey &&
    (e.key === "ArrowUp" || e.key === "ArrowDown");
}
