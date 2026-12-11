// The menu-bar item and the floating status pill: overcli's state on every
// screen, without the window.
//
// The main window's renderer publishes a `StatusSummary` (renderer/
// statusFeed.ts); this draws it. Nothing here decides anything about a
// conversation: a click or a key becomes a `StatusAction` handed back to the
// main window, which carries it out with the chat's own code.
//
// The pill is a non-activating panel on macOS, so clicking it never pulls
// focus from whatever you are typing in, and it stays up over full-screen
// apps and across Spaces. Dragged from anywhere on it and dropped anywhere, it snaps to the nearest corner
// or edge middle; its place is remembered per set of attached screens.
//
// While the pill is up and a request it can answer is on show, ⌥⌘A allows
// and ⌥⌘D denies it from any app. The keys are only held while there is
// something to answer, so they don't take those keys from other apps the
// rest of the time.

import fs from 'node:fs';
import {
  BrowserWindow,
  Menu,
  Tray,
  globalShortcut,
  nativeImage,
  screen,
  type MenuItemConstructorOptions,
  type NativeImage,
  type WebContents,
} from 'electron';
import {
  MUTE_MS,
  PILL_MAX_HEIGHT,
  PILL_OPEN_WIDTH,
  PILL_STRIP,
  answerFor,
  defaultPillOn,
  displaySetKey,
  isMuted,
  menuBarTitle,
  openAction,
  orgDecision,
  pillAnchors,
  pillHomeFromRect,
  pillHomeRect,
  pillSizedRect,
  sanitizeStatusPrefs,
  savedPillHome,
  snapHome,
  statusHeadline,
  topApproval,
  topState,
  type DisplayArea,
  type Rect,
  type StatusAction,
  type StatusPrefsPatch,
  type StatusSession,
  type StatusSummary,
  type StatusSurfacePrefs,
} from '../shared/statusSurface';

export interface StatusSurfaceDeps {
  prefsPath: string;
  preloadPath: string;
  /// Load the renderer bundle with this query (dev server or packaged file).
  loadRenderer(win: BrowserWindow, query: Record<string, string>): void;
  onAction(action: StatusAction): void;
  /// Where the main window is, so a pill with no place of its own yet starts
  /// on another screen.
  mainWindowBounds(): Rect | null;
  /// The rolling usage window, if the CLI reported one recently.
  readLimit(): StatusSummary['limit'] | null;
  log(level: 'info' | 'warn' | 'error', where: string, message: string, err?: unknown): void;
}

/// Where a window can ignore the mouse yet still hear it move.
const PASS_THROUGH = process.platform === 'darwin' || process.platform === 'win32';

export const ALLOW_ACCELERATOR = 'Alt+CommandOrControl+A';
export const DENY_ACCELERATOR = 'Alt+CommandOrControl+D';

const STATE_MARK: Record<StatusSession['state'], string> = {
  needsYou: '●',
  working: '◐',
  failed: '✕',
  done: '✓',
};

type IconKind = 'idle' | 'working' | 'needsYou';

/// The overcli mark — an overline above a chevron, as in build/icon-small.svg
/// — in that file's 1024-unit space, with its stroke's half-width.
const MARK_SEGMENTS: [number, number, number, number][] = [
  [318, 282, 706, 282],
  [318, 452, 690, 610],
  [690, 610, 318, 768],
];
const MARK_HALF_STROKE = 48;
/// The mark's box including its stroke, so it can be fitted to the icon.
const MARK_BOX = { x: 270, y: 234, height: 582 };

/// Corner badge: a hollow ring while working, a filled disc when something
/// waits on you. Never a lone filled dot in the middle of the menu bar — that
/// is what macOS uses for a live microphone or camera.
const BADGE = { cx: 14.6, cy: 13.9, filled: 3, ring: 2.4, ringHalf: 0.55, clear: 1.3 };

function distToSegment(px: number, py: number, [x1, y1, x2, y2]: [number, number, number, number]): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/// The menu-bar icon, drawn in code so it needs no image files: the overcli
/// mark, with a badge in the corner for its state. A template image on macOS,
/// so the system tints it for light and dark menu bars.
function drawIcon(kind: IconKind, mac: boolean): NativeImage {
  const pt = 18;
  const scale = 2;
  const px = pt * scale;
  const markScale = 13 / MARK_BOX.height;
  const markInset = 2.5;
  const buf = Buffer.alloc(px * px * 4);
  const tone = mac ? 0 : 0x9a;
  // Coverage of a shape `edge` pt inside its boundary, antialiased over ~1px.
  const cover = (edge: number) => Math.max(0, Math.min(1, edge * scale + 0.5));
  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      const ptX = (x + 0.5) / scale;
      const ptY = (y + 0.5) / scale;
      // Back into the mark's own space to measure against its strokes.
      const mx = (ptX - markInset) / markScale + MARK_BOX.x;
      const my = (ptY - markInset) / markScale + MARK_BOX.y;
      const d = Math.min(...MARK_SEGMENTS.map((seg) => distToSegment(mx, my, seg)));
      let a = cover((MARK_HALF_STROKE - d) * markScale);
      if (kind !== 'idle') {
        const bd = Math.hypot(ptX - BADGE.cx, ptY - BADGE.cy);
        const outer = kind === 'needsYou' ? BADGE.filled : BADGE.ring + BADGE.ringHalf;
        // Clear a gap around the badge so it reads apart from the mark.
        a = Math.min(a, 1 - cover(outer + BADGE.clear - bd));
        const badge = kind === 'needsYou' ? cover(BADGE.filled - bd) : cover(BADGE.ringHalf - Math.abs(bd - BADGE.ring));
        a = Math.max(a, badge);
      }
      const alpha = Math.round(a * 255);
      const i = (y * px + x) * 4;
      buf[i] = tone;
      buf[i + 1] = tone;
      buf[i + 2] = tone;
      buf[i + 3] = alpha;
    }
  }
  const img = nativeImage.createFromBitmap(buf, { width: px, height: px, scaleFactor: scale });
  if (mac) img.setTemplateImage(true);
  return img;
}

function displayAreas(mainBounds: Rect | null): {
  displays: DisplayArea[];
  primaryId: number;
  avoidId?: number;
  setKey: string;
} {
  const all = screen.getAllDisplays();
  return {
    displays: all.map((d) => ({ id: d.id, workArea: d.workArea })),
    primaryId: screen.getPrimaryDisplay().id,
    avoidId: mainBounds ? screen.getDisplayMatching(mainBounds).id : undefined,
    setKey: displaySetKey(all.map((d) => d.id)),
  };
}

export class StatusSurface {
  private prefs: StatusSurfacePrefs;
  private summary: StatusSummary | null = null;
  private tray: Tray | null = null;
  private trayIcon: IconKind | null = null;
  private icons = new Map<IconKind, NativeImage>();
  private pill: BrowserWindow | null = null;
  /// The strip-sized rect every other pill size hangs from.
  private home: Rect | null = null;
  /// The size the pill's content last asked for.
  private size: { width: number; height: number } = { ...PILL_STRIP };
  /// Set while this code moves the pill, so only a person's drag is saved.
  private placing = false;
  private keysHeld = false;
  /// The pill's own drag (see the pill's pointer handlers) is under way.
  private dragging = false;
  private unmuteTimer: ReturnType<typeof setTimeout> | null = null;
  private onDisplaysChanged = () => {
    // Plugging in a second screen brings the pill up, unplugging it puts it
    // away — until you have chosen yourself.
    if (!this.prefs.pillChosen) this.apply();
    this.replacePill();
  };

  constructor(private deps: StatusSurfaceDeps) {
    this.prefs = this.readPrefs();
  }

  start(): void {
    this.apply();
    this.scheduleUnmute();
    screen.on('display-added', this.onDisplaysChanged);
    screen.on('display-removed', this.onDisplaysChanged);
    screen.on('display-metrics-changed', this.onDisplaysChanged);
  }

  dispose(): void {
    screen.off('display-added', this.onDisplaysChanged);
    screen.off('display-removed', this.onDisplaysChanged);
    screen.off('display-metrics-changed', this.onDisplaysChanged);
    this.releaseKeys();
    if (this.unmuteTimer) clearTimeout(this.unmuteTimer);
    this.tray?.destroy();
    this.tray = null;
    if (this.pill && !this.pill.isDestroyed()) this.pill.destroy();
    this.pill = null;
  }

  getPrefs(): StatusSurfacePrefs {
    return { ...this.prefs };
  }

  setPrefs(patch: StatusPrefsPatch): StatusSurfacePrefs {
    if (typeof patch.menuBar === 'boolean') this.prefs.menuBar = patch.menuBar;
    if (typeof patch.pill === 'boolean') {
      this.prefs.pill = patch.pill;
      this.prefs.pillChosen = true;
    }
    if (typeof patch.peek === 'boolean') this.prefs.peek = patch.peek;
    if (typeof patch.chime === 'boolean') this.prefs.chime = patch.chime;
    if (patch.mutedUntil === null) delete this.prefs.mutedUntil;
    else if (Number.isFinite(patch.mutedUntil)) this.prefs.mutedUntil = patch.mutedUntil as number;
    this.writePrefs();
    this.apply();
    this.scheduleUnmute();
    this.sendToPill({ type: 'statusPrefs', prefs: this.getPrefs() });
    return this.getPrefs();
  }

  /// Null when the main window is gone: there is nobody to ask.
  setSummary(summary: StatusSummary | null): void {
    const limit = summary ? this.deps.readLimit() : null;
    this.summary = summary ? { ...summary, ...(limit ? { limit } : {}) } : null;
    this.renderTray();
    this.sendToPill({ type: 'statusSummary', summary: this.summary });
    this.syncKeys();
  }

  getSummary(): StatusSummary | null {
    return this.summary;
  }

  isPill(sender: WebContents): boolean {
    return !!this.pill && !this.pill.isDestroyed() && this.pill.webContents === sender;
  }

  /// The pill's content asks for a size: the dot, the strip, a peek or the list.
  resizePill(size: { width: number; height: number }): void {
    const win = this.pill;
    if (!win || win.isDestroyed() || !this.home) return;
    this.size = {
      width: Math.round(Math.max(24, Math.min(PILL_OPEN_WIDTH, size.width))),
      height: Math.round(Math.max(24, Math.min(PILL_MAX_HEIGHT, size.height))),
    };
    this.place(pillSizedRect(this.home, this.size, screen.getDisplayMatching(this.home).workArea));
  }

  /// The pill drags itself — a native drag area would swallow its hover and
  /// clicks — so it sends where its window should be as the pointer moves.
  dragTo(to: { x: number; y: number }): void {
    const win = this.pill;
    if (!win || win.isDestroyed()) return;
    this.dragging = true;
    win.setPosition(Math.round(to.x), Math.round(to.y));
  }

  /// The window is bigger than the card (room for its shadow). Its clear
  /// margin must not eat clicks meant for the app behind it, so the window
  /// ignores the mouse except while the pointer is on the card — moves are
  /// still forwarded, which is how the card knows the pointer arrived.
  /// Linux can't forward moves, so there the margin just stays clickable.
  setPointerOver(over: boolean): void {
    const win = this.pill;
    if (!win || win.isDestroyed() || !PASS_THROUGH) return;
    win.setIgnoreMouseEvents(!over, { forward: true });
  }

  dragEnd(): void {
    if (!this.dragging) return;
    this.dragging = false;
    this.snapAndSave();
  }

  /// Right-click on the pill.
  showPillMenu(): void {
    const win = this.pill;
    if (!win || win.isDestroyed()) return;
    const muted = isMuted(this.prefs, Date.now());
    const template: MenuItemConstructorOptions[] = [
      muted
        ? { label: 'Unmute', click: () => this.setPrefs({ mutedUntil: null }) }
        : { label: 'Mute for an hour', click: () => this.setPrefs({ mutedUntil: Date.now() + MUTE_MS }) },
      {
        label: 'Open on new requests',
        type: 'checkbox',
        checked: this.prefs.peek,
        click: () => this.setPrefs({ peek: !this.prefs.peek }),
      },
      {
        label: 'Chime on new requests',
        type: 'checkbox',
        checked: this.prefs.chime,
        click: () => this.setPrefs({ chime: !this.prefs.chime }),
      },
      { type: 'separator' },
      { label: 'Open overcli', click: () => this.deps.onAction({ type: 'showApp' }) },
      { label: 'Hide floating status', click: () => this.setPrefs({ pill: false }) },
    ];
    Menu.buildFromTemplate(template).popup({ window: win });
  }

  private sendToPill(event: unknown): void {
    if (this.pill && !this.pill.isDestroyed()) this.pill.webContents.send('main:event', event);
  }

  private apply(): void {
    if (!this.prefs.pillChosen) this.prefs.pill = defaultPillOn(screen.getAllDisplays().length);
    if (this.prefs.menuBar) this.renderTray();
    else {
      this.tray?.destroy();
      this.tray = null;
      this.trayIcon = null;
    }
    if (this.prefs.pill) this.openPill();
    else if (this.pill && !this.pill.isDestroyed()) {
      this.pill.destroy();
      this.pill = null;
    }
    this.syncKeys();
  }

  /// Mute runs out on its own; the pill and the menu should notice.
  private scheduleUnmute(): void {
    if (this.unmuteTimer) clearTimeout(this.unmuteTimer);
    this.unmuteTimer = null;
    const left = (this.prefs.mutedUntil ?? 0) - Date.now();
    if (left <= 0) return;
    this.unmuteTimer = setTimeout(() => {
      this.unmuteTimer = null;
      this.setPrefs({ mutedUntil: null });
    }, Math.min(left, 2 ** 31 - 1));
  }

  /// Hold ⌥⌘A / ⌥⌘D only while the pill is up with something to answer.
  private syncKeys(): void {
    const want = !!this.pill && !this.pill.isDestroyed() && !!topApproval(this.summary);
    if (want && !this.keysHeld) {
      const answer = (allow: boolean) => () => {
        const top = topApproval(this.summary);
        const action = top ? answerFor(top, allow) : null;
        if (action) this.deps.onAction(action);
      };
      try {
        const a = globalShortcut.register(ALLOW_ACCELERATOR, answer(true));
        const d = globalShortcut.register(DENY_ACCELERATOR, answer(false));
        if (!a || !d) this.deps.log('warn', 'statusSurface.keys', 'Another app holds ⌥⌘A or ⌥⌘D');
      } catch (err) {
        this.deps.log('warn', 'statusSurface.keys', 'Could not register answer keys', err);
      }
      this.keysHeld = true;
    } else if (!want && this.keysHeld) {
      this.releaseKeys();
    }
  }

  private releaseKeys(): void {
    if (!this.keysHeld) return;
    try {
      globalShortcut.unregister(ALLOW_ACCELERATOR);
      globalShortcut.unregister(DENY_ACCELERATOR);
    } catch {
      // Already gone with the app.
    }
    this.keysHeld = false;
  }

  private icon(kind: IconKind): NativeImage {
    let img = this.icons.get(kind);
    if (!img) {
      img = drawIcon(kind, process.platform === 'darwin');
      this.icons.set(kind, img);
    }
    return img;
  }

  private renderTray(): void {
    if (!this.prefs.menuBar) return;
    const top = topState(this.summary);
    const kind: IconKind = top === 'needsYou' ? 'needsYou' : top === 'working' ? 'working' : 'idle';
    try {
      if (!this.tray) {
        this.tray = new Tray(this.icon(kind));
        this.trayIcon = kind;
      } else if (this.trayIcon !== kind) {
        this.tray.setImage(this.icon(kind));
        this.trayIcon = kind;
      }
    } catch (err) {
      this.deps.log('warn', 'statusSurface.tray', 'Could not create the menu-bar item', err);
      return;
    }
    if (process.platform === 'darwin') this.tray.setTitle(menuBarTitle(this.summary), { fontType: 'monospacedDigit' });
    this.tray.setToolTip(`overcli — ${statusHeadline(this.summary)}`);
    this.tray.setContextMenu(Menu.buildFromTemplate(this.menuTemplate()));
  }

  private menuTemplate(): MenuItemConstructorOptions[] {
    const act = (action: StatusAction) => () => this.deps.onAction(action);
    const items: MenuItemConstructorOptions[] = [{ label: statusHeadline(this.summary), enabled: false }];
    for (const s of this.summary?.sessions ?? []) {
      const label = `${STATE_MARK[s.state]}  ${s.title} — ${s.line}`;
      const open = act(openAction(s));
      const allow = answerFor(s, true);
      const deny = answerFor(s, false);
      if (allow && deny) {
        items.push({
          label,
          submenu: [
            ...(s.approval?.what ? [{ label: s.approval.what, enabled: false }] : []),
            { label: 'Allow once', click: act(allow) },
            { label: 'Deny', click: act(deny) },
            { type: 'separator' },
            { label: 'Open conversation', click: open },
          ],
        });
      } else if (orgDecision(s, true)) {
        items.push({
          label,
          submenu: [
            ...(s.detail ? [{ label: s.detail, enabled: false }] : []),
            { label: 'Approve this step', click: act(orgDecision(s, true)!) },
            { label: 'Refuse', click: act(orgDecision(s, false)!) },
            { type: 'separator' },
            { label: 'Review in overcli', click: open },
          ],
        });
      } else {
        items.push({ label, click: open });
      }
    }
    items.push(
      { type: 'separator' },
      { label: 'Open overcli', click: act({ type: 'showApp' }) },
      {
        label: 'Floating status',
        type: 'checkbox',
        checked: this.prefs.pill,
        click: () => this.setPrefs({ pill: !this.prefs.pill }),
      },
      { label: 'Hide from menu bar', click: () => this.setPrefs({ menuBar: false }) },
    );
    return items;
  }

  private findHome(): Rect {
    const { displays, primaryId, avoidId, setKey } = displayAreas(this.deps.mainWindowBounds());
    return pillHomeRect(savedPillHome(this.prefs, setKey), displays, primaryId, avoidId).rect;
  }

  private openPill(): void {
    if (this.pill && !this.pill.isDestroyed()) return;
    this.home = this.findHome();
    this.size = { ...PILL_STRIP };
    const mac = process.platform === 'darwin';
    const win = new BrowserWindow({
      ...this.home,
      ...(mac ? { type: 'panel' as const } : {}),
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      acceptFirstMouse: true,
      show: false,
      title: 'overcli status',
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.setAlwaysOnTop(true, 'floating');
    // `skipTransformProcessType`: without it macOS turns overcli into an
    // accessory app to show the pill over full-screen apps, and the Dock
    // icon disappears.
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    if (PASS_THROUGH) win.setIgnoreMouseEvents(true, { forward: true });
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.showInactive();
    });
    win.webContents.on('did-finish-load', () => this.sendAnchor());
    win.on('moved', () => this.rememberDrag());
    win.on('closed', () => {
      if (this.pill === win) this.pill = null;
      this.syncKeys();
    });
    this.pill = win;
    this.deps.loadRenderer(win, { statusPill: '1' });
  }

  private sendAnchor(): void {
    if (!this.home) return;
    const a = pillAnchors(this.home, screen.getDisplayMatching(this.home).workArea);
    this.sendToPill({ type: 'statusAnchor', x: a.x, bottom: a.bottom });
  }

  private place(rect: Rect): void {
    const win = this.pill;
    if (!win || win.isDestroyed()) return;
    this.sendAnchor();
    this.placing = true;
    win.setBounds(rect);
    // `moved` can land a tick after setBounds.
    setTimeout(() => {
      this.placing = false;
    }, 50);
  }

  /// Moved by something other than our own placing or the pill's drag (the
  /// window manager): treat it as a drop.
  private rememberDrag(): void {
    if (this.placing || this.dragging) return;
    this.snapAndSave();
  }

  /// A person dropped the pill: snap it to the nearest corner or edge middle
  /// of that screen and remember it for this set of screens.
  private snapAndSave(): void {
    const win = this.pill;
    if (!win || win.isDestroyed()) return;
    const bounds = win.getBounds();
    const display = screen.getDisplayMatching(bounds);
    const area = display.workArea;
    this.home = snapHome(pillHomeFromRect(bounds, area), area);
    this.place(pillSizedRect(this.home, this.size, area));
    const setKey = displaySetKey(screen.getAllDisplays().map((d) => d.id));
    this.prefs.pillHomes = {
      ...(this.prefs.pillHomes ?? {}),
      [setKey]: { displayId: display.id, x: this.home.x, y: this.home.y },
    };
    this.writePrefs();
  }

  /// The screens changed: put the pill where it lives for this set of them.
  private replacePill(): void {
    if (!this.pill || this.pill.isDestroyed()) return;
    this.home = this.findHome();
    this.place(pillSizedRect(this.home, this.size, screen.getDisplayMatching(this.home).workArea));
  }

  private readPrefs(): StatusSurfacePrefs {
    try {
      return sanitizeStatusPrefs(JSON.parse(fs.readFileSync(this.deps.prefsPath, 'utf8')));
    } catch {
      return sanitizeStatusPrefs(null);
    }
  }

  private writePrefs(): void {
    try {
      // An unchosen pill is not saved, so it keeps following the screens.
      const { pillChosen, pill, ...rest } = this.prefs;
      fs.writeFileSync(this.deps.prefsPath, JSON.stringify(pillChosen ? { ...rest, pill } : rest, null, 2));
    } catch (err) {
      this.deps.log('warn', 'statusSurface.prefs', 'Could not save status prefs', err);
    }
  }
}
