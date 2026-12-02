import { app, BrowserWindow, clipboard, dialog, Menu, net, protocol, shell, type WebContents } from 'electron'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  rmSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { isUtf8 } from 'node:buffer'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { deflateSync, gzipSync } from 'node:zlib'
import { popupContextMenu } from './contextMenu'
import { mediaScheme, registerMediaProtocol, servedCount } from './media'
import { ensureShellPath } from './env'
import { applyLocale, systemLanguages } from './l10n'
import { t } from '@shared/l10n'
import { installMenu } from './menu'
import { forwardShortcuts } from './shortcuts'
import { confirmUnsaved, hasUnsavedChanges, registerUnsavedHandlers, resetUnsaved } from './unsaved'
import { PtyManager } from './pty/manager'
import {
  addFoldersToWorkspaceFile,
  parseWorkspaceFile,
  removeFoldersFromWorkspaceFile,
  renamedWorkspaceFile,
  resolveWorkspaceFilesDir,
  serializeWorkspaceFile
} from './workspaceFile'
import { emit, handle } from './ipc'
import {
  appSettings,
  disabledPlugins,
  EXPLORER_PLUGIN_ID,
  loadState,
  saveAllUi,
  saveDisabledPlugins,
  saveKeybindings,
  saveSettings,
  saveWorkspaces
} from './store'
import { namedWorkspaceFile, WORKSPACE_FILE_EXTENSION, workspaceNameProblem } from '@shared/workspaceFiles'
import type { PluginHost } from './plugins/host'
import type { AskOptions } from './plugins/shell'
import {
  approvePlugin,
  diskLoaders,
  installedPlugins,
  pluginScheme,
  registerPluginProtocol,
  rendererEntryUrl,
  rescanDiskPlugins,
  revokePlugin,
  scanDiskPlugins
} from './plugins/installed'
import { MAX_PLUGIN_BYTES, MAX_PLUGIN_FILES } from './plugins/disk'
import { catalogForView, initCatalog, refreshCatalog } from './plugins/catalog'
import { serializeCatalog, type CatalogTiming } from './plugins/catalogFile'
import { checkForUpdates, installFromGitHub, uninstallPlugin, type InstallDeps } from './plugins/install'
import { initSourcesStore } from './plugins/sources'
import { unpackTarballSync } from './plugins/tarball'
import { initTrustStore } from './plugins/trust'
import { PLUGIN_MANIFESTS } from '@plugins/index'
import { PERSISTED_STATE_VERSION, type FileStat, type GroupLayout, type Workspace, type WorkspaceActivity } from '@shared/types'

const execFileAsync = promisify(execFile)
const __dirnameESM = dirname(fileURLToPath(import.meta.url))

/**
 * Plugins a smoke mode planted from their release tarballs, to be approved once the trust store is
 * open — and why planting failed, if it did. Declared up here because the planting runs during
 * module evaluation, below, before anything declared further down this file exists.
 */
const smokePlugins: { planted: string[]; problem: string | null } = { planted: [], problem: null }

const T0 = Date.now()
const mark = (label: string): void => {
  console.log(`[perf] ${label} +${Date.now() - T0}ms (uptime ${Math.round(process.uptime() * 1000)}ms)`)
}
mark('main module evaluated')

/**
 * Where the data lives, pinned, so that the product's NAME can never move it again.
 *
 * Electron derives `userData` from the application's name, and on macOS that name comes from the
 * bundle — so capitalising the product to `Rigee` would have silently relocated
 * `~/Library/Application Support/rigee` to `…/Rigee`. It happens to survive on a default APFS
 * volume, which is case-insensitive, and would NOT survive on a case-sensitive one or on Linux:
 * every workspace, every restored tab, the key bindings and every signed-in browser session go
 * quiet at once, with the data still sitting there under the old spelling. That already happened
 * once, on the rename from onestop, and `adoptLegacyUserData` below is the apology for it.
 *
 * So the storage path is now stated outright instead of being a consequence of a display string.
 * `rigee`, lower case, for ever: it is an identifier, and the name on the Dock is free to change
 * without anybody having to think about this again.
 *
 * MUST be the first thing that touches paths — before the smoke override below, and before
 * anything calls `getPath('userData')`.
 */
app.setPath('userData', join(app.getPath('appData'), 'rigee'))

/**
 * Every smoke mode runs against a throwaway data directory.
 *
 * Without this the tests read and write the developer's real workspaces.json — and the
 * persistence test in particular would overwrite their actual open tabs with its fixtures. Has to
 * happen before anything calls getPath('userData').
 */
if (process.env.RIGEE_SMOKE) {
  const dir = process.env.RIGEE_SMOKE_DATA ?? join(tmpdir(), `rigee-smoke-${process.pid}`)
  mkdirSync(dir, { recursive: true })
  app.setPath('userData', dir)
  console.log(`[smoke] userData = ${dir}`)
  // The migrate mode's fixture can only be planted here. `loadState()` caches for the life of the
  // process, so a v2 document written once the window is up would never be read — the mode would
  // assert against a freshly created v3 document and pass without migrating anything.
  if (process.env.RIGEE_SMOKE === 'migrate') plantV2Document(dir)
  // The catalog is read once, at app ready, and its clock set then: both have to be in place first.
  if (process.env.RIGEE_SMOKE === 'catalog') plantStaleCatalog(dir)
  // Same reason: the plugin directory is scanned once, at app ready. A plugin copied in after
  // that is not in the snapshot, and the mode would assert against an empty registry.
  if (process.env.RIGEE_SMOKE === 'diskplugin') plantExamplePlugin(dir)
  plantSmokePlugins(dir, process.env.RIGEE_SMOKE)
  // The keys mode types into terminals — Enter included — so its panes run a sink rather than
  // the user's shell, where every one of those keystrokes would be a command in their history.
  // And it never shows its window or takes the foreground: it runs while somebody is working.
  // The workspace files mode asks each pane's process where it started, which a real shell's rc
  // file is free to answer differently by changing directory; a sink stays where it was put.
  if (process.env.RIGEE_SMOKE === 'keys' || process.env.RIGEE_SMOKE === 'workspacefiles') {
    const sink = join(dir, 'sink.sh')
    writeFileSync(sink, '#!/bin/sh\nexec cat >/dev/null\n', { mode: 0o755 })
    process.env.SHELL = sink
  }
  // The heat mode starts from workspaces that predate heat, so its document has to be there before
  // `loadState()` first reads it. Its terminals print what it needs them to: a build's worth from a
  // folder called chatty, after a pause long enough to have switched away from it; a prompt's worth
  // anywhere else.
  if (process.env.RIGEE_SMOKE === 'heat') {
    plantHeatDocument(dir)
    const printer = join(dir, 'printer.sh')
    writeFileSync(
      printer,
      '#!/bin/sh\n' +
        'case "$(pwd)" in\n' +
        '  */chatty) sleep 3; i=0; while [ "$i" -lt 400 ]; do echo "compiling module $i of 400 ......................................"; i=$((i + 1)); done ;;\n' +
        "  *) printf 'ready$ ' ;;\n" +
        'esac\n' +
        'exec cat >/dev/null\n',
      { mode: 0o755 }
    )
    process.env.SHELL = printer
  }
  // The running mode needs a real shell with job control — a program in front of it is what main
  // reports as running — and nothing from anybody's rc files; and two programs to run in it: an
  // agent that works for four seconds and then waits for an answer, alive and silent, and a build
  // that prints for three and exits.
  if (process.env.RIGEE_SMOKE === 'running') {
    // Asked `-ilc <command>` — the PATH probe at startup — it runs the command and goes, as any shell
    // would. An interactive shell there would wait on the probe's stdin, and ignores the SIGTERM its
    // timeout sends, so startup would wait for ever.
    const shell = join(dir, 'shell.sh')
    writeFileSync(
      shell,
      '#!/bin/sh\n' +
        'case "$1" in -*c*) shift; exec /bin/sh -c "$1" ;; esac\n' +
        "export PS1='$ ' HISTFILE=/dev/null\n" +
        'unset ENV\n' +
        'exec /bin/sh -i\n',
      { mode: 0o755 }
    )
    writeFileSync(
      join(dir, 'agent.sh'),
      'i=0\n' +
        'while [ "$i" -lt 40 ]; do printf \'\\r| working on it (%d)\' "$i"; sleep 0.1; i=$((i + 1)); done\n' +
        "printf '\\nWaiting for your answer: '\n" +
        'read answer\n'
    )
    writeFileSync(
      join(dir, 'build.sh'),
      'i=0\n' +
        'while [ "$i" -lt 30 ]; do echo "compiling $i of 30"; sleep 0.1; i=$((i + 1)); done\n' +
        'echo built\n'
    )
    process.env.SHELL = shell
  }
}

/**
 * A smoke run that must not put a window in front of the person using the machine: the keys mode
 * always, any other mode with RIGEE_SMOKE_HIDDEN=1. Hidden AND kept out of the foreground — on
 * macOS an app that merely launches can still take the focus, so it becomes an accessory app.
 */
const HIDDEN_SMOKE =
  !!process.env.RIGEE_SMOKE &&
  (process.env.RIGEE_SMOKE === 'keys' || process.env.RIGEE_SMOKE === 'editing' || process.env.RIGEE_SMOKE_HIDDEN === '1')
if (HIDDEN_SMOKE && process.platform === 'darwin') {
  void app.whenReady().then(() => app.setActivationPolicy('accessory'))
}

/** Files above this are opened read-only with a warning rather than streamed into Monaco. */
const MAX_EDITABLE_BYTES = 8 * 1024 * 1024

let window: BrowserWindow | null = null
let ptys: PtyManager | null = null

const shellWc = (): WebContents | null =>
  window && !window.webContents.isDestroyed() ? window.webContents : null

// ---------------------------------------------------------------------------
// Plugins
//
// The host is built on the first `plugin:invoke` and not a moment earlier. cordis costs a
// measured 10.4 ms to import and 3.5 ms to construct a Context — small against a 409 ms
// module-eval budget, and entirely avoidable, because nothing before that first call needs it.
// Both imports are dynamic for the same reason: a static one would put cordis and the main-half
// registry in the boot path whether or not any plugin is ever used.
// ---------------------------------------------------------------------------

let pluginHost: PluginHost | null = null
let pluginHostP: Promise<PluginHost> | null = null

/**
 * Answers the questions plugins ask through `ShellService.ask`, for the smoke modes — as `menus`
 * answers menus in the renderer. It sees each question and says which button was pressed.
 */
const askProbe: { answer: ((options: AskOptions) => number) | null } = { answer: null }

async function askUser(options: AskOptions): Promise<number> {
  if (askProbe.answer) return askProbe.answer(options)
  const box = { noLink: true, ...options }
  const { response } = window ? await dialog.showMessageBox(window, box) : await dialog.showMessageBox(box)
  return response
}

function plugins(): Promise<PluginHost> {
  pluginHostP ??= (async () => {
    const [{ PluginHost }, { MAIN_HALVES }] = await Promise.all([
      import('./plugins/host'),
      import('@plugins/registry.main')
    ])
    const host = new PluginHost(
      // Asked afresh at every activation, so a plugin installed while the app runs can start and
      // one uninstalled cannot. Bundled LAST, so they win: discovery already refuses a disk plugin
      // with a bundled id (see `reservedPluginIds`), and this is the same rule made structural. The
      // disk half re-checks trust when it is actually called, so revoking approval stops the code
      // running rather than stopping it running next launch.
      () => ({ ...diskLoaders(), ...MAIN_HALVES }),
      {
        window: () => window,
        webContents: shellWc,
        send: (payload) => emit(shellWc(), 'plugin:event', payload),
        ask: askUser
      },
      // Read from disk rather than waited for from the renderer: the first `plugin:invoke` can
      // arrive before the plugins view has ever been opened, and a disabled plugin must not start
      // even once.
      disabledPlugins()
    )
    pluginHost = host
    return host
  })()
  return pluginHostP
}

/**
 * Ids no plugin on disk may take: every bundled plugin's, and `shell`, the owner the shell's own
 * views are registered under (SHELL_OWNER in src/renderer/src/plugins/registry.ts).
 */
function reservedPluginIds(): ReadonlySet<string> {
  return new Set(['shell', ...PLUGIN_MANIFESTS.map((m) => m.id)])
}

/**
 * What installing needs from the running app. The staging directory sits beside `plugins/`, on
 * the same volume, so a checked plugin moves into place with one rename — and outside it, so a
 * half-unpacked download is never something the scan finds.
 */
/**
 * The catalog's clock, quickened for `smoke:catalog` — first look, between looks, stale after, rest
 * after a failure, in ms. Honoured only in a smoke mode, like RIGEE_GITHUB_API.
 */
function smokeCatalogTiming(): CatalogTiming | undefined {
  const raw = process.env.RIGEE_SMOKE ? process.env.RIGEE_SMOKE_CATALOG_TIMING : undefined
  const ms = raw?.split(',').map(Number) ?? []
  if (ms.length !== 4 || !ms.every((n) => Number.isFinite(n) && n > 0)) return undefined
  const [firstCheck, checkEvery, staleAfter, retryAfter] = ms as [number, number, number, number]
  return { firstCheck, checkEvery, staleAfter, retryAfter }
}

function installDeps(): InstallDeps {
  return {
    pluginsDir: join(app.getPath('userData'), 'plugins'),
    stagingDir: join(app.getPath('userData'), 'plugins-staging'),
    ask: askUser,
    // Only if the host exists: a plugin that never ran has nothing to stop.
    stop: async (id) => { await pluginHost?.deactivate(id) }
  }
}

// ---------------------------------------------------------------------------
// Window
//
// A BrowserWindow, not a BaseWindow + WebContentsView.
//
// BaseWindow looked like the tidier structure — the shell would be just another child view, so it
// could be raised above a browser tab when an overlay needs to cover one. But a BaseWindow does
// not give keyboard focus to a child view the way a BrowserWindow gives it to its own
// webContents, and `webContents.focus()` sets the flag without actually routing keystrokes. The
// result was an app that looked completely normal and accepted no typing anywhere: not the
// terminal, not the commit box. Browser tabs still composite above the shell as child views of
// contentView, which is all the layering we actually need today.
// ---------------------------------------------------------------------------

function createWindow(): void {
  window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 560,
    show: false,
    // Matches --bg-deep, so the window does not flash a different shade before the renderer paints.
    backgroundColor: '#1a1c25',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(__dirnameESM, '../preload/index.cjs'), // .cjs, never .mjs — see vite config
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false
    }
  })

  ptys = new PtyManager(shellWc, (workspaceId, paneId, exitCode) =>
    emit(shellWc(), 'terminal:exit', { workspaceId, paneId, exitCode })
  )

  // The trusted shell never opens windows itself; anything it tries goes to the real browser.
  window.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url)
    return { action: 'deny' }
  })

  window.once('ready-to-show', () => {
    mark('ready-to-show')
    if (!HIDDEN_SMOKE) window?.show()
  })

  window.webContents.once('did-finish-load', () => {
    mark('shell did-finish-load')
    if (!HIDDEN_SMOKE) window?.show()
    focusActiveView()
    if (process.env.RIGEE_SMOKE && smokePlugins.problem) {
      console.log(`[smoke:${process.env.RIGEE_SMOKE}] ${smokePlugins.problem}`)
      app.exit(1)
    } else if (process.env.RIGEE_SMOKE === 'terminal') void runTerminalSmoke()
    else if (process.env.RIGEE_SMOKE === 'split') void runSplitSmoke()
    else if (process.env.RIGEE_SMOKE === 'persist') void runPersistSmoke()
    else if (process.env.RIGEE_SMOKE === 'tabs') void runTabsSmoke()
    else if (process.env.RIGEE_SMOKE === 'quit') void runQuitSmoke()
    else if (process.env.RIGEE_SMOKE === 'shutdown') void runShutdownSmoke()
    else if (process.env.RIGEE_SMOKE === 'copy') void runCopySmoke()
    else if (process.env.RIGEE_SMOKE === 'mouse') void runMouseSmoke()
    else if (process.env.RIGEE_SMOKE === 'scratch') void runScratchSmoke()
    else if (process.env.RIGEE_SMOKE === 'scroll') void runScrollSmoke()
    else if (process.env.RIGEE_SMOKE === 'explorer') void runExplorerSmoke()
    else if (process.env.RIGEE_SMOKE === 'fileops') void runFileOpsSmoke()
    else if (process.env.RIGEE_SMOKE === 'multirepo') void runMultiRepoSmoke()
    else if (process.env.RIGEE_SMOKE === 'shot') void captureShot()
    // These three must stay ABOVE the catch-all below, which matches any truthy value: a branch
    // added after it silently never runs and the generic check reports a cheerful green.
    else if (process.env.RIGEE_SMOKE === 'plugins') void runPluginsSmoke()
    else if (process.env.RIGEE_SMOKE === 'pdf') void runPdfSmoke()
    else if (process.env.RIGEE_SMOKE === 'migrate') void runMigrateSmoke()
    else if (process.env.RIGEE_SMOKE === 'diskplugin') void runDiskPluginSmoke()
    else if (process.env.RIGEE_SMOKE === 'install') void runInstallSmoke()
    else if (process.env.RIGEE_SMOKE === 'catalog') void runCatalogSmoke()
    else if (process.env.RIGEE_SMOKE === 'published') void runPublishedSmoke()
    else if (process.env.RIGEE_SMOKE === 'keys') void runKeysSmoke()
    else if (process.env.RIGEE_SMOKE === 'editing') void runEditingSmoke()
    else if (process.env.RIGEE_SMOKE === 'workspacefiles') void runWorkspaceFilesSmoke()
    else if (process.env.RIGEE_SMOKE === 'video') void runVideoSmoke()
    else if (process.env.RIGEE_SMOKE === 'markdown') void runMarkdownSmoke()
    else if (process.env.RIGEE_SMOKE === 'heat') void runHeatSmoke()
    else if (process.env.RIGEE_SMOKE === 'running') void runRunningSmoke()
    else if (process.env.RIGEE_SMOKE === 'l10n') void runL10nSmoke()
    else if (process.env.RIGEE_SMOKE) void runSmokeTest()
  })

  window.on('focus', focusActiveView)
  window.on('closed', () => { window = null })
  // Closing the window with unsaved edits asks first, the way quitting does. A quit that already
  // asked has released them, so this does not ask twice.
  resetUnsaved()
  // A renderer that crashed or reloaded took its unsaved text with it. Asking about it afterwards
  // would offer to save edits that no longer exist — and Save would wait on a page that cannot answer.
  window.webContents.on('render-process-gone', resetUnsaved)
  // On a navigation that COMMITTED — one that is only starting may turn into a download and leave
  // the page, and its unsaved text, exactly where they were.
  window.webContents.on('did-navigate', resetUnsaved)
  window.on('close', (event) => {
    if (!hasUnsavedChanges()) return
    event.preventDefault()
    const closing = window
    void confirmUnsaved(closing, shellWc(), false).then((go) => { if (go) closing?.close() })
  })

  // Without these, a renderer that fails to boot just shows nothing and the window never appears.
  window.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error(`[shell] did-fail-load ${code} ${desc} ${url}`)
    window?.show()
  })
  window.webContents.on('preload-error', (_e, preloadPath, error) => {
    console.error(`[shell] preload-error ${preloadPath}:`, error)
  })
  window.webContents.on('render-process-gone', (_e, details) => {
    console.error('[shell] render-process-gone', details)
  })
  window.webContents.on('console-message', (event) => {
    if (event.level === 'error' || event.level === 'warning') {
      console.error(`[shell:${event.level}] ${event.message} (${event.sourceId}:${event.lineNumber})`)
    }
  })
  window.webContents.on('did-start-loading', () => mark('shell did-start-loading'))
  window.webContents.on('dom-ready', () => mark('shell dom-ready'))

  // Load first so renderer boot overlaps any main-side initialisation.
  const devUrl = process.env.ELECTRON_RENDERER_URL
  const indexHtml = join(__dirnameESM, '../renderer/index.html')
  const loading = devUrl
    ? window.webContents.loadURL(devUrl)
    : window.webContents.loadFile(indexHtml)
  loading.catch((err: unknown) => {
    console.error(`[shell] failed to load ${devUrl ?? indexHtml}:`, err)
    window?.show()
  })
}

/**
 * End-to-end check of splitting: open a terminal, split it twice, and assert that each pane ends
 * up with its own live pty and its own xterm instance — and that a split starts in the directory
 * the pane it came from had `cd`'d into, not back at the workspace's folder.
 */
async function runSplitSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  // Somewhere no shell starts by accident, named so that seeing it in a pane can mean one thing.
  const elsewhere = join(tmpdir(), `rigee-split-cwd-${process.pid}`)
  mkdirSync(elsewhere, { recursive: true })
  try {
    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, getTerminal, paneKey, newTerminalTab } = window.__rigee
        const trail = []

        let scratch = null
        for (let i = 0; i < 60; i++) {
          scratch = store.getState().workspaces.find(w => w.id === '__scratch__')
          if (scratch && store.getState().ready) break
          await sleep(250)
        }
        if (!scratch) return JSON.stringify({ ok: false, stage: 'no-scratch', trail })
        store.getState().setActiveWorkspace(scratch.id)

        const tab = newTerminalTab()
        store.getState().openTab(scratch.id, tab)

        // Across every group: a tab's id is unique in the whole row, but which column holds it is
        // not something this check has any business caring about.
        const current = () => {
          const row = store.getState().rowsByWorkspace[scratch.id]
          return row ? row.groups.flatMap(g => g.tabs).find(t => t.id === tab.id) : undefined
        }
        const leafIds = (n) => n.kind === 'leaf' ? [n.id] : n.children.flatMap(leafIds)

        /** Wait until every leaf has a pty bound and an xterm instance. */
        const settle = async (want) => {
          for (let i = 0; i < 120; i++) {
            await sleep(250)
            const t = current()
            if (!t) continue
            const ids = leafIds(t.root)
            if (ids.length !== want) continue
            const bound = ids.filter(id => {
              const h = getTerminal(paneKey(t.id, id))
              return h && h.paneId
            })
            if (bound.length === want) return { t, ids }
          }
          const t = current()
          return { t, ids: t ? leafIds(t.root) : [] }
        }

        let st = await settle(1)
        if (st.ids.length !== 1) return JSON.stringify({ ok: false, stage: 'first-pane', trail })
        trail.push('1 pane bound')

        const read = (hh) => {
          const b = hh.term.buffer.active
          let out = ''
          for (let i = 0; i < b.length; i++) out += (b.getLine(i)?.translateToString(true) ?? '')
          return out
        }
        const waitFor = async (hh, text) => {
          for (let i = 0; i < 60; i++) {
            if (read(hh).includes(text)) return true
            await sleep(250)
          }
          return false
        }

        // Somewhere else first. The arithmetic is so the line typed cannot pass for its output.
        const elsewhere = ${JSON.stringify(elsewhere)}
        const marker = elsewhere.split(/[\\\\/]/).pop()
        const first = getTerminal(paneKey(st.t.id, st.ids[0]))
        first.term.input(" cd '" + elsewhere + "' && echo CWD-READY-$((6*7))" + String.fromCharCode(13), true)
        if (!(await waitFor(first, 'CWD-READY-42'))) return JSON.stringify({ ok: false, stage: 'cd-never-ran', trail })

        // Split beside, exactly as the keybinding does.
        // Deliver it where a real keypress lands. The binding runs from xterm's key hook, so a
        // window-level dispatch would never reach it.
        const press = (init) => {
          const target = document.activeElement ?? window
          target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
        }
        press({ key: 'd', metaKey: true })
        st = await settle(2)
        trail.push('after split#1: ' + st.ids.length + ' leaves')
        if (st.ids.length !== 2) {
          return JSON.stringify({ ok: false, stage: 'split-1-failed', trail,
            shape: st.t ? JSON.stringify(st.t.root) : 'no tab' })
        }

        // The new pane opened where the first one had gone, not where the workspace is.
        const second = getTerminal(paneKey(st.t.id, st.t.activeLeafId))
        second.term.input(' pwd' + String.fromCharCode(13), true)
        if (!(await waitFor(second, marker))) {
          return JSON.stringify({ ok: false, stage: 'split-did-not-inherit-the-directory', trail,
            screen: read(second).slice(-400) })
        }
        trail.push('split opened in ' + marker)

        // Split below.
        press({ key: 'd', metaKey: true, shiftKey: true })
        st = await settle(3)
        trail.push('after split#2: ' + st.ids.length + ' leaves')
        if (st.ids.length !== 3) {
          return JSON.stringify({ ok: false, stage: 'split-2-failed', trail })
        }

        // Every pane must be a distinct pty and a distinct terminal.
        const ptys = new Set()
        for (const id of st.ids) {
          const h = getTerminal(paneKey(st.t.id, id))
          if (!h || !h.paneId) return JSON.stringify({ ok: false, stage: 'unbound-pane', trail })
          ptys.add(h.paneId)
        }
        if (ptys.size !== 3) {
          return JSON.stringify({ ok: false, stage: 'ptys-not-distinct', trail,
            ptys: [...ptys] })
        }
        trail.push('3 distinct ptys')

        // Typing must reach only the focused pane.
        const active = st.t.activeLeafId
        const h = getTerminal(paneKey(st.t.id, active))
        h.term.input('echo SPLIT-OK-$((8*8))' + String.fromCharCode(13), true)
        for (let i = 0; i < 40; i++) {
          await sleep(250)
          if (read(h).includes('SPLIT-OK-64')) {
            const others = st.ids.filter(id => id !== active)
              .map(id => read(getTerminal(paneKey(st.t.id, id))))
            if (others.some(o => o.includes('SPLIT-OK-64'))) {
              return JSON.stringify({ ok: false, stage: 'output-leaked-across-panes', trail })
            }
            return JSON.stringify({ ok: true, stage: 'split-and-echo', trail })
          }
        }
        return JSON.stringify({ ok: false, stage: 'no-echo-in-active-pane', trail })
      })()`,
      true
    )) as string
    console.log('[smoke:split]', result)
    rmSync(elsewhere, { recursive: true, force: true })
    app.exit(JSON.parse(result).ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:split] threw:', err)
    rmSync(elsewhere, { recursive: true, force: true })
    app.exit(1)
  }
}

/**
 * Ten repos in one workspace must read as ten repos, not ten crushed commit boxes.
 *
 * Every repo section used to be `flex: 1` in the panel's column, so N repos each received 1/N of
 * the height — around 80px for content needing 200 — and they overlapped instead of stacking.
 * Nothing overflows and nothing throws; the sections just silently squash, which is why the
 * assertion here is on the RENDERED HEIGHT of each section rather than on the panel's geometry.
 *
 * Point RIGEE_SMOKE_MULTIREPO at a directory of git repos.
 */
async function runMultiRepoSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const dir = process.env.RIGEE_SMOKE_MULTIREPO
  if (!dir) { console.error('[smoke:multirepo] set RIGEE_SMOKE_MULTIREPO'); app.exit(1); return }
  const repos = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(dir, e.name))
    .sort()
  try {
    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store } = window.__rigee
        const trail = []
        // What the panel actually says, on every failure. Source control is a plugin now, so a
        // blank panel can mean the plugin did not load, or loaded and could not reach git — and
        // the difference is written on screen in both cases.
        const rightPane = () => document.querySelectorAll('.pane')[1]
        const panelText = () =>
          ((rightPane() || {}).innerText || '(no right pane)')
            .replace(/\\s+/g, ' ').trim().slice(0, 200)
        const fail = (stage, extra) =>
          JSON.stringify(Object.assign({ ok: false, stage, trail, panel: panelText() }, extra || {}))

        for (let i = 0; i < 60; i++) { if (store.getState().ready) break; await sleep(250) }

        // Positional, and only correct while the editor groups stay .group. A group matched here
        // would make every measurement below one of the centre pane, which looks like source
        // control rendering nothing rather than like a selector that moved.
        if (rightPane() && rightPane().querySelector('.tabstrip')) {
          return fail('an-editor-group-matched-.pane')
        }
        const repos = ${JSON.stringify(repos)}
        store.getState().addWorkspace({
          id: 'ws-multi', name: 'multi', createdAt: Date.now(), lastOpenedAt: Date.now(),
          folders: repos.map(p => ({ path: p, name: p.split('/').pop(),
                                     isGitRepo: true, repoRoot: p }))
        })
        await sleep(6000)

        // The parent of a scm__head element is the section root in either shape, old or new,
        // so the measurement below is comparable across the change. (No backticks in here: this
        // whole block is inside a template literal and one would end it.)
        let sections = [...document.querySelectorAll('.scm__repo')]
        if (sections.length === 0) {
          sections = [...document.querySelectorAll('.scm__head')].map(h => h.parentElement)
          trail.push('using the pre-change structure')
        }
        trail.push('repo sections rendered: ' + sections.length + ' of ' + repos.length)
        if (sections.length !== repos.length) return fail('not-every-repo-rendered')

        // Measure first, assert after, so a run against the old shape still reports numbers.
        const heights = sections.map(el => Math.round(el.getBoundingClientRect().height))
        trail.push('section heights: ' + heights.join(','))
        const rects = sections.map(el => el.getBoundingClientRect())

        // A section too short to hold a branch line and a commit box has been crushed. 60px is
        // well under the ~200 they need and well over a collapsed header.
        const MIN = 60
        const crushed = heights.filter(h => h < MIN)
        trail.push('sections under ' + MIN + 'px: ' + crushed.length)

        const headers = [...document.querySelectorAll('.scm__repo-header')]
        trail.push('collapsible headers: ' + headers.length)
        if (headers.length !== repos.length) return fail('missing-repo-headers', { heights })

        // With headers present, "short" means collapsed on purpose rather than squashed.
        const headerH = Math.round(headers[0].getBoundingClientRect().height)
        if (heights.some(h => h < headerH - 1)) return fail('sections-crushed', { heights, headerH })

        // Overlap: each section must start at or below the previous one's bottom.
        for (let i = 1; i < rects.length; i++) {
          if (rects[i].top < rects[i - 1].bottom - 1) {
            return fail('sections-overlap', { i, prevBottom: rects[i-1].bottom, top: rects[i].top })
          }
        }

        // Dirty repos open, clean ones collapsed: ten repos should read as a list.
        const open = sections.filter(el => el.querySelector('.scm__head')).length
        trail.push('expanded sections: ' + open)
        if (open === sections.length) return fail('clean-repos-should-start-collapsed')
        if (open === 0) return fail('repos-with-changes-should-start-open')

        // The panel scrolls them rather than letting them escape.
        const body = document.querySelector('.scm__body')
        trail.push('panel scrollHeight/clientHeight: ' + body.scrollHeight + '/' + body.clientHeight)
        if (getComputedStyle(body).overflowY !== 'auto') return fail('panel-does-not-scroll')
        const limit = document.querySelector('.shell').getBoundingClientRect().bottom
        if (body.getBoundingClientRect().bottom > limit + 2) return fail('panel-runs-past-the-window')

        // And a collapsed repo can be opened.
        const closed = sections.find(el => !el.querySelector('.scm__head'))
        closed.querySelector('.scm__repo-header').click()
        await sleep(300)
        if (!closed.querySelector('.scm__head')) return fail('header-click-does-not-expand')

        return JSON.stringify({ ok: true, trail })
      })()`,
      true
    )) as string
    console.log('[smoke:multirepo]', result)
    app.exit(JSON.parse(result).ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:multirepo] threw:', err)
    app.exit(1)
  }
}

/**
 * The explorer remembers which folders were open, per workspace and across a restart.
 *
 * Expansion used to live in each DirNode. Switching workspaces unmounts the whole tree, so the
 * state went with it and coming back re-expanded everything from defaults — losing exactly the
 * arrangement you had set up in the project you were working in.
 *
 * Point RIGEE_SMOKE_MULTIREPO at a directory of folders; two of them become two workspaces.
 */
async function runExplorerSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const dir = process.env.RIGEE_SMOKE_MULTIREPO
  if (!dir) { console.error('[smoke:explorer] set RIGEE_SMOKE_MULTIREPO'); app.exit(1); return }
  const roots = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory()).map((e) => join(dir, e.name)).sort().slice(0, 2)
  if (roots.length < 2) { console.error('[smoke:explorer] need two folders'); app.exit(1); return }
  try {
    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store } = window.__rigee
        const trail = []
        const st = () => store.getState()
        const fail = (stage, extra) =>
          JSON.stringify(Object.assign({ ok: false, stage, trail }, extra || {}))

        for (let i = 0; i < 60; i++) { if (st().ready) break; await sleep(250) }
        const roots = ${JSON.stringify(roots)}
        roots.forEach((p, i) => store.getState().addWorkspace({
          id: 'ws-exp' + i, name: 'exp' + i, createdAt: Date.now(), lastOpenedAt: Date.now(),
          folders: [{ path: p, name: p.split('/').pop(), isGitRepo: true, repoRoot: p }]
        }))
        await sleep(1200)

        // Read where a PLUGIN's state lives, because the explorer is one: the shell no longer has
        // an \`expandedDirs\` of its own to look at.
        const EXPLORER = '${EXPLORER_PLUGIN_ID}'
        const expandedOf = (ws) =>
          ((st().pluginStateByWorkspace[ws] || {})[EXPLORER]?.expandedDirs ?? []).slice().sort()
        const setExpanded = (ws, paths) =>
          st().setPluginState(ws, EXPLORER, { expandedDirs: paths })

        // A first visit opens the roots.
        store.getState().setActiveWorkspace('ws-exp0')
        await sleep(1200)
        trail.push('ws-exp0 on arrival: ' + JSON.stringify(expandedOf('ws-exp0')))
        if (expandedOf('ws-exp0').length !== 1) return fail('roots-not-open-on-first-visit')

        // Collapse everything in A, so its state is distinctive and not just the default.
        setExpanded('ws-exp0', [])
        await sleep(400)
        const rowsCollapsed = document.querySelectorAll('.explorer__body .row').length
        trail.push('ws-exp0 rows while collapsed: ' + rowsCollapsed)

        // Visit B, which must get its own defaults rather than A's.
        store.getState().setActiveWorkspace('ws-exp1')
        await sleep(1200)
        trail.push('ws-exp1 on arrival: ' + JSON.stringify(expandedOf('ws-exp1')))
        if (expandedOf('ws-exp1').length !== 1) return fail('second-workspace-did-not-seed')

        // Back to A: still collapsed. This is the report.
        store.getState().setActiveWorkspace('ws-exp0')
        await sleep(1200)
        trail.push('ws-exp0 on return: ' + JSON.stringify(expandedOf('ws-exp0')))
        if (expandedOf('ws-exp0').length !== 0) {
          return fail('returning-to-a-workspace-reset-its-expansion', { got: expandedOf('ws-exp0') })
        }
        if (document.querySelectorAll('.explorer__body .row').length !== rowsCollapsed) {
          return fail('rendered-tree-does-not-match-remembered-state')
        }

        // The button is a toggle, not a one-way collapse.
        const btn = () => [...document.querySelectorAll('.section-header .icon-button')]
          .find(b => b.title === 'Collapse all folders' || b.title === 'Expand folders')
        trail.push('button now says: ' + btn().title)
        if (btn().title !== 'Expand folders') return fail('button-should-offer-expand-when-collapsed')
        btn().click()
        await sleep(600)
        trail.push('after expand: ' + JSON.stringify(expandedOf('ws-exp0')))
        if (expandedOf('ws-exp0').length === 0) return fail('expand-did-nothing')
        if (btn().title !== 'Collapse all folders') return fail('button-should-offer-collapse-when-open')
        btn().click()
        await sleep(600)
        if (expandedOf('ws-exp0').length !== 0) return fail('collapse-did-nothing')
        trail.push('toggle works both ways')

        // Source control's colours. Only with a fixture that says what to expect: name -> badge,
        // where a folder expects '•', the colour it takes from a change beneath it.
        const expect = ${process.env.RIGEE_SMOKE_EXPECT_DECOR ?? 'null'}
        if (expect) {
          setExpanded('ws-exp0', [roots[0], ...Object.keys(expect).filter(k => k.includes('/')).map(k => roots[0] + '/' + k.split('/')[0])])
          const seen = () => Object.fromEntries([...document.querySelectorAll('.explorer__body .row')]
            .filter(r => r.querySelector('.explorer__badge'))
            .map(r => [r.querySelector('.row__label').textContent, r.querySelector('.explorer__badge').textContent]))
          const want = Object.fromEntries(Object.entries(expect).map(([k, v]) => [k.split('/').pop(), v]))
          let got = {}
          for (let i = 0; i < 40; i++) {
            got = seen()
            if (JSON.stringify(Object.entries(got).sort()) === JSON.stringify(Object.entries(want).sort())) break
            await sleep(250)
          }
          trail.push('decorations: ' + JSON.stringify(got))
          if (JSON.stringify(Object.entries(got).sort()) !== JSON.stringify(Object.entries(want).sort())) {
            return fail('decorations-wrong', { got, want })
          }
          const clean = [...document.querySelectorAll('.explorer__body .row')]
            .find(r => r.querySelector('.row__label').textContent === 'clean.txt')
          if (!clean || clean.querySelector('.explorer__badge') || clean.querySelector('.row__label').style.color) {
            return fail('clean-file-decorated')
          }
        }

        // And it reaches disk, so a restart keeps it.
        setExpanded('ws-exp0', [roots[0]])
        await sleep(2000)
        return JSON.stringify({ ok: true, trail, expectOnDisk: roots[0] })
      })()`,
      true
    )) as string
    const info = JSON.parse(result) as { ok: boolean; trail?: string[]; expectOnDisk?: string }
    let persisted: string[] = []
    if (info.ok) {
      const file = join(app.getPath('userData'), 'workspaces.json')
      try {
        const doc = JSON.parse(readFileSync(file, 'utf8')) as {
          ui?: Record<string, { pluginState?: Record<string, { expandedDirs?: string[] }> }>
        }
        persisted = doc.ui?.['ws-exp0']?.pluginState?.[EXPLORER_PLUGIN_ID]?.expandedDirs ?? []
      } catch { /* reported below */ }
    }
    const ok = info.ok && persisted.length === 1 && persisted[0] === info.expectOnDisk
    console.log('[smoke:explorer]', JSON.stringify({ ...info, ok, persisted }))
    app.exit(ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:explorer] threw:', err)
    app.exit(1)
  }
}

/**
 * The explorer's file operations, VS Code's. The right-click menus of a file, a folder and a
 * workspace folder; a click opening a file and leaving the keyboard in the tree; Rename in place,
 * refused while the name is taken, with the file's tab following it and a renamed folder staying
 * open; New File and New Folder in a name box, a nested name making its folders; Copy and Paste
 * making `a copy.ts` and `a copy 2.ts`; Cut and Paste moving, the tab following; a drag inside the
 * tree moving, and refusing to drop a folder into itself; unsaved files refused a rename and a move;
 * Delete from the keyboard asking first, landing on the next row and closing the deleted file's
 * tab; several deleted at once; Copy Path and Copy Relative Path; the arrows and Shift; and files
 * from outside copied in, with a name already taken asked about and a folder dropped on a
 * workspace folder asked whether it should join the workspace instead.
 *
 * A drop from Finder cannot be made from a script — a synthetic drag carries no paths — so that
 * part is driven through the command a drop sends, and the drag itself only as far as the folder
 * lighting up under it. The questions are answered through `askProbe`, never on screen. Nothing
 * reaches the real Trash unless RIGEE_SMOKE_TRASH=1: the trash question is answered Cancel, and
 * what is deleted is deleted for good, inside the throwaway data directory.
 *
 * With RIGEE_SHOT_DIR set it photographs the name box refusing a name, a cut row, a folder lit up
 * under a drag and a selection with the keyboard's row outlined, which are reviewed by looking.
 */
async function runFileOpsSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const root = join(app.getPath('userData'), 'fileops')
  const repo = join(root, 'repo')
  const outside = join(root, 'outside')
  rmSync(root, { recursive: true, force: true })
  for (const dir of [join(repo, 'src'), join(repo, 'docs'), join(outside, 'dropped-dir')]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(repo, 'src', 'a.ts'), 'export const a = 1\n')
  writeFileSync(join(repo, 'src', 'b.ts'), 'export const b = 2\n')
  writeFileSync(join(repo, 'docs', 'readme.md'), '# readme\n')
  writeFileSync(join(repo, 'notes.txt'), 'hello\n')
  writeFileSync(join(outside, 'dropped.txt'), 'from outside\n')
  writeFileSync(join(outside, 'dropped-dir', 'inner.txt'), 'inner\n')

  const trail: string[] = []
  const asked: string[] = []
  /** The button to press for each question, in order. A question nobody planned for is cancelled. */
  const answers: string[] = []
  askProbe.answer = (options) => {
    asked.push(options.message)
    const want = answers.shift()
    const index = want === undefined ? -1 : (options.buttons ?? []).indexOf(want)
    return index >= 0 ? index : (options.cancelId ?? 0)
  }
  // Copy Path writes the user's clipboard. Put it back.
  const savedClipboard = await clipboard.readText()
  const finish = async (ok: boolean, stage: string, extra?: unknown): Promise<void> => {
    askProbe.answer = null
    await clipboard.writeText(savedClipboard)
    console.log('[smoke:fileops]', JSON.stringify({ ok, stage, trail, asked, ...(extra === undefined ? {} : { extra }) }))
    app.exit(ok ? 0 : 1)
  }
  const at = (...parts: string[]): string => join(repo, ...parts)
  /** The disk's word for it, rather than the tree's. */
  const onDisk = async (path: string, present: boolean, ms = 4000): Promise<boolean> => {
    for (let waited = 0; waited < ms && existsSync(path) !== present; waited += 100) {
      await new Promise((r) => setTimeout(r, 100))
    }
    return existsSync(path) === present
  }
  /** With RIGEE_SHOT_DIR set, a PNG of the window now, for reviewing by eye what a check cannot judge. */
  const shoot = async (name: string): Promise<void> => {
    const dir = process.env.RIGEE_SHOT_DIR
    if (!dir) return
    // Past the rows' background transition, or a row just selected is photographed half lit.
    await new Promise((r) => setTimeout(r, 300))
    writeFileSync(join(dir, `${name}.png`), (await wc.capturePage()).toPNG())
    trail.push(`photographed ${name}`)
  }
  const mac = process.platform === 'darwin'
  type Outcome = { ok: boolean; stage?: string } & Record<string, unknown>
  const stage = async (code: string): Promise<Outcome> =>
    (await wc.executeJavaScript(`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms))
      const { store, menus } = window.__rigee
      const mac = ${mac}
      const p = ${JSON.stringify({
        repo,
        notes: at('notes.txt'),
        renamed: at('renamed.txt'),
        src: at('src'),
        docs: at('docs'),
        a: at('src', 'a.ts'),
        b: at('src', 'b.ts'),
        c: at('src', 'c.ts'),
        aCopy: at('src', 'a copy.ts'),
        aCopy2: at('src', 'a copy 2.ts'),
        lib: at('src', 'lib'),
        library: at('src', 'library'),
        deep: at('src', 'library', 'deep'),
        libDeep: at('src', 'lib', 'deep'),
        readme: at('docs', 'readme.md'),
        movedReadme: at('src', 'readme.md'),
        draggedB: at('docs', 'b.ts'),
        dropped: join(outside, 'dropped.txt'),
        droppedDir: join(outside, 'dropped-dir')
      })}
      const fail = (stage, extra) => Object.assign({ ok: false, stage }, extra || {})
      // React renders what a key or a click changed in a microtask, not before dispatchEvent returns.
      const settle = () => sleep(30)
      const until = async (test, ms = 6000) => {
        for (let waited = 0; waited < ms; waited += 50) { const v = test(); if (v) return v; await sleep(50) }
        return null
      }
      const body = () => document.querySelector('.explorer__body')
      const row = (path) => [...document.querySelectorAll('.explorer__body [data-path]')].find(el => el.dataset.path === path) || null
      const rows = () => [...document.querySelectorAll('.explorer__body [data-path]')].map(el => el.dataset.path)
      const key = (init, target) => {
        const e = new KeyboardEvent('keydown', Object.assign({ bubbles: true, cancelable: true }, init))
        ;(target || body()).dispatchEvent(e)
        return e.defaultPrevented
      }
      // The platform's command key: Cmd on a Mac, Ctrl elsewhere.
      const cmd = (k, extra) => key(Object.assign({ key: k, code: 'Key' + k.toUpperCase() }, mac ? { metaKey: true } : { ctrlKey: true }, extra || {}))
      const enter = (target) => key({ key: 'Enter', code: 'Enter' }, target)
      const rename = () => key(mac ? { key: 'Enter', code: 'Enter' } : { key: 'F2', code: 'F2' })
      const trash = () => key(mac ? { key: 'Backspace', code: 'Backspace' } : { key: 'Delete', code: 'Delete' })
      const destroy = () => key(mac ? { key: 'Backspace', code: 'Backspace', metaKey: true, altKey: true } : { key: 'Delete', code: 'Delete', shiftKey: true })
      // A click gives the tree the keyboard first, as the mousedown before a real one does.
      const click = (el, init) => { body().focus(); el.dispatchEvent(new MouseEvent('click', Object.assign({ bubbles: true, cancelable: true }, init || {}))) }
      const menu = async (el, pick) => {
        let offered = null
        menus.answer = (items) => { offered = items; return pick }
        el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        await until(() => offered)
        menus.answer = null
        return offered
      }
      const type = (el, value) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value)
        el.dispatchEvent(new Event('input', { bubbles: true }))
      }
      const box = () => document.querySelector('.explorer__input')
      const problem = () => document.querySelector('.explorer__problem')?.textContent ?? null
      const selected = () => [...document.querySelectorAll('.explorer__row--selected')].map(el => el.dataset.path)
      const focusedRow = () => document.querySelector('.explorer__row--focused')?.dataset.path ?? null
      const tabs = () => Object.values(store.getState().rowsByWorkspace).flatMap(r => r.groups.flatMap(g => g.tabs)).filter(t => t.kind === 'editor')
      const tabOf = (path) => tabs().find(t => t.filePath === path) || null
      const drag = (from, over, init) => {
        const dataTransfer = new DataTransfer()
        const fire = (el, type) => {
          const e = new DragEvent(type, Object.assign({ bubbles: true, cancelable: true, dataTransfer }, init || {}))
          el.dispatchEvent(e)
          return e.defaultPrevented
        }
        fire(from, 'dragstart')
        const accepted = fire(over, 'dragover')
        return { accepted, drop: () => fire(over, 'drop'), cancel: () => fire(body(), 'dragend') }
      }
      ${code}
    })()`, true)) as Outcome

  try {
    // --- the workspace ------------------------------------------------------------------
    const ready = await stage(`
      if (!(await until(() => store.getState().ready, 15000))) return fail('never-ready')
      store.getState().addWorkspace({
        id: 'ws-fileops', name: 'fileops', createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: [{ path: p.repo, name: 'repo', isGitRepo: false, repoRoot: null }]
      })
      store.getState().setActiveWorkspace('ws-fileops')
      return (await until(() => row(p.notes))) ? { ok: true } : fail('the-tree-never-showed-the-repo')`)
    if (!ready.ok) return finish(false, ready.stage ?? 'workspace')

    // --- the menus ----------------------------------------------------------------------
    const offered = await stage(`
      const labels = (items) => items.map(i => i.kind === 'separator' ? '—'
        : i.label + (i.accelerator ? ' [' + i.accelerator + ']' : '') + (i.enabled === false ? ' (off)' : ''))
      return { ok: true,
        file: labels(await menu(row(p.notes), null)),
        folder: labels(await menu(row(p.src), null)),
        root: labels(await menu(row(p.repo), null)) }`)
    const file = (offered.file ?? []) as string[]
    const folder = (offered.folder ?? []) as string[]
    const top = (offered.root ?? []) as string[]
    trail.push(`a file's menu: ${file.join(' | ')}`)
    trail.push(`a folder's menu starts: ${folder.slice(0, 3).join(' | ')}; a workspace folder's: ${top.join(' | ')}`)
    const has = (menu: string[], label: string): boolean => menu.some((l) => l.startsWith(label))
    for (const label of ['Reveal in', 'Open in Terminal Tab', 'Open in Terminal Split', 'Cut [CmdOrCtrl+X]', 'Copy [CmdOrCtrl+C]', 'Paste [CmdOrCtrl+V] (off)', 'Copy Path', 'Copy Relative Path', 'Rename…', 'Delete [']) {
      if (!has(file, label)) return finish(false, 'file-menu-lacks', label)
    }
    if (has(file, 'New File')) return finish(false, 'file-menu-offers-new-file')
    if (folder[0] !== 'New File…' || folder[1] !== 'New Folder…') return finish(false, 'folder-menu-does-not-start-with-new', folder)
    if (!has(top, 'New File…') || !has(top, 'Paste') || !has(top, 'Copy Path')) return finish(false, 'workspace-folder-menu-lacks-its-items', top)
    if (['Cut', 'Rename…', 'Delete', 'Copy Relative Path'].some((label) => has(top, label))) return finish(false, 'workspace-folder-can-be-cut-renamed-or-deleted', top)
    if (!has(top, 'Remove Folder from Workspace')) return finish(false, 'workspace-folder-cannot-be-removed-from-the-workspace', top)
    if (has(file, 'Remove Folder') || has(folder, 'Remove Folder')) return finish(false, 'more-than-a-workspace-folder-offers-remove', { file, folder })

    // --- a click opens a file and leaves the keyboard here ---------------------------------
    const clicked = await stage(`
      click(row(p.notes))
      if (!(await until(() => tabOf(p.notes)))) return fail('a-click-opened-no-tab')
      if (!(await until(() => document.querySelector('.monaco-editor'), 15000))) return fail('the-editor-never-came-up')
      await sleep(600)
      if (document.activeElement !== body()) return fail('the-editor-took-the-keyboard-from-the-tree', { focused: document.activeElement?.className })
      return selected().join() === p.notes ? { ok: true } : fail('the-clicked-row-is-not-selected', { selected: selected() })`)
    if (!clicked.ok) return finish(false, clicked.stage ?? 'click', clicked)
    trail.push('a click opened notes.txt in the editor and left the keyboard in the tree')

    // --- Rename -----------------------------------------------------------------------------
    const renaming = await stage(`
      rename()
      const input = await until(box)
      if (!input) return fail('no-name-box')
      if (document.activeElement !== input) return fail('the-name-box-does-not-have-the-keyboard')
      const picked = [input.selectionStart, input.selectionEnd].join('-')
      type(input, 'src')
      await settle()
      const refused = problem()
      enter(input)
      await sleep(300)
      return box() ? { ok: true, picked, refused } : fail('enter-on-a-taken-name-closed-the-box')`)
    if (!renaming.ok) return finish(false, renaming.stage ?? 'rename', renaming)
    await shoot('fileops-name-refused')
    const renamed = await stage(`
      type(box(), 'renamed.txt')
      enter(box())
      if (!(await until(() => !box() && row(p.renamed)))) return fail('the-renamed-row-never-appeared', { problem: problem() })
      const tab = tabOf(p.renamed)
      if (!tab || tab.title !== 'renamed.txt' || tabOf(p.notes)) return fail('the-tab-did-not-follow-the-rename', { tabs: tabs().map(t => t.filePath) })
      if (document.activeElement !== body()) return fail('the-keyboard-did-not-come-back-to-the-tree')
      return { ok: true, picked: ${JSON.stringify(renaming.picked)}, refused: ${JSON.stringify(renaming.refused)} }`)
    if (!renamed.ok) return finish(false, renamed.stage ?? 'rename', renamed)
    if (renamed.picked !== '0-5') return finish(false, 'rename-did-not-select-the-name-without-its-extension', renamed.picked)
    if (!String(renamed.refused).includes('already exists')) return finish(false, 'a-taken-name-was-not-refused', renamed.refused)
    if (!(await onDisk(at('notes.txt'), false)) || !(await onDisk(at('renamed.txt'), true))) return finish(false, 'rename-did-not-reach-the-disk')
    trail.push(`Rename picked the name up to its extension, refused "src" (${renamed.refused}), and the tab followed renamed.txt`)

    // --- New File, New Folder ---------------------------------------------------------------
    const made = await stage(`
      await menu(row(p.src), 'new-file')
      const input = await until(box)
      if (!input) return fail('no-new-file-box')
      // The folder has just opened; what is taken in it is known once its listing is in.
      if (!(await until(() => row(p.a)))) return fail('src-never-listed')
      type(input, 'a.ts')
      await settle()
      const refused = problem()
      type(input, 'c.ts')
      enter(input)
      if (!(await until(() => row(p.c)))) return fail('the-new-file-never-appeared', { problem: problem() })
      if (!(await until(() => tabOf(p.c)))) return fail('the-new-file-did-not-open')
      if (selected().join() !== p.c) return fail('the-new-file-is-not-selected', { selected: selected() })
      // The header's New Folder lands in the folder of the row the keyboard is on.
      body().focus()
      document.querySelector('.section-header button[title="New Folder…"]').click()
      const folderBox = await until(box)
      if (!folderBox) return fail('no-new-folder-box')
      type(folderBox, 'lib/deep')
      enter(folderBox)
      if (!(await until(() => row(p.libDeep)))) return fail('the-nested-folder-is-not-in-sight', { rows: rows() })
      // A folder renamed while open stays open under its new name.
      await menu(row(p.lib), 'rename')
      const libBox = await until(box)
      if (!libBox) return fail('no-folder-rename-box')
      type(libBox, 'library')
      enter(libBox)
      if (!(await until(() => row(p.deep)))) return fail('the-renamed-folder-did-not-stay-open', { rows: rows() })
      return { ok: true, refused }`)
    if (!made.ok) return finish(false, made.stage ?? 'new', made)
    if (!String(made.refused).includes('already exists')) return finish(false, 'new-file-took-a-taken-name', made.refused)
    if (!(await onDisk(at('src', 'c.ts'), true)) || !statSync(at('src', 'library', 'deep')).isDirectory()) return finish(false, 'new-entries-not-on-disk')
    trail.push('New File refused a.ts and made c.ts, opened; New Folder made lib/deep from the header; lib renamed to library stayed open')

    // --- Copy and Paste, Cut and Paste ------------------------------------------------------
    const pasted = await stage(`
      click(row(p.a))
      cmd('c')
      cmd('v')
      if (!(await until(() => row(p.aCopy) && selected().join() === p.aCopy))) return fail('paste-made-no-copy', { rows: rows() })
      cmd('v')
      if (!(await until(() => row(p.aCopy2)))) return fail('a-second-paste-made-no-second-copy', { rows: rows() })
      click(row(p.docs))
      if (!(await until(() => row(p.readme)))) return fail('docs-did-not-open')
      click(row(p.readme))
      await until(() => tabOf(p.readme))
      cmd('x')
      await settle()
      if (!row(p.readme).classList.contains('explorer__row--cut')) return fail('a-cut-row-is-not-faded')
      return { ok: true }`)
    if (!pasted.ok) return finish(false, pasted.stage ?? 'paste', pasted)
    await shoot('fileops-cut')
    const moved = await stage(`
      click(row(p.b))
      cmd('v')
      if (!(await until(() => row(p.movedReadme) && !row(p.readme)))) return fail('cut-and-paste-moved-nothing', { rows: rows() })
      if (document.querySelector('.explorer__row--cut')) return fail('the-cut-outlived-its-paste')
      if (!tabOf(p.movedReadme) || tabOf(p.readme)) return fail('the-tab-did-not-follow-the-move', { tabs: tabs().map(t => t.filePath) })
      return { ok: true }`)
    if (!moved.ok) return finish(false, moved.stage ?? 'move', moved)
    if (!(await onDisk(at('src', 'a copy.ts'), true)) || !(await onDisk(at('src', 'a copy 2.ts'), true))) return finish(false, 'copies-not-on-disk')
    if (!(await onDisk(at('docs', 'readme.md'), false)) || !(await onDisk(at('src', 'readme.md'), true))) return finish(false, 'move-not-on-disk')
    trail.push('Copy and Paste made "a copy.ts" then "a copy 2.ts"; Cut faded readme.md and Paste moved it into src, its tab following')

    // --- dragging inside the tree ------------------------------------------------------------
    const dragged = await stage(`
      const intoItself = drag(row(p.src), row(p.library))
      intoItself.cancel()
      if (intoItself.accepted) return fail('a-folder-would-drop-into-itself')
      const nowhere = drag(row(p.a), row(p.src))
      nowhere.cancel()
      if (nowhere.accepted) return fail('a-move-into-its-own-folder-was-offered')
      const copyHere = drag(row(p.a), row(p.src), mac ? { altKey: true } : { ctrlKey: true })
      copyHere.cancel()
      if (!copyHere.accepted) return fail('a-copy-into-its-own-folder-was-refused')
      const move = drag(row(p.b), row(p.docs))
      await settle()
      if (!move.accepted || !row(p.docs).classList.contains('explorer__row--drop')) return fail('a-drag-onto-a-folder-was-not-offered-or-not-lit', move)
      window.__fileopsDrag = move
      return { ok: true }`)
    if (!dragged.ok) return finish(false, dragged.stage ?? 'drag', dragged)
    await shoot('fileops-drop')
    const dropped = await stage(`
      window.__fileopsDrag.drop()
      if (!(await until(() => row(p.draggedB) && !row(p.b)))) return fail('the-drop-moved-nothing', { rows: rows() })
      if (document.querySelector('.explorer__row--drop')) return fail('the-drop-left-the-folder-lit')
      return { ok: true }`)
    if (!dropped.ok) return finish(false, dropped.stage ?? 'drop', dropped)
    if (!(await onDisk(at('docs', 'b.ts'), true)) || !(await onDisk(at('src', 'b.ts'), false))) return finish(false, 'drag-not-on-disk')
    trail.push('a drag moved b.ts into docs; a folder into itself and a move into its own folder were refused, a copy there offered')

    // --- unsaved changes ----------------------------------------------------------------------
    answers.push('OK')
    const unsaved = await stage(`
      store.setState({ dirtyFiles: { [p.a]: true } })
      click(row(p.a))
      rename()
      const input = await until(box)
      if (!input) return fail('no-name-box')
      type(input, 'z.ts')
      enter(input)
      const refused = await until(() => problem())
      key({ key: 'Escape', code: 'Escape' }, box())
      cmd('x')
      click(row(p.draggedB))
      cmd('v')
      await sleep(600)
      const stayed = !!row(p.a)
      key({ key: 'Escape', code: 'Escape' })
      store.setState({ dirtyFiles: {} })
      await settle()
      return { ok: true, refused, stayed, faded: !!document.querySelector('.explorer__row--cut') }`)
    if (!String(unsaved.refused).includes('unsaved changes')) return finish(false, 'an-unsaved-file-was-renamed', unsaved)
    if (!unsaved.stayed || !asked.some((q) => q.includes('has unsaved changes'))) return finish(false, 'an-unsaved-file-was-moved', unsaved)
    if (unsaved.faded) return finish(false, 'escape-did-not-drop-the-cut')
    if (!existsSync(at('src', 'a.ts'))) return finish(false, 'the-unsaved-file-left-its-folder')
    trail.push(`an unsaved a.ts was refused a rename (${unsaved.refused}) and a move; Escape let go of the cut`)

    // --- Delete -----------------------------------------------------------------------------------
    answers.push('Cancel')
    const kept = await stage(`
      click(row(p.aCopy2))
      if (!trash()) return fail('delete-was-not-the-trees')
      await sleep(400)
      return row(p.aCopy2) ? { ok: true } : fail('cancel-deleted-it-anyway')`)
    if (!kept.ok) return finish(false, kept.stage ?? 'cancel', kept)
    if (!asked.some((q) => q === 'Are you sure you want to delete “a copy 2.ts”?')) return finish(false, 'delete-did-not-ask', asked)
    if (!existsSync(at('src', 'a copy 2.ts'))) return finish(false, 'cancel-deleted-it-anyway')

    answers.push('Delete')
    const gone = await stage(`
      const order = rows()
      const next = order[order.indexOf(p.aCopy2) + 1]
      destroy()
      if (!(await until(() => !row(p.aCopy2)))) return fail('permanent-delete-left-the-row')
      return (await until(() => focusedRow() === next)) ? { ok: true, next } : fail('the-keyboard-did-not-land-on-the-next-row', { focused: focusedRow(), next })`)
    if (!gone.ok) return finish(false, gone.stage ?? 'delete', gone)
    if (!asked.some((q) => q.startsWith('Are you sure you want to permanently delete “a copy 2.ts”'))) return finish(false, 'permanent-delete-did-not-ask', asked)
    if (!(await onDisk(at('src', 'a copy 2.ts'), false))) return finish(false, 'permanent-delete-not-on-disk')

    answers.push('Delete', 'Delete')
    const closed = await stage(`
      row(p.draggedB).dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      if (!(await until(() => tabOf(p.draggedB)))) return fail('a-double-click-opened-nothing')
      click(row(p.draggedB))
      destroy()
      if (!(await until(() => !row(p.draggedB) && !tabOf(p.draggedB)))) return fail('the-deleted-files-tab-stayed', { tabs: tabs().map(t => t.filePath) })
      click(row(p.aCopy))
      click(row(p.c), mac ? { metaKey: true } : { ctrlKey: true })
      await settle()
      if (selected().length !== 2) return fail('cmd-click-did-not-add-to-the-selection', { selected: selected() })
      destroy()
      if (!(await until(() => !row(p.aCopy) && !row(p.c)))) return fail('deleting-two-left-one', { rows: rows() })
      return tabOf(p.c) ? fail('the-tab-of-one-of-the-two-stayed') : { ok: true }`)
    if (!closed.ok) return finish(false, closed.stage ?? 'delete-open', closed)
    if (!asked.some((q) => q.includes('these 2 items'))) return finish(false, 'deleting-two-did-not-say-so', asked)
    if (!(await onDisk(at('docs', 'b.ts'), false)) || !(await onDisk(at('src', 'c.ts'), false))) return finish(false, 'deletions-not-on-disk')
    trail.push('Delete asked, kept the file on Cancel, deleted it for good on Delete and moved to the next row; a deleted open file lost its tab; two went at once')

    if (process.env.RIGEE_SMOKE_TRASH === '1') {
      writeFileSync(at('src', 'rigee-smoke-trash.txt'), 'to the Trash\n')
      answers.push(process.platform === 'win32' ? 'Move to Recycle Bin' : 'Move to Trash')
      const trashed = await stage(`
        const path = ${JSON.stringify(at('src', 'rigee-smoke-trash.txt'))}
        if (!(await until(() => row(path)))) return fail('the-file-for-the-trash-never-appeared')
        click(row(path))
        trash()
        return (await until(() => !row(path))) ? { ok: true } : fail('the-trashed-row-stayed')`)
      if (!trashed.ok || !(await onDisk(at('src', 'rigee-smoke-trash.txt'), false))) return finish(false, trashed.stage ?? 'trash')
      trail.push('a file went to the real Trash')
    }

    // --- Copy Path, Copy Relative Path ------------------------------------------------------------
    await stage(`await menu(row(p.a), 'copy-path'); await sleep(300); return { ok: true }`)
    const copiedPath = await clipboard.readText()
    await stage(`await menu(row(p.a), 'copy-relative-path'); await sleep(300); return { ok: true }`)
    const copiedRelative = await clipboard.readText()
    if (copiedPath !== at('src', 'a.ts') || copiedRelative !== join('src', 'a.ts')) {
      return finish(false, 'copy-path-copied-the-wrong-thing', { copiedPath, copiedRelative })
    }
    trail.push(`Copy Path gave ${copiedPath}, Copy Relative Path ${copiedRelative}`)

    // --- the arrows -------------------------------------------------------------------------------
    const walked = await stage(`
      click(row(p.a))
      const order = rows()
      const i = order.indexOf(p.a)
      key({ key: 'ArrowDown', code: 'ArrowDown' })
      await settle()
      if (focusedRow() !== order[i + 1]) return fail('arrow-down-did-not-move', { focused: focusedRow() })
      key({ key: 'ArrowUp', code: 'ArrowUp', shiftKey: true })
      key({ key: 'ArrowUp', code: 'ArrowUp', shiftKey: true })
      await settle()
      if (selected().length !== 3 || focusedRow() !== order[i - 1]) return fail('shift-arrows-did-not-extend', { selected: selected(), focused: focusedRow() })
      return { ok: true, count: order.length }`)
    if (!walked.ok) return finish(false, walked.stage ?? 'arrows', walked)
    await shoot('fileops-selection')
    const everything = await stage(`
      const order = rows()
      cmd('a')
      await settle()
      if (selected().length !== order.length) return fail('select-all-missed-rows')
      key({ key: 'Escape', code: 'Escape' })
      await settle()
      return selected().length === 1 ? { ok: true } : fail('escape-did-not-narrow-the-selection')`)
    if (!everything.ok) return finish(false, everything.stage ?? 'select-all', everything)
    trail.push('the arrows walked the rows, Shift extended the selection, Cmd+A took everything and Escape let go of it')

    // --- from outside -------------------------------------------------------------------------------
    // The drag, as far as a script can take it: a file from outside lights up the folder under it.
    const lit = await stage(`
      const dataTransfer = new DataTransfer()
      dataTransfer.items.add(new File(['x'], 'from-finder.txt'))
      const e = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer })
      row(p.a).dispatchEvent(e)
      await settle()
      const lit = row(p.src).classList.contains('explorer__row--drop') && row(p.a).classList.contains('explorer__row--drop')
      return { ok: e.defaultPrevented && lit, accepted: e.defaultPrevented, lit }`)
    if (!lit.ok) return finish(false, 'a-file-from-outside-was-not-offered-a-folder', lit)
    await shoot('fileops-drop-from-outside')
    await stage(`
      body().dispatchEvent(new DragEvent('dragleave', { bubbles: true, cancelable: true }))
      await settle()
      return document.querySelector('.explorer__row--drop') ? fail('leaving-left-the-folder-lit') : { ok: true }`)
    const invoke = async (payload: unknown): Promise<Outcome> =>
      stage(`return { ok: true, result: await window.rigee.invoke('plugin:invoke', { command: 'explorer:transfer', payload: ${JSON.stringify(payload)} }) }`)
    await invoke({ sources: [join(outside, 'dropped.txt')], target: at('src'), mode: 'copy', external: true })
    if (!(await onDisk(at('src', 'dropped.txt'), true))) return finish(false, 'a-file-from-outside-was-not-copied')
    answers.push('Cancel')
    const clash = await invoke({ sources: [join(outside, 'dropped.txt')], target: at('src'), mode: 'copy', external: true })
    if (!asked.some((q) => q === '“dropped.txt” already exists in “src”. Replace it?')) return finish(false, 'a-taken-name-from-outside-was-not-asked-about', asked)
    if ((clash.result as { done: unknown[] }).done.length !== 0) return finish(false, 'cancel-copied-it-anyway')
    answers.push('Copy Folder')
    await invoke({ sources: [join(outside, 'dropped-dir')], target: repo, mode: 'copy', external: true, intoRoot: true })
    if (!(await onDisk(at('dropped-dir', 'inner.txt'), true))) return finish(false, 'copy-folder-did-not-copy-it')
    answers.push('Add Folder to Workspace')
    const joined = await invoke({ sources: [join(outside, 'dropped-dir')], target: repo, mode: 'copy', external: true, intoRoot: true })
    const add = (joined.result as { addToWorkspace?: string[] }).addToWorkspace
    if (add?.[0] !== join(outside, 'dropped-dir')) return finish(false, 'add-to-workspace-was-not-the-answer', joined)
    if (!asked.some((q) => q === 'Add “dropped-dir” to the workspace, or copy it into “repo”?')) return finish(false, 'a-folder-on-a-workspace-folder-was-not-asked-about', asked)
    trail.push('from outside: a drag lit the folder under it; a file was copied in, a taken name asked about, and a folder on a workspace folder offered Add or Copy')

    return finish(true, 'done')
  } catch (err) {
    console.error('[smoke:fileops] threw:', err)
    return finish(false, 'threw', String(err))
  }
}

/**
 * Both side panels stay inside the window once they are full, and the explorer collapses.
 *
 * Written while chasing "source control has no scrollbar". It turned out both panels always did
 * scroll — the thumb was 8% white and simply invisible — so what this guards is the surrounding
 * claim rather than the one reported: that the panes remain clipped to the window and that their
 * scroll containers really are scroll containers. Worth keeping, because a short list looks
 * correct under any layout and only a full one can tell the difference. Hence RIGEE_SMOKE_REPO.
 *
 * Note it asserts on the CONTAINERS, not the rows. Rows below the fold legitimately have bottoms
 * past the window — that is what scrolling is — and an assertion on row geometry would only hold
 * while the panel was broken.
 */
async function runScrollSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const repo = process.env.RIGEE_SMOKE_REPO
  if (!repo) { console.error('[smoke:scroll] set RIGEE_SMOKE_REPO'); app.exit(1); return }
  try {
    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store } = window.__rigee
        const trail = []
        const fail = (stage, extra) =>
          JSON.stringify(Object.assign({ ok: false, stage, trail }, extra || {}))

        for (let i = 0; i < 60; i++) {
          if (store.getState().ready) break
          await sleep(250)
        }
        store.getState().addWorkspace({
          id: 'ws-scroll', name: 'scroll', createdAt: Date.now(), lastOpenedAt: Date.now(),
          folders: [{ path: ${JSON.stringify(repo)}, name: 'scroll',
                      isGitRepo: true, repoRoot: ${JSON.stringify(repo)} }]
        })
        // Long enough for the status read and the explorer's first directory listing.
        await sleep(4000)

        const bottom = (el) => Math.round(el.getBoundingClientRect().bottom)
        const lastRowBottom = (root) => {
          const rows = [...root.querySelectorAll('.row')]
          return rows.length ? bottom(rows[rows.length - 1]) : 0
        }
        const panes = document.querySelectorAll('.pane')
        const [left, right] = [panes[0], panes[1]]
        const shell = document.querySelector('.shell')
        const limit = bottom(shell)

        // Positional, and only correct while the editor groups stay .group. A group matched here
        // would be measured as the source control panel, and every assertion below would be
        // reporting on the centre of the window instead.
        if (!right || right.querySelector('.tabstrip')) return fail('an-editor-group-matched-.pane')

        trail.push('window bottom: ' + limit)
        // Kept as measurements: on the broken layout the PANE bottoms matched these, which is
        // how the bug was identified in the first place.
        trail.push('explorer last row bottom: ' + lastRowBottom(left) + ' (pane ' + bottom(left) + ')')
        trail.push('scm last row bottom: ' + lastRowBottom(right) + ' (pane ' + bottom(right) + ')')

        // Find whatever element actually contains the rows, old shape or new.
        const containerOf = (root) => {
          const rows = [...root.querySelectorAll('.row')]
          if (!rows.length) return null
          let el = rows[rows.length - 1].parentElement
          while (el && el !== root) {
            const st = getComputedStyle(el)
            if (st.overflowY === 'auto' || st.overflowY === 'scroll') return el
            el = el.parentElement
          }
          return null
        }
        const scm = containerOf(right)
        const exp = containerOf(left)
        trail.push('scm container: ' + (scm ? scm.className || scm.tagName : 'NONE — nothing clips the list'))
        trail.push('exp container: ' + (exp ? exp.className || exp.tagName : 'NONE — nothing clips the list'))
        if (!scm) return fail('source-control-has-no-scroll-container')
        if (!exp) return fail('explorer-has-no-scroll-container')
        trail.push('scm rows ' + scm.querySelectorAll('.row').length +
          ', scrollHeight/clientHeight ' + scm.scrollHeight + '/' + scm.clientHeight)
        trail.push('explorer rows ' + exp.querySelectorAll('.row').length +
          ', scrollHeight/clientHeight ' + exp.scrollHeight + '/' + exp.clientHeight)

        // A fixture that does not overflow would make every assertion below vacuous.
        if (scm.scrollHeight <= scm.clientHeight + 2) return fail('scm-fixture-too-small')
        if (exp.scrollHeight <= exp.clientHeight + 2) return fail('explorer-fixture-too-small')

        if (getComputedStyle(scm).overflowY !== 'auto') return fail('scm-does-not-scroll')
        if (getComputedStyle(exp).overflowY !== 'auto') return fail('explorer-does-not-scroll')
        // The panes and their scroll containers must fit. Individual ROWS legitimately extend
        // past the fold once scrolling works — that is what a scroll container is — so asserting
        // on row geometry would only be correct while the bug was present.
        if (bottom(left) > limit + 2) return fail('left-pane-runs-past-the-window')
        if (bottom(right) > limit + 2) return fail('right-pane-runs-past-the-window')
        if (bottom(exp) > limit + 2) return fail('explorer-body-runs-past-the-window')
        if (bottom(scm) > limit + 2) return fail('scm-body-runs-past-the-window')

        // Collapse all closes the roots and everything under them.
        const before = exp.querySelectorAll('.row').length
        const btn = [...document.querySelectorAll('.section-header .icon-button')]
          .find(b => b.title === 'Collapse all folders')
        if (!btn) return fail('no-collapse-all-button')
        btn.click()
        await sleep(400)
        const after = exp.querySelectorAll('.row').length
        trail.push('explorer rows before/after collapse: ' + before + '/' + after)
        if (after !== 1) return fail('collapse-all-should-leave-only-the-root', { before, after })

        return JSON.stringify({ ok: true, trail })
      })()`,
      true
    )) as string
    console.log('[smoke:scroll]', result)
    app.exit(JSON.parse(result).ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:scroll] threw:', err)
    app.exit(1)
  }
}

/**
 * End-to-end check that Scratch stays reachable once real workspaces exist.
 *
 * Scratch is the workspace with no folders — somewhere to open a terminal and decide the directory
 * yourself — so being able to get back to it after opening a project is the whole point of it.
 */
async function runScratchSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  try {
    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, newTerminalTab } = window.__rigee
        const trail = []
        const st = () => store.getState()

        for (let i = 0; i < 60; i++) {
          if (st().ready && st().workspaces.some(w => w.id === '__scratch__')) break
          await sleep(250)
        }
        const fail = (stage, extra) =>
          JSON.stringify(Object.assign({ ok: false, stage, trail }, extra || {}))

        const editorTab = (id) => ({ id, kind: 'editor', title: id, pinned: false,
          filePath: '/' + id + '.ts', repoId: null, readOnly: false })
        const tabsOf = (ws) => {
          const row = st().rowsByWorkspace[ws]
          return row ? row.groups.reduce((all, g) => all.concat(g.tabs), []) : []
        }
        // EVERY strip, joined. One group's strip would answer "what is in the left column", and a
        // tab that opened in another column would read as the centre not having changed at all.
        const stripText = () =>
          [...document.querySelectorAll('.tabstrip')].map(s => s.textContent || '').join(' | ')

        trail.push('workspaces at boot: ' + st().workspaces.map(w => w.id).join(','))
        if (!st().workspaces.some(w => w.id === '__scratch__')) return fail('no-scratch-at-boot')

        // Open a real workspace, the way picking a folder would.
        store.getState().addWorkspace({
          id: 'ws-probe', name: 'probe', folders: [{ path: '/tmp', name: 'tmp', isGitRepo: false, repoRoot: null }],
          createdAt: Date.now(), lastOpenedAt: Date.now()
        })
        await sleep(400)
        trail.push('after addWorkspace active=' + st().activeWorkspaceId)
        trail.push('workspaces now: ' + st().workspaces.map(w => w.id).join(','))

        const rows = [...document.querySelectorAll('.row--clickable')]
        trail.push('sidebar rows: ' + rows.map(r => (r.querySelector('.row__label')||{}).textContent).join(' | '))
        const scratchRow = rows.find(r => ((r.querySelector('.row__label')||{}).textContent || '') === 'Scratch')
        if (!scratchRow) return fail('scratch-row-not-rendered')

        scratchRow.click()
        await sleep(500)
        trail.push('after clicking Scratch active=' + st().activeWorkspaceId)
        if (st().activeWorkspaceId !== '__scratch__') return fail('click-did-not-switch')

        trail.push('row marked selected: ' + scratchRow.className.includes('row--selected'))
        trail.push('centre shows: ' + JSON.stringify(stripText().slice(0, 40)))

        // And a terminal must actually open there.
        store.getState().openTab('__scratch__', newTerminalTab())
        await sleep(1500)
        trail.push('scratch tabs: ' + tabsOf('__scratch__').length)
        const panes = document.querySelectorAll('.term__pane').length
        trail.push('rendered terminal panes: ' + panes)
        if (panes < 1) return fail('no-terminal-in-scratch')

        // Switching workspaces must actually change what the centre shows. Asserted on the
        // rendered tab strip rather than on store state, because "the middle does not change"
        // is a claim about pixels, not about a variable.
        store.getState().setActiveWorkspace('ws-probe')
        store.getState().openTab('ws-probe', editorTab('probe-only-file'))
        await sleep(600)
        const onProbe = stripText()
        scratchRow.click()
        await sleep(600)
        const onScratch = stripText()
        trail.push('tabstrip on ws-probe: ' + JSON.stringify(onProbe.slice(0, 50)))
        trail.push('tabstrip on scratch:  ' + JSON.stringify(onScratch.slice(0, 50)))
        if (onProbe === onScratch) return fail('centre-did-not-change-between-workspaces')
        if (!onProbe.includes('probe-only-file')) return fail('other-workspace-tabs-not-shown')
        if (onScratch.includes('probe-only-file')) return fail('scratch-shows-other-workspace-tabs')

        // The case where "nothing happened" would be literally true: a browser tab in the other
        // workspace is a native view composited OVER the whole page, so if leaving the workspace
        // does not hide it the screen simply does not change.
        store.getState().setActiveWorkspace('ws-probe')
        store.getState().openTab('ws-probe', {
          id: 'scratch-probe-browser', kind: 'custom', viewType: 'browser.page',
          title: 'probe', pinned: false, state: { url: 'about:blank' }
        })
        await sleep(1800)
        trail.push('browser tab open in ws-probe')
        scratchRow.click()
        await sleep(800)
        trail.push('back on scratch, active=' + st().activeWorkspaceId)

        return JSON.stringify({ ok: true, trail })
      })()`,
      true
    )) as string
    const info = JSON.parse(result) as { ok: boolean; trail?: string[] }
    // Asked in main, because only main knows what is actually composited over the window. The
    // browser plugin exposes it as a command precisely so this check did not have to survive the
    // feature moving out of the shell.
    const stillVisible = pluginHost
      ? ((await pluginHost.invoke('browser:visibleIds', {})) as string[])
      : []

    // And the workspace must still be on disk. A workspace that vanishes across a restart looks
    // exactly like "clicking workspaces does nothing": there is nothing left to click.
    await new Promise((r) => setTimeout(r, 2500))
    const file = join(app.getPath('userData'), 'workspaces.json')
    let persistedIds: string[] = []
    try {
      persistedIds = (JSON.parse(readFileSync(file, 'utf8')) as { workspaces?: { id: string }[] })
        .workspaces?.map((w) => w.id) ?? []
    } catch { /* reported as an empty list below */ }

    const ok = info.ok && stillVisible.length === 0 && persistedIds.includes('ws-probe')
    console.log('[smoke:scratch]', JSON.stringify({
      ...info,
      ok,
      browserViewsStillVisibleOnScratch: stillVisible
    }))
    app.exit(ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:scratch] threw:', err)
    app.exit(1)
  }
}

/**
 * Output stays reachable while a program owns the mouse.
 *
 * Run claude, vim, htop or tmux and it turns on mouse reporting; from then on xterm hands every
 * drag to the program rather than selecting with it. Correct — the program asked for the mouse —
 * but it also means nothing on screen can be selected, and a terminal whose output cannot be
 * copied is not much of a terminal.
 *
 * WHAT THIS DOES NOT COVER: the Option-drag itself. Synthetic MouseEvents do not drive xterm's
 * selection service here — a plain drag with no mouse reporting at all selects nothing either, so
 * the harness, not the feature, is what fails. Rather than assert something that would pass
 * whatever the setting was, this checks the three things it genuinely can: that writing the real
 * DECSET sequences puts the terminal into mouse-reporting mode, that the live Terminal really
 * carries macOptionClickForcesSelection, and that Select All still works once a program holds the
 * mouse — that last being the menu's escape hatch and the part with no modifier to remember.
 * Option-drag was confirmed by hand.
 */
async function runMouseSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  try {
    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, newTerminalTab, getTerminal, paneKey } = window.__rigee
        const trail = []
        const fail = (stage, extra) =>
          JSON.stringify(Object.assign({ ok: false, stage, trail }, extra || {}))

        let scratch = null
        for (let i = 0; i < 60; i++) {
          scratch = store.getState().workspaces.find(w => w.id === '__scratch__')
          if (scratch && store.getState().ready) break
          await sleep(250)
        }
        if (!scratch) return fail('no-scratch')
        store.getState().setActiveWorkspace(scratch.id)

        const tab = newTerminalTab()
        store.getState().openTab(scratch.id, tab)
        let handle = null
        for (let i = 0; i < 60; i++) {
          await sleep(250)
          const row = store.getState().rowsByWorkspace[scratch.id]
          const t = row && row.groups.flatMap(g => g.tabs).find(x => x.id === tab.id)
          if (t) handle = getTerminal(paneKey(tab.id, t.activeLeafId))
          if (handle) break
        }
        if (!handle) return fail('no-terminal')
        const term = handle.term

        term.write('SELECTME-ABCDEFGHIJ-0123456789\\r\\n')
        await sleep(500)

        // The scenario: exactly what a full-screen program sends — button+drag tracking, SGR.
        term.write('\\x1b[?1002h\\x1b[?1006h')
        await sleep(400)
        trail.push('mouseTrackingMode: ' + term.modes.mouseTrackingMode)
        if (term.modes.mouseTrackingMode === 'none') return fail('mouse-reporting-did-not-engage')

        // The setting has to be on the live Terminal, not merely in the source.
        trail.push('macOptionClickForcesSelection: ' + term.options.macOptionClickForcesSelection)
        if (term.options.macOptionClickForcesSelection !== true) {
          return fail('option-drag-selection-not-enabled')
        }

        // Select All works regardless of what the program did with the mouse.
        term.clearSelection()
        await sleep(60)
        term.selectAll()
        if (!term.getSelection().includes('SELECTME')) return fail('select-all-does-not-work')
        trail.push('select all works')

        return JSON.stringify({ ok: true, trail })
      })()`,
      true
    )) as string
    console.log('[smoke:mouse]', result)
    app.exit(JSON.parse(result).ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:mouse] threw:', err)
    app.exit(1)
  }
}

/**
 * End-to-end check that a terminal selection can be copied and the clipboard pasted back.
 *
 * xterm.js deliberately ships no copy or paste bindings — it hands you `getSelection()` and
 * `paste()` and leaves the policy to the host — so this is entirely our own wiring and worth
 * holding down. Driven through a real keydown on xterm's textarea, which is where
 * attachCustomKeyEventHandler actually runs, and read back through the OS clipboard rather than
 * anything we control.
 */
async function runCopySmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  // This is the user's clipboard, not ours. Put it back. Electron 44 models the clipboard on
  // the W3C API, so every call here is async — in older versions these were plain strings.
  const saved = await clipboard.readText()
  try {
    const marker = `COPYTEST-${Date.now()}`
    await clipboard.writeText('')

    const setup = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, newTerminalTab, getTerminal, paneKey } = window.__rigee

        let scratch = null
        for (let i = 0; i < 60; i++) {
          scratch = store.getState().workspaces.find(w => w.id === '__scratch__')
          if (scratch && store.getState().ready) break
          await sleep(250)
        }
        if (!scratch) return JSON.stringify({ ok: false, stage: 'no-scratch' })
        store.getState().setActiveWorkspace(scratch.id)

        const tab = newTerminalTab()
        store.getState().openTab(scratch.id, tab)

        let handle = null
        for (let i = 0; i < 60; i++) {
          await sleep(250)
          const row = store.getState().rowsByWorkspace[scratch.id]
          const t = row && row.groups.flatMap(g => g.tabs).find(x => x.id === tab.id)
          if (t) handle = getTerminal(paneKey(tab.id, t.activeLeafId))
          if (handle) break
        }
        if (!handle) return JSON.stringify({ ok: false, stage: 'no-terminal' })

        // Straight into the buffer: this exercises selection and copy, not the shell.
        handle.term.write('${marker}\\r\\n')
        await sleep(400)
        handle.term.selectAll()
        const selected = handle.term.getSelection()
        if (!selected.includes('${marker}')) {
          return JSON.stringify({ ok: false, stage: 'nothing-selected', selected: selected.slice(0, 80) })
        }

        const isMac = navigator.platform.toLowerCase().includes('mac')
        const ev = isMac
          ? { key: 'c', code: 'KeyC', metaKey: true }
          : { key: 'C', code: 'KeyC', ctrlKey: true, shiftKey: true }
        handle.term.textarea.dispatchEvent(
          new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...ev }))
        await sleep(50)
        return JSON.stringify({ ok: true, selectedChars: selected.length,
          combo: isMac ? 'cmd+c' : 'ctrl+shift+c' })
      })()`,
      true
    )) as string

    let ok = false
    let copied = ''
    if ((JSON.parse(setup) as { ok: boolean }).ok) {
      // Give the async clipboard write a moment to land.
      for (let i = 0; i < 40; i++) {
        copied = await clipboard.readText()
        if (copied.includes(marker)) break
        await new Promise((r) => setTimeout(r, 100))
      }
      ok = copied.includes(marker)
    }

    // Before app.exit, which does not run `finally`.
    await clipboard.writeText(saved)
    console.log('[smoke:copy]', JSON.stringify({
      ok, setup: JSON.parse(setup), clipboard: copied.trim().slice(0, 60)
    }))
    app.exit(ok ? 0 : 1)
  } catch (err) {
    await clipboard.writeText(saved)
    console.error('[smoke:copy] threw:', err)
    app.exit(1)
  }
}

/**
 * End-to-end check of the keyboard: what real keystrokes put on the wire, and what they do.
 *
 * Driven through `webContents.sendInputEvent` — keyDown, char, keyUp — which is Chromium's real
 * input pipeline, keypress included, unlike the synthetic DOM events the other smokes dispatch.
 * That difference is the point. A key the terminal consumed without cancelling still produced a
 * keypress that typed itself — Shift+Enter arrived as a newline AND a submit — and a synthetic
 * keydown can never show it. What this cannot reach is Electron's menu, which only acts on real
 * NSEvents; for that the check is that every consumed keydown was cancelled, which is what stops
 * the menu acting on it too (Cmd+V pasting twice was exactly that).
 *
 * The window is never shown and the panes run a sink instead of a shell — see the smoke setup at
 * the top of this file — so it can run while somebody is using the machine.
 */
async function runKeysSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const mac = process.platform === 'darwin'
  const mod = mac ? 'meta' : 'control'
  const trail: string[] = []
  const failed: string[] = []
  const expect = (label: string, ok: boolean, detail?: unknown): void => {
    trail.push(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
    if (!ok) failed.push(label)
  }
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const js = async <T>(code: string): Promise<T> => (await wc.executeJavaScript(code, true)) as T
  type Mod = 'shift' | 'control' | 'alt' | 'meta' | 'isautorepeat'

  /** One keystroke, the way a keyboard delivers it. Returns what reached the pty meanwhile. */
  const press = async (
    keyCode: string,
    modifiers: Mod[] = [],
    char?: string,
    wait = 150
  ): Promise<{ data: string[]; prevented: boolean[] }> => {
    await js(`window.__keys.reset()`)
    keystroke(wc, keyCode, modifiers, char)
    await sleep(wait)
    return js(`window.__keys.read()`)
  }
  const click = async (selector: string, button: 'left' | 'right' = 'left', wait = 200): Promise<boolean> => {
    const ok = await clickAt(wc, selector, button)
    await sleep(wait)
    return ok
  }
  /** Poll the page until `code` is true: for UI that arrives in its own time, like a lazy dialog. */
  const waitFor = async (code: string, ms = 5000): Promise<boolean> => {
    for (let waited = 0; waited < ms; waited += 100) {
      if (await js<boolean>(code)) return true
      await sleep(100)
    }
    return false
  }
  // Open, and holding the keyboard: on whichever page it opened on, that page's first field has it.
  const dialogReady = `window.__rigee.store.getState().settingsOpen && !!document.activeElement?.closest('.modal--settings')`
  const state = (): Promise<{
    tabs: number
    activeTab: string | null
    leaves: string[]
    activeLeaf: string | null
    panesOnScreen: number
    fontSize: number
    searchOpen: boolean
    focus: string
    leftCollapsed: boolean
    rightCollapsed: boolean
    settingsOpen: boolean
    sizes: number[] | null
    baseY: number
  }> => js(`window.__keys.state()`)

  const saved = await clipboard.readText()
  try {
    const setup = await js<{ ok: boolean; stage?: string }>(`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms))
      const { store, newTerminalTab, getTerminal, paneKey } = window.__rigee
      let scratch = null
      for (let i = 0; i < 80; i++) {
        scratch = store.getState().workspaces.find(w => w.id === '__scratch__')
        if (scratch && store.getState().ready) break
        await sleep(250)
      }
      if (!scratch) return { ok: false, stage: 'no-scratch' }
      store.getState().setActiveWorkspace(scratch.id)
      store.getState().openTab(scratch.id, newTerminalTab())

      const row = () => store.getState().rowsByWorkspace[scratch.id]
      const group = () => row().groups.find(g => g.id === row().activeGroupId)
      const tab = () => group().tabs.find(t => t.id === group().activeTabId)
      const leafIds = (n) => n.kind === 'leaf' ? [n.id] : n.children.flatMap(leafIds)
      const active = () => { const t = tab(); return t && t.kind === 'terminal' ? getTerminal(paneKey(t.id, t.activeLeafId)) : null }

      const K = window.__keys = {
        data: [], downs: [],
        reset() {
          K.data = []; K.downs = []
          // Every pane, including ones split off since the last keystroke.
          for (const g of row().groups) for (const t of g.tabs) {
            if (t.kind !== 'terminal') continue
            for (const id of leafIds(t.root)) {
              const h = getTerminal(paneKey(t.id, id))
              if (h && !h.__probed) { h.__probed = true; h.term.onData(d => K.data.push(d)) }
            }
          }
          if (!store.getState().settingsOpen && !document.querySelector('.term__search input')) active()?.term.focus()
        },
        read() { return { data: K.data, prevented: K.downs.map(e => e.defaultPrevented) } },
        write(text) { return new Promise(r => active().term.write(text, r)) },
        state() {
          const t = tab(), s = store.getState(), h = active()
          const ae = document.activeElement
          return {
            tabs: group().tabs.length,
            activeTab: t ? t.id : null,
            leaves: t && t.kind === 'terminal' ? leafIds(t.root) : [],
            activeLeaf: t && t.kind === 'terminal' ? t.activeLeafId : null,
            panesOnScreen: document.querySelectorAll('.term__pane').length,
            fontSize: h ? h.term.options.fontSize : 0,
            searchOpen: !!document.querySelector('.term__search'),
            focus: ae ? (ae.className || ae.tagName) : '',
            leftCollapsed: s.layout.leftCollapsed,
            rightCollapsed: s.layout.rightCollapsed,
            settingsOpen: s.settingsOpen,
            sizes: t && t.kind === 'terminal' && t.root.kind === 'split' ? t.root.sizes : null,
            baseY: h ? h.term.buffer.active.baseY : -1
          }
        }
      }
      // Capture phase, so it sees each keydown first; defaultPrevented is read after dispatch.
      window.addEventListener('keydown', e => K.downs.push(e), true)

      for (let i = 0; i < 80; i++) {
        await sleep(250)
        const h = active()
        if (h && h.paneId) { K.reset(); return { ok: true } }
      }
      return { ok: false, stage: 'no-terminal' }
    })()`)
    if (!setup.ok) {
      console.log('[smoke:keys]', JSON.stringify(setup))
      await clipboard.writeText(saved)
      app.exit(1)
      return
    }
    const fontDefault = (await state()).fontSize

    // --- Shift+Enter ---------------------------------------------------------
    let r = await press('Enter', ['shift'], '\r')
    expect('Shift+Enter sends ESC CR and nothing else', JSON.stringify(r.data) === JSON.stringify(['\x1b\r']), r)
    expect('and the keydown was cancelled', r.prevented[0] === true, r.prevented)
    r = await press('Enter', [], '\r')
    expect('plain Enter is still CR', JSON.stringify(r.data) === JSON.stringify(['\r']), r)
    await js(`window.__keys.write('\\x1b[>4;2m')`)
    r = await press('Enter', ['shift'], '\r')
    expect('under modifyOtherKeys 2 (vim) it is CSI 27;2;13~', JSON.stringify(r.data) === JSON.stringify(['\x1b[27;2;13~']), r)
    await js(`window.__keys.write('\\x1b[>4m')`)
    r = await press('Enter', ['shift'], '\r')
    expect('and back to ESC CR when the program resets it', JSON.stringify(r.data) === JSON.stringify(['\x1b\r']), r)

    // --- paste ---------------------------------------------------------------
    const marker = `rigee-keys-${Date.now()}`
    await js(`window.__keys.write('\\x1b[?2004h')`)
    await clipboard.writeText(marker)
    const pasteKey: [string, Mod[]] = mac ? ['V', ['meta']] : ['V', ['control', 'shift']]
    r = await press(pasteKey[0], pasteKey[1], undefined, 400)
    expect('paste sends the clipboard once, bracketed',
      JSON.stringify(r.data) === JSON.stringify([`\x1b[200~${marker}\x1b[201~`]), r)
    expect('and the keydown was cancelled, so the menu cannot paste it again', r.prevented[0] === true, r.prevented)
    await clipboard.writeText('')
    r = await press(pasteKey[0], pasteKey[1], undefined, 400)
    expect('an empty clipboard still sends an empty bracketed paste (Claude Code\'s image signal)',
      JSON.stringify(r.data) === JSON.stringify(['\x1b[200~\x1b[201~']), r)
    if ((await clipboard.readText()) === '') await clipboard.writeText(saved)

    // --- the prefix no longer leaks -------------------------------------------
    r = await press('A', ['control'], '\x01')
    expect('the prefix arms without reaching the shell', r.data.length === 0 && r.prevented[0] === true, r)
    r = await press('Q', [], 'q')
    expect('an unbound key after it is swallowed, keypress and all', r.data.length === 0, r)

    // --- line editing ------------------------------------------------------------
    if (mac) {
      r = await press('Left', ['meta'])
      expect('Cmd+Left is ^A', JSON.stringify(r.data) === JSON.stringify(['\x01']), r)
      r = await press('Right', ['meta'])
      expect('Cmd+Right is ^E', JSON.stringify(r.data) === JSON.stringify(['\x05']), r)
      r = await press('Backspace', ['meta'])
      expect('Cmd+Backspace is ^U', JSON.stringify(r.data) === JSON.stringify(['\x15']), r)
      r = await press('Left', ['alt'])
      expect('Option+Left is ESC b', JSON.stringify(r.data) === JSON.stringify(['\x1bb']), r)
    }

    // --- font size ---------------------------------------------------------------
    r = await press('=', [mod], mac ? undefined : '=')
    expect('Cmd/Ctrl+= makes the text bigger', (await state()).fontSize === fontDefault + 1, await state())
    expect('without also zooming the page', r.prevented[0] === true && r.data.length === 0, r)
    await press('=', [mod, 'shift'])
    expect('so does the + chord', (await state()).fontSize === fontDefault + 2)
    await press('-', [mod])
    expect('and minus makes it smaller', (await state()).fontSize === fontDefault + 1)
    await press('0', [mod])
    expect('0 puts it back', (await state()).fontSize === fontDefault)

    // --- clear ---------------------------------------------------------------------
    if (mac) {
      await js(`window.__keys.write(Array.from({ length: 200 }, (_, i) => 'line ' + i).join('\\r\\n'))`)
      const before = (await state()).baseY
      await press('K', ['meta'])
      const after = (await state()).baseY
      expect('Cmd+K clears the scrollback', before > 0 && after === 0, { before, after })
    }

    // --- splits ----------------------------------------------------------------
    const splitRight: [string, Mod[]] = mac ? ['D', ['meta']] : ['O', ['control', 'shift']]
    const splitDown: [string, Mod[]] = mac ? ['D', ['meta', 'shift']] : ['E', ['control', 'shift']]
    await press(splitRight[0], splitRight[1], undefined, 900)
    await press(splitDown[0], splitDown[1], undefined, 900)
    let st = await state()
    expect('two splits make three panes', st.leaves.length === 3, st)
    // R(a, C(b, c)), with c active.
    const [a, b, c] = st.leaves
    if (mac) {
      await press(']', ['meta'])
      expect('Cmd+] wraps to the first pane', (await state()).activeLeaf === a)
      await press('[', ['meta'])
      expect('Cmd+[ goes back', (await state()).activeLeaf === c)
      await press('Up', ['meta', 'alt'])
      expect('Cmd+Option+Up goes to the pane above', (await state()).activeLeaf === b)
      await press('Left', ['meta', 'alt'])
      expect('Cmd+Option+Left goes to the pane on the left', (await state()).activeLeaf === a)
      await press('Right', ['meta', 'control'])
      st = await state()
      expect('Cmd+Ctrl+Right moves the divider right', !!st.sizes && st.sizes[0]! > 0.5, st.sizes)
      await press('=', ['meta', 'control'])
      st = await state()
      expect('Cmd+Ctrl+= evens it out', !!st.sizes && Math.abs(st.sizes[0]! - 0.5) < 1e-6, st.sizes)
      r = await press('Enter', ['meta', 'shift'], '\r')
      st = await state()
      expect('Cmd+Shift+Enter zooms the pane', st.panesOnScreen === 1, st)
      expect('and sends no Enter to it', r.data.length === 0, r)
      await press('Enter', ['meta', 'shift'], '\r')
      expect('and again unzooms', (await state()).panesOnScreen === 3)
      await press('W', ['meta', 'isautorepeat'])
      expect('a held Cmd+W closes nothing', (await state()).leaves.length === 3)
      await press('W', ['meta'], undefined, 600)
      st = await state()
      expect('Cmd+W closes the pane, not the tab', st.leaves.length === 2 && st.tabs >= 1, st)
    }

    // --- tabs ------------------------------------------------------------------
    const tabsBefore = (await state()).tabs
    await press('T', mac ? ['meta'] : ['control', 'shift'], undefined, 900)
    st = await state()
    expect('new tab', st.tabs === tabsBefore + 1, st)
    if (mac) {
      const newest = st.activeTab
      await press('1', ['meta'], undefined, 600)
      st = await state()
      expect('Cmd+1 goes to the first tab', st.activeTab !== newest, st)
      await press('9', ['meta'], undefined, 600)
      expect('Cmd+9 goes to the last', (await state()).activeTab === newest)
      await press('Tab', ['control'], undefined, 600)
      const first = (await state()).activeTab
      expect('Ctrl+Tab wraps round to the first', first !== newest)
      await press('[', ['meta', 'shift'], undefined, 600)
      expect('Cmd+Shift+[ wraps back to the last', (await state()).activeTab === newest)
      await press(']', ['meta', 'shift'], undefined, 600)
      expect('Cmd+Shift+] wraps forward to the first', (await state()).activeTab === first)
    }

    // --- search ------------------------------------------------------------------
    await press('F', mac ? ['meta'] : ['control', 'shift'], undefined, 300)
    st = await state()
    expect('find opens a search bar that has the keyboard', st.searchOpen && st.focus === 'INPUT', st)
    r = await press('Escape', [], undefined, 300)
    st = await state()
    expect('Escape closes it and gives the keyboard back', !st.searchOpen && st.focus.includes('xterm-helper-textarea'), st)
    expect('without the terminal seeing the Escape', r.data.length === 0, r)
    r = await press('Escape')
    expect('with no search open, Escape reaches the program', JSON.stringify(r.data) === JSON.stringify(['\x1b']), r)

    // --- what the review found -----------------------------------------------------
    r = await press('Escape')
    const heldEsc = await press('Escape', ['isautorepeat'])
    expect('holding Escape with no search open keeps sending ESC', JSON.stringify(heldEsc.data) === JSON.stringify(['\x1b']), heldEsc)

    if (mac) {
      // The find bar belongs to its pane: Cmd+W there closes the pane, never the whole tab.
      await press('D', ['meta'], undefined, 900)
      const beforeFind = await state()
      await press('F', ['meta'], undefined, 300)
      r = await press('Left', ['meta'])
      expect('Cmd+Left in the find box edits the box, it types nothing into the pane', r.data.length === 0, r)
      await press('W', ['meta'], undefined, 600)
      st = await state()
      expect('Cmd+W in the find bar closes one pane, not the tab',
        st.leaves.length === beforeFind.leaves.length - 1 && st.tabs === beforeFind.tabs, { before: beforeFind, after: st })
      await press('Escape', [], undefined, 300)

      // The context menu must leave the keyboard in the terminal.
      await js(`window.__keys.reset()`)
      await click('.term__pane--active .term__surface', 'right')
      const menuOpen = await js<boolean>(`!!document.querySelector('.menu')`)
      await click('.menu .menu__item:nth-of-type(3)')
      st = await state()
      expect('after the pane menu, the terminal still has the keyboard',
        menuOpen && st.focus.includes('xterm-helper-textarea'), { menuOpen, focus: st.focus })

      // The dialog: Cmd+W closes it — not the window — and the keyboard goes back to the terminal.
      await press(',', ['meta'], undefined, 100)
      await waitFor(dialogReady)
      r = await press('W', ['meta'], undefined, 300)
      st = await state()
      expect('Cmd+W closes the settings dialog', !st.settingsOpen && r.prevented[0] === true, { st, r })
      expect('and the terminal has the keyboard again', st.focus.includes('xterm-helper-textarea'), st.focus)

      // unconsumed: runs the action once, however many listeners the key passes.
      await js(`(() => { const s = window.__rigee.store.getState(); window.__keys.saved = s.keybindings;
        s.setKeybindings({ ...s.keybindings, binds: ['unconsumed:super+b=toggle_left_panel'] }) })()`)
      const leftBefore = (await state()).leftCollapsed
      await press('B', ['meta'])
      expect('an unconsumed: binding runs once, not twice', (await state()).leftCollapsed === !leftBefore)
      await press('B', ['meta'])
      await js(`window.__rigee.store.getState().setKeybindings(window.__keys.saved)`)
    }

    // --- the workbench -------------------------------------------------------------
    if (mac) {
      const right = (await state()).rightCollapsed
      await press('G', ['meta', 'shift'])
      expect('Cmd+Shift+G is left for search now', (await state()).rightCollapsed === right)
      await press('B', ['meta', 'alt'])
      expect('Cmd+Option+B toggles the right panel', (await state()).rightCollapsed === !right)
      await press('B', ['meta', 'alt'])
      const left = (await state()).leftCollapsed
      await press('B', ['meta'])
      expect('Cmd+B toggles the left panel', (await state()).leftCollapsed === !left)
      await press('B', ['meta'])
      await press(',', ['meta'], undefined, 100)
      expect('Cmd+, opens the settings', await waitFor(dialogReady))
      await press('Escape', [], undefined, 300)
      expect('and Escape closes them', !(await state()).settingsOpen)
    }

    console.log('[smoke:keys]\n  ' + trail.join('\n  '))
    console.log(`[smoke:keys] ${trail.length - failed.length}/${trail.length} passed`)
    if ((await clipboard.readText()) === '' || (await clipboard.readText()) === marker) await clipboard.writeText(saved)
    app.exit(failed.length === 0 ? 0 : 1)
  } catch (err) {
    console.error('[smoke:keys] threw:', err)
    console.log('[smoke:keys]\n  ' + trail.join('\n  '))
    await clipboard.writeText(saved)
    app.exit(1)
  }
}

type KeyModifier = 'shift' | 'control' | 'alt' | 'meta' | 'isautorepeat'

/** One keystroke through Chromium's real input pipeline: keyDown, the char it types, keyUp. */
function keystroke(wc: WebContents, keyCode: string, modifiers: KeyModifier[] = [], char?: string): void {
  wc.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
  if (char !== undefined) wc.sendInputEvent({ type: 'char', keyCode: char, modifiers })
  wc.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
}

/** Type text as keystrokes, one character at a time — what an IME-free keyboard would send. */
async function typeText(wc: WebContents, text: string): Promise<void> {
  for (const ch of text) {
    keystroke(wc, ch, [], ch)
    await new Promise((r) => setTimeout(r, 15))
  }
}

/** A real click — mouseDown, mouseUp — at the centre of the first visible match for `selector`. */
async function clickAt(wc: WebContents, selector: string, button: 'left' | 'right' = 'left'): Promise<boolean> {
  const at = (await wc.executeJavaScript(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => e.offsetParent !== null)
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`, true)) as { x: number; y: number } | null
  if (!at) return false
  wc.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button, clickCount: 1 })
  wc.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button, clickCount: 1 })
  return true
}

/**
 * End-to-end check of editing: finding text across the workspace, opening a result, saving, the
 * unsaved-changes prompts, a file changed on disk underneath the editor, and in-file find.
 *
 * Hidden, like the keys mode, and for the same reason. The native prompts are answered by
 * RIGEE_SMOKE_UNSAVED_ANSWER instead of by a person, and `window.confirm` — the overwrite question —
 * is stubbed in the page; neither can appear on anybody's screen.
 */
async function runEditingSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const mac = process.platform === 'darwin'
  const mod: KeyModifier = mac ? 'meta' : 'control'
  const trail: string[] = []
  const failed: string[] = []
  const expect = (label: string, ok: boolean, detail?: unknown): void => {
    trail.push(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok || detail === undefined ? '' : ` — ${JSON.stringify(detail)}`}`)
    if (!ok) failed.push(label)
  }
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const js = async <T>(code: string): Promise<T> => (await wc.executeJavaScript(code, true)) as T
  const until = async (code: string, ms = 8000): Promise<boolean> => {
    for (let waited = 0; waited < ms; waited += 150) {
      if (await js<boolean>(code)) return true
      await sleep(150)
    }
    return false
  }
  const answer = (choice: 'save' | 'discard' | 'cancel'): void => { process.env.RIGEE_SMOKE_UNSAVED_ANSWER = choice }
  /** The keyboard into the editor of one column, the way a click would put it there. */
  const focusEditor = (groupId: string): Promise<boolean> => js<boolean>(`(() => {
    const el = document.querySelector('[data-group-id="${groupId}"] .monaco-editor .native-edit-context, [data-group-id="${groupId}"] .monaco-editor textarea')
    el?.focus()
    return !!el && document.activeElement === el
  })()`)
  const docStart = (): void => keystroke(wc, mac ? 'Up' : 'Home', [mod])
  const docEnd = (): void => keystroke(wc, mac ? 'Down' : 'End', [mod])

  const root = join(app.getPath('userData'), 'editing-fixture')
  const fileA = join(root, 'a.ts')
  mkdirSync(root, { recursive: true })
  writeFileSync(fileA, 'const needle = 1\nconst other = 2\n')
  writeFileSync(join(root, 'notes.md'), '这是一个needle测试\n')
  const fileB = join(root, 'b.ts')
  const fileBom = join(root, 'bom.csv')
  writeFileSync(fileB, 'const bee = 1\n')
  writeFileSync(fileBom, '\uFEFFname,值\n')
  const fileMixed = join(root, 'mixed.txt')
  writeFileSync(fileMixed, 'a\nb\nc\r\nd\n')
  // One long identifier: `(\w+\s*)+=` against it backtracks exponentially in V8.
  writeFileSync(join(root, 'evil.txt'), `const ${'someVeryLongIdentifierNameHere'.repeat(2)}.b = 1\n`)
  const editorTab = (id: string, path: string): string =>
    JSON.stringify({ id, kind: 'editor', title: path.split('/').pop(), pinned: false, filePath: path, repoId: null, readOnly: false, viewType: 'text-editor.monaco' })

  try {
    const ready = await js<boolean>(`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms))
      const { store } = window.__rigee
      for (let i = 0; i < 80; i++) { if (store.getState().ready) break; await sleep(250) }
      store.getState().addWorkspace({
        id: 'ws-edit', name: 'edit', createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: [{ path: ${JSON.stringify(root)}, name: 'editing-fixture', isGitRepo: false, repoRoot: null }]
      })
      await sleep(800)
      return store.getState().activeWorkspaceId === 'ws-edit'
    })()`)
    expect('a workspace with two files', ready)

    // --- workspace search -------------------------------------------------------
    keystroke(wc, 'F', [mod, 'shift', ...(mac ? [] : (['alt'] as KeyModifier[]))])
    expect('the search shortcut opens the search panel',
      await until(`!!document.querySelector('.search__input') && document.activeElement === document.querySelector('.search__input')`))
    await typeText(wc, 'needle')
    expect('typing finds the matches in both files',
      await until(`document.querySelectorAll('.search__match').length === 2 && document.querySelectorAll('.search__file').length === 2`),
      await js(`document.querySelector('.search__summary')?.textContent`))
    const zhPreview = await js<string>(`[...document.querySelectorAll('.search__match mark')].map(m => m.textContent).join('|')`)
    expect('each match is highlighted where it is, Chinese text included', zhPreview === 'needle|needle', zhPreview)

    // --- open a result, edit, save -------------------------------------------------
    await clickAt(wc, '.search__file:has([title$="a.ts"]) .search__match')
    expect('a result opens its file in an editor with the keyboard',
      await until(`!!document.activeElement && !!document.activeElement.closest('.monaco-editor')`))
    // The match is selected, so typing replaces exactly it: that is what proves the cursor landed.
    await typeText(wc, 'pin')
    expect('an edit marks the tab unsaved', await until(`!!document.querySelector('.tab__close--dirty')`))
    keystroke(wc, 'S', [mod])
    expect('Cmd/Ctrl+S saves and clears the mark', await until(`!document.querySelector('.tab__close--dirty')`))
    const saved = readFileSync(fileA, 'utf8')
    expect('what was saved is the match replaced, nothing else', saved === 'const pin = 1\nconst other = 2\n', saved)

    // --- in-file find and replace ----------------------------------------------------
    keystroke(wc, 'F', [mod])
    expect('find inside the file opens the editor\'s own find widget',
      await until(`!!document.querySelector('.monaco-editor .find-widget.visible')`))
    keystroke(wc, 'Escape')
    await sleep(200)
    keystroke(wc, mac ? 'F' : 'H', mac ? ['meta', 'alt'] : ['control'])
    expect('and replace opens its replace field',
      await until(`!!document.querySelector('.monaco-editor .find-widget.visible.replaceToggled')`))
    keystroke(wc, 'Escape')
    await sleep(200)
    await js(`document.querySelector('.monaco-editor textarea, .monaco-editor .native-edit-context')?.focus()`)

    // --- unsaved changes, and closing over them ------------------------------------------
    keystroke(wc, 'End', [])
    await typeText(wc, ' // edited')
    expect('a second edit is unsaved again', await until(`!!document.querySelector('.tab__close--dirty')`))
    answer('cancel')
    keystroke(wc, 'W', [mod])
    await sleep(600)
    expect('closing with unsaved changes, and choosing Cancel, keeps the tab',
      await js<boolean>(`!!document.querySelector('.tab__close--dirty')`))
    answer('discard')
    keystroke(wc, 'W', [mod])
    expect("Don't Save closes it", await until(`!document.querySelector('.tab__close--dirty') && ![...document.querySelectorAll('.tab__label')].some(l => l.textContent === 'a.ts')`))
    expect('and leaves the file on disk as it was saved', readFileSync(fileA, 'utf8') === 'const pin = 1\nconst other = 2\n', readFileSync(fileA, 'utf8'))

    // --- the file changes on disk underneath the editor -------------------------------------
    await clickAt(wc, '.search__match')
    await until(`!!document.activeElement && !!document.activeElement.closest('.monaco-editor')`)
    writeFileSync(fileA, 'const agent = 1\nconst other = 2\n')
    wc.focus()
    await js(`window.dispatchEvent(new Event('focus'))`)
    expect('coming back to a file with nothing unsaved takes the disk\'s version',
      await until(`(document.querySelector('.monaco-editor .view-lines')?.textContent || '').includes('agent')`))
    await typeText(wc, 'x')
    writeFileSync(fileA, 'const someone = 1\nconst other = 2\n')
    await js(`void (window.confirm = () => false)`)
    keystroke(wc, 'S', [mod])
    expect('saving over a change made on disk asks, and No keeps the disk\'s version',
      await until(`(document.body.textContent || '').includes('Not saved')`) && readFileSync(fileA, 'utf8').includes('someone'),
      readFileSync(fileA, 'utf8'))
    await js(`void (window.confirm = () => true)`)
    keystroke(wc, 'S', [mod])
    expect('and Yes overwrites it', await until(`!document.querySelector('.tab__close--dirty')`) && !readFileSync(fileA, 'utf8').includes('someone'))

    // --- two editors side by side: Cmd+S saves the one with the keyboard -------------------------
    const groups = await js<string[]>(`(async () => {
      const sleep = (ms) => new Promise(r => setTimeout(r, ms))
      const s = () => window.__rigee.store.getState()
      s().splitTab('ws-edit')
      await sleep(400)
      s().openTab('ws-edit', ${editorTab('tab-b', fileB)})
      await sleep(1200)
      return s().rowsByWorkspace['ws-edit'].groups.map(g => g.id)
    })()`)
    const leftFocused = await focusEditor(groups[0]!)
    await sleep(200)
    docStart()
    await typeText(wc, '// left ')
    keystroke(wc, 'S', [mod])
    await sleep(800)
    expect('with two files in two columns, Cmd+S saves the one being typed in',
      leftFocused && readFileSync(fileA, 'utf8').startsWith('// left') && readFileSync(fileB, 'utf8') === 'const bee = 1\n',
      { leftFocused, a: readFileSync(fileA, 'utf8').slice(0, 20), b: readFileSync(fileB, 'utf8') })

    // --- a byte order mark survives a save -------------------------------------------------------
    await js(`window.__rigee.store.getState().openTab('ws-edit', ${editorTab('tab-bom', fileBom)})`)
    await until(`[...document.querySelectorAll('.tab--active .tab__label')].some(l => l.textContent === 'bom.csv')`)
    await sleep(600)
    await focusEditor(groups[1]!)
    docEnd()
    await typeText(wc, 'x,1')
    keystroke(wc, 'S', [mod])
    await sleep(800)
    const bomBytes = readFileSync(fileBom)
    expect('saving keeps the UTF-8 byte order mark', bomBytes[0] === 0xef && bomBytes[1] === 0xbb && bomBytes[2] === 0xbf && bomBytes.toString('utf8').includes('x,1'),
      bomBytes.subarray(0, 8).toString('hex'))

    // --- a result in a file that changed on disk lands on the right text --------------------------
    await focusEditor(groups[0]!)
    await sleep(300)
    writeFileSync(fileA, 'import { x } from "y"\n// left\nconst agent = 1\nconst other = 2\n')
    keystroke(wc, 'F', [mod, 'shift', ...(mac ? [] : (['alt'] as KeyModifier[]))])
    await until(`document.activeElement === document.querySelector('.search__input')`)
    keystroke(wc, 'A', [mod])
    await typeText(wc, 'other')
    await until(`[...document.querySelectorAll('.search__match')].some(m => m.title.endsWith('a.ts:4:7'))`)
    await clickAt(wc, '.search__match[title$="a.ts:4:7"]')
    await sleep(900)
    await typeText(wc, 'OTHER')
    keystroke(wc, 'S', [mod])
    await sleep(800)
    expect('opening a result after the file changed on disk selects the match, not the text that used to be there',
      readFileSync(fileA, 'utf8') === 'import { x } from "y"\n// left\nconst agent = 1\nconst OTHER = 2\n', readFileSync(fileA, 'utf8'))

    // --- a file that stops being UTF-8 goes read-only ---------------------------------------------
    writeFileSync(fileA, Buffer.from([0x2f, 0x2f, 0x20, 0xc4, 0xe3, 0xba, 0xc3, 0x0a]))  // "// 你好" in GBK
    await js(`window.dispatchEvent(new Event('focus'))`)
    expect('a file rewritten in another encoding is not loaded, and goes read-only with a warning',
      await until(`(document.body.textContent || '').includes('not UTF-8')`) &&
      readFileSync(fileA).equals(Buffer.from([0x2f, 0x2f, 0x20, 0xc4, 0xe3, 0xba, 0xc3, 0x0a])))
    writeFileSync(fileA, 'const back = 1\n')
    await js(`window.dispatchEvent(new Event('focus'))`)
    expect('and editable again once it is UTF-8', await until(`!(document.body.textContent || '').includes('not UTF-8')`))

    // --- a deleted file is not silently recreated -------------------------------------------------
    await js(`window.__rigee.store.getState().setActiveTab('ws-edit', 'tab-b')`)
    await sleep(700)
    await focusEditor(groups[1]!)
    await typeText(wc, 'q')
    rmSync(fileB)
    await js(`void (window.confirm = () => false)`)
    keystroke(wc, 'S', [mod])
    await sleep(800)
    expect('saving a file deleted on disk asks, and No leaves it deleted', !existsSync(fileB))

    // --- removing a workspace with unsaved files asks first ----------------------------------------
    answer('cancel')
    await js(`[...document.querySelectorAll('[title="Remove workspace"]')].pop()?.click()`)
    await sleep(600)
    expect('removing a workspace with an unsaved file, and choosing Cancel, keeps it',
      await js<boolean>(`window.__rigee.store.getState().workspaces.some(w => w.id === 'ws-edit')`))

    // --- a reload from disk keeps the cursor on its line and is an undo step of its own ------------
    const thirty = Array.from({ length: 30 }, (_, i) => `L${i + 1}`).join('\n') + '\n'
    writeFileSync(fileA, thirty)
    await js(`window.__rigee.store.getState().setActiveTab('ws-edit', ${JSON.stringify(await js<string>(`window.__rigee.store.getState().rowsByWorkspace['ws-edit'].groups[0].activeTabId`))})`)
    await focusEditor(groups[0]!)
    await js(`window.dispatchEvent(new Event('focus'))`)
    await until(`(document.querySelector('[data-group-id="${groups[0]}"] .view-lines')?.textContent || '').includes('L30')`)
    docStart()
    for (let i = 0; i < 19; i++) keystroke(wc, 'Down')
    await sleep(200)
    writeFileSync(fileA, 'A1\nA2\nA3\n' + thirty)
    await js(`window.dispatchEvent(new Event('focus'))`)
    await until(`(document.querySelector('[data-group-id="${groups[0]}"] .view-lines')?.textContent || '').includes('A1')`)
    await sleep(200)
    await typeText(wc, 'Z')
    keystroke(wc, 'S', [mod])
    await sleep(700)
    const afterReload = readFileSync(fileA, 'utf8').split('\n')
    expect('after an agent adds lines above it, the cursor is still on the same line of text',
      afterReload[22] === 'ZL20', afterReload.slice(18, 25))
    keystroke(wc, 'Z', [mod])
    await sleep(200)
    keystroke(wc, 'S', [mod])
    await sleep(700)
    const afterUndo = readFileSync(fileA, 'utf8')
    expect('and one Cmd+Z takes back only the keystroke, not the agent\'s lines',
      afterUndo === 'A1\nA2\nA3\n' + thirty, afterUndo.slice(0, 40))

    // --- Cmd+S with nothing to save writes nothing ------------------------------------------------
    const mtime = statSync(fileA).mtimeMs
    await sleep(50)
    keystroke(wc, 'S', [mod])
    await sleep(600)
    expect('Cmd+S on a file with nothing unsaved leaves it untouched', statSync(fileA).mtimeMs === mtime)

    // --- a reload keeps a mostly-LF file LF, and follows the disk's byte order mark -----------------
    await js(`window.__rigee.store.getState().openTab('ws-edit', ${editorTab('tab-mixed', fileMixed)}, ${JSON.stringify(groups[0])})`)
    await until(`[...document.querySelectorAll('.tab--active .tab__label')].some(l => l.textContent === 'mixed.txt')`)
    await sleep(600)
    await focusEditor(groups[0]!)
    writeFileSync(fileMixed, 'a\nb\nc\r\nd\ne\n')
    await js(`window.dispatchEvent(new Event('focus'))`)
    await until(`(document.querySelector('[data-group-id="${groups[0]}"] .view-lines')?.textContent || '').includes('e')`)
    docEnd()
    await typeText(wc, 'x')
    keystroke(wc, 'S', [mod])
    await sleep(700)
    const mixed = readFileSync(fileMixed, 'utf8')
    expect('a reload does not turn a mostly-LF file into CRLF', !mixed.includes('\r\n') && mixed.includes('x'), JSON.stringify(mixed))

    await js(`window.__rigee.store.getState().setActiveTab('ws-edit', 'tab-bom')`)
    await sleep(600)
    await focusEditor(groups[1]!)
    writeFileSync(fileBom, 'name,值\nnew,1\n')
    await js(`window.dispatchEvent(new Event('focus'))`)
    await until(`(document.querySelector('[data-group-id="${groups[1]}"] .view-lines')?.textContent || '').includes('new')`)
    docEnd()
    await typeText(wc, 'y')
    keystroke(wc, 'S', [mod])
    await sleep(700)
    const unmarked = readFileSync(fileBom)
    expect('when a tool removes the byte order mark on disk, saving does not put it back', unmarked[0] !== 0xef, unmarked.subarray(0, 6).toString('hex'))

    // --- a regex that backtracks forever does not freeze the app ------------------------------------
    keystroke(wc, 'F', [mod, 'shift', ...(mac ? [] : (['alt'] as KeyModifier[]))])
    await until(`document.activeElement === document.querySelector('.search__input')`)
    await clickAt(wc, '.search__toggle[title="Use regular expression"]')
    keystroke(wc, 'A', [mod])
    await typeText(wc, '(\\w+\\s*)+=')
    await sleep(1500)
    const t0 = Date.now()
    await js('1')
    await sleep(50)
    const lag = Date.now() - t0
    expect('the main process stays responsive while that search runs', lag < 500, `${lag} ms`)
    await clickAt(wc, '.search__toggle[title="Use regular expression"]')
    keystroke(wc, 'A', [mod])
    await typeText(wc, 'bee')
    expect('and the next search replaces it and answers', await until(`(document.querySelector('.search__summary')?.textContent || '').includes('result')`, 6000),
      await js(`document.querySelector('.search__summary')?.textContent`))

    // --- quitting with unsaved changes -------------------------------------------------------
    await typeText(wc, 'y')
    await until(`!!document.querySelector('.tab__close--dirty')`)
    await sleep(300)
    answer('cancel')
    app.quit()
    await sleep(800)
    expect('quitting with unsaved changes, and choosing Cancel, keeps the app and its window',
      !!window && !window.isDestroyed() && !quitting)

    console.log('[smoke:editing]\n  ' + trail.join('\n  '))
    console.log(`[smoke:editing] ${trail.length - failed.length}/${trail.length} passed`)
    app.exit(failed.length === 0 ? 0 : 1)
  } catch (err) {
    console.error('[smoke:editing] threw:', err)
    console.log('[smoke:editing]\n  ' + trail.join('\n  '))
    app.exit(1)
  }
}

/**
 * Regression check for the crash on the way out.
 *
 * Close the window on macOS and the app keeps running, but every WebContentsView it owned is
 * already gone while the browser plugin still holds entries for them. Quitting then walked that
 * map and threw *"Object has been destroyed"* out of `before-quit` — a crash dialog on an app that
 * was leaving anyway, and one that only appears if you close the window before quitting rather
 * than quitting straight from it.
 *
 * Reproduced here by doing precisely that. Teardown is called directly because `app.exit()` never
 * runs `before-quit`, and it now goes through the plugin host: disposing a plugin's fiber is what
 * runs the cleanup that used to be a line in this file, so this also checks that the fiber
 * teardown path survives a destroyed window.
 */
async function runQuitSmoke(): Promise<void> {
  const win = window
  if (!win) { console.error('[smoke:quit] no window'); app.exit(1); return }

  const host = await plugins()
  const bounds = { x: 0, y: 0, width: 400, height: 300 }
  try {
    await host.invoke('browser:create', { url: 'about:blank', bounds })
    await host.invoke('browser:create', { url: 'about:blank', bounds })
  } catch (err) {
    console.error('[smoke:quit] could not open browser views:', err)
    app.exit(1)
    return
  }

  win.destroy()
  await new Promise((r) => setTimeout(r, 300))

  try {
    await host.dispose()
    ptys?.disposeAll()
  } catch (err) {
    console.error('[smoke:quit] teardown threw after the window was destroyed:', err)
    app.exit(1)
    return
  }
  console.log('[smoke:quit]', JSON.stringify({ ok: true, plugins: host.active() }))
  app.exit(0)
}

/**
 * The other crash on the way out — the one `smoke:quit` structurally cannot catch.
 *
 * `smoke:quit` leaves through `app.exit()`, which never runs `before-quit`. That is deliberate
 * there (it is testing teardown with a destroyed window) but it means the whole quit HANDLER was
 * untested, and a real Cmd+Q on the packaged app aborted:
 *
 *     watcher.node … PromiseRunner::onWorkComplete → napi_fatal_error → abort()
 *
 * Source control's filesystem watchers are native. Releasing one schedules work on
 * @parcel/watcher's thread that finishes through a napi callback, and `before-quit` used to start
 * disposal without waiting — so the callback arrived mid `Environment::RunCleanup`, where napi has
 * nowhere to put it and aborts. Nothing in-process notices; you get a crash report for an app that
 * looked like it quit.
 *
 * So this one watches a real repository and then leaves through `app.quit()` — the actual path a
 * user takes.
 *
 * WHAT IT ASSERTS, AND WHAT IT DOES NOT. It does not reproduce the abort. That needs the napi
 * callback to land inside a window a few milliseconds wide, and quitting with one repo watched
 * exits 0 either way — measured, by patching the built main back to the old handler. An
 * exit-code assertion would pass for both versions, which is worse than no test at all.
 *
 * So it asserts the property that makes the window unreachable: WHEN THE APP ACTUALLY QUITS,
 * PLUGIN TEARDOWN HAS FINISHED — not merely started. Two deliberate choices make that a real
 * check rather than a coincidence:
 *
 *   - it reads `host.torndown` from `will-quit`, the last point before the environment goes;
 *   - it makes teardown take 800 ms. Without that the old code also passed, because Electron
 *     spends longer closing windows than a one-repo dispose takes, so the bug hid behind a race
 *     it happened to win. The delay stands in for the slow native unsubscribe of a large watched
 *     tree, which is the condition the crash report was produced under (four workspaces, an app
 *     up for nearly two hours) — it does not create the bug, it stops the test from depending on
 *     which side of a race this particular machine lands.
 */
async function runShutdownSmoke(): Promise<void> {
  const host = await plugins()
  const repo = app.getAppPath()
  try {
    await host.invoke('scm:watch', { repoRoots: [repo] })
  } catch (err) {
    console.error('[smoke:shutdown] could not watch', repo, err)
    app.exit(1)
    return
  }

  // Let the FSEvents stream actually come up. Unsubscribing a subscription that never finished
  // subscribing is a different (and much tamer) path than the one we are here to exercise.
  await new Promise((r) => setTimeout(r, 500))
  const watching = host.active()

  // See the note above: teardown is slowed on this instance only, so that "did the quit wait?"
  // stops being a question about timing. `before-quit` holds the same object, and `torndown` is
  // still set by the real dispose underneath.
  const realDispose = host.dispose.bind(host)
  host.dispose = async (): Promise<void> => {
    await new Promise((r) => setTimeout(r, 800))
    await realDispose()
  }

  app.on('will-quit', () => {
    const ok = host.torndown
    console.log('[smoke:shutdown]', JSON.stringify({ watching, torndownAtWillQuit: ok }))
    if (!ok) {
      console.error(
        '[smoke:shutdown] FAILED: the app is quitting while plugin teardown is still running.\n' +
          '  A native watcher unsubscribe completing after this point aborts the process\n' +
          '  (watcher.node → PromiseRunner::onWorkComplete → napi_fatal_error).\n' +
          '  before-quit must hold the quit open until dispose() resolves.'
      )
      app.exit(1)
    }
  })

  console.log('[smoke:shutdown]', JSON.stringify({ watching, quitting: repo }))
  app.quit()
}

/**
 * End-to-end check on the tab strip: its context menu, and the split buttons beside it.
 *
 * The close and row arithmetic is covered by `pnpm panes:selftest`. What only a real window can
 * show is the wiring: that a right-click on ANY tab — terminal, page or file — offers the same
 * menu, that what is picked reaches the store, that a sweep asks before stopping a program still
 * running in a terminal — and that the split buttons make a SECOND strip, beside the first or under
 * it, whose contents are governed by what the tab is. Driven through DOM events rather than the
 * store so the components are genuinely in the loop; the menu itself is native, so it is answered
 * through its probe.
 */
async function runTabsSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  // The "still running" question must never appear on a screen during a test. Cancel is the
  // answer that proves it was asked: the terminal survives a sweep it would otherwise have died in.
  process.env.RIGEE_SMOKE_RUNNING_ANSWER = 'cancel'
  try {
    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, newTerminalTab, getTerminal, paneKey } = window.__rigee
        const trail = []

        let scratch = null
        for (let i = 0; i < 60; i++) {
          scratch = store.getState().workspaces.find(w => w.id === '__scratch__')
          if (scratch && store.getState().ready) break
          await sleep(250)
        }
        if (!scratch) return JSON.stringify({ ok: false, stage: 'no-scratch' })
        const ws = scratch.id
        store.getState().setActiveWorkspace(ws)

        const editor = (id) => ({ id, kind: 'editor', title: id, pinned: false,
          filePath: '/' + id + '.ts', repoId: null, readOnly: false })
        // about:blank, so the check does not quietly depend on the network.
        const browser = (id) => ({ id, kind: 'custom', viewType: 'browser.page', title: id,
          pinned: false, state: { url: 'about:blank' } })

        const row = () => store.getState().rowsByWorkspace[ws]
        const order = () => row().groups.flatMap(g => g.tabs).map(t => t.id).join(',')
        const strips = () => [...document.querySelectorAll('.tabstrip')]
        const tabEls = (i) => {
          const strip = strips()[i]
          return strip ? [...strip.querySelectorAll('.tab')] : []
        }
        const rightClick = (el) => el.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 20 }))
        const fail = (stage, extra) => {
          window.__rigee.menus.answer = null
          return JSON.stringify(Object.assign({ ok: false, stage, trail }, extra || {}))
        }

        // The tab menu is native, so it is answered here instead of clicked: what it offered is
        // kept, and the row named is what the user "picked". null dismisses it.
        let offered = null
        const pickFrom = async (el, id) => {
          offered = null
          window.__rigee.menus.answer = (items) => { offered = items; window.__rigee.menus.answer = null; return id }
          rightClick(el)
          await sleep(250)
          return offered
        }
        const labels = () => (offered || []).filter(i => i.kind === 'item')
          .map(i => i.label + (i.enabled === false ? '[off]' : ''))
        const paneIdsOf = (tab) => {
          const ids = (n) => n.kind === 'leaf' ? [n.paneId].filter(Boolean) : n.children.flatMap(ids)
          return ids(tab.root)
        }
        const runningIn = (tab) => window.rigee.invoke('terminal:running', { paneIds: paneIdsOf(tab) })
        const liveTab = (id) => row().groups.flatMap(g => g.tabs).find(t => t.id === id)
        /**
         * Settled at a prompt. A shell still reading its rc files has things in the foreground too,
         * and a sweep would rightly ask about them. One that never started — its tab was never on
         * screen — has nothing running at all.
         */
        const idle = async (tab) => {
          for (let i = 0; i < 60; i++) {
            const live = liveTab(tab.id)
            if (!live || paneIdsOf(live).length === 0 || (await runningIn(live)).length === 0) return true
            await sleep(250)
          }
          return false
        }

        /*
         * One empty group, whatever the previous phase left behind.
         *
         * Two things make this necessary rather than tidy. Arriving at Scratch opens a terminal on
         * its own, so the fixtures below would be counting someone else's tab; and a leftover
         * second group would put those fixtures across two strips, where every count taken from
         * one of them is quietly short.
         */
        const reset = async () => {
          for (let i = 0; i < 12; i++) {
            const ids = row().groups.flatMap(g => g.tabs).map(t => t.id)
            if (ids.length) store.getState().closeTabs(ws, ids)
            const first = row().groups[0]
            store.getState().setRow(ws, {
              groups: [{ id: first.id, tabs: [], activeTabId: null }],
              layout: { kind: 'group', id: first.id },
              activeGroupId: first.id
            })
            await sleep(300)
            const now = row()
            if (now.groups.length === 1 && now.groups[0].tabs.length === 0) return true
          }
          return false
        }
        if (!(await reset())) return fail('could-not-clear-the-row')

        const term = newTerminalTab()
        for (const t of [term, editor('e1'), browser('b1'), editor('e2'), editor('e3')]) {
          store.getState().openTab(ws, t)
        }
        await sleep(600)

        trail.push('opened: ' + order())
        if (strips().length !== 1) return fail('fixture-spread-over-groups', { n: strips().length })
        if (tabEls(0).length !== 5) return fail('wrong-tab-count', { n: tabEls(0).length })

        // Every kind of tab offers the same menu, the same four commands.
        const want = 'Close|Close Others|Close to the Right|Close All'
        for (const [i, kind] of [[0, 'terminal'], [2, 'browser'], [1, 'file']]) {
          if (!(await pickFrom(tabEls(0)[i], null))) return fail('no-menu-on-' + kind)
          trail.push(kind + ' menu: ' + labels().join(' | '))
          if (labels().map(l => l.replace('[off]', '')).join('|') !== want) return fail('wrong-menu-on-' + kind, { labels: labels() })
        }
        if (document.querySelector('.menu')) return fail('an-html-menu-appeared-as-well')
        // Greyed, not missing, where there is nothing for a command to do.
        await pickFrom(tabEls(0)[4], null)
        if (!labels().includes('Close to the Right[off]')) return fail('right-not-greyed-on-the-last-tab', { labels: labels() })
        if (order() !== [term.id, 'e1', 'b1', 'e2', 'e3'].join(',')) return fail('a-dismissed-menu-closed-something')

        // To the right of a file: the page and the files after it go, whatever they are.
        await pickFrom(tabEls(0)[1], 'right')
        await sleep(250)
        trail.push('after close-right: ' + order())
        if (order() !== [term.id, 'e1'].join(',')) return fail('close-right-wrong')

        // Close Others from a file sweeps up the terminal too — an idle one without asking.
        store.getState().openTab(ws, browser('b2'))
        store.getState().openTab(ws, editor('e4'))
        await sleep(300)
        if (!(await idle(term))) return fail('terminal-never-settled-at-a-prompt')
        await pickFrom(tabEls(0)[1], 'others')
        await sleep(400)
        trail.push('after close-others: ' + order())
        if (order() !== 'e1') return fail('close-others-wrong')

        // Selection must never be left pointing at a tab that is gone. Still singular with several
        // groups on screen: it is the active group's active tab, and what Cmd+W acts on.
        const activeGroup = () => row().groups.find(g => g.id === row().activeGroupId) || row().groups[0]
        const active = activeGroup().activeTabId
        if (!order().split(',').includes(active)) return fail('active-tab-dangling', { active })

        // A terminal running something is asked about before a sweep stops it — and the answer
        // here is Cancel, so it, and everything else, must still be there afterwards. It stays on
        // screen until its program is running: only the active tab is mounted, and a terminal
        // hidden before its shell started would never start one.
        const busy = newTerminalTab()
        store.getState().openTab(ws, busy)
        let shell = null
        for (let i = 0; i < 80 && !(shell && shell.paneId); i++) {
          await sleep(250)
          shell = getTerminal(paneKey(busy.id, busy.activeLeafId))
        }
        if (!shell || !shell.paneId || !(await idle(busy))) return fail('busy-terminal-never-started')
        shell.term.input(' sleep 30' + String.fromCharCode(13), true)
        let busyWith = []
        for (let i = 0; i < 40 && busyWith.length === 0; i++) {
          await sleep(250)
          busyWith = await runningIn(liveTab(busy.id))
        }
        trail.push('running in the terminal: ' + JSON.stringify(busyWith.map(r => r.process)))
        if (busyWith.length === 0) return fail('sleep-never-showed-as-running')
        store.getState().openTab(ws, editor('e5'))
        await sleep(300)
        const before = order()
        await pickFrom(tabEls(0)[2], 'others')
        await sleep(600)
        trail.push('after close-others, cancelled: ' + order())
        if (order() !== before) return fail('a-cancelled-sweep-closed-something', { before, after: order() })

        // Aimed at the busy terminal itself, the sweep has nothing else running to ask about.
        await pickFrom(tabEls(0)[1], 'all')
        await sleep(600)
        trail.push('after close-all on the busy terminal: "' + order() + '"')
        if (order() !== '') return fail('close-all-from-the-busy-terminal-left-tabs')

        // --- the split buttons ------------------------------------------------
        // Found by title rather than by position: the strip's actions grow, and an index would
        // start pressing "new terminal" the day one is added before it. Two titles each, because a
        // button tells the truth about what it is about to do — "Split right" and "Split down" for
        // a file, "Move to a new group" and "Move to a new group below" for a terminal.
        const isSplit = (b, down) => {
          const title = (b.title || '').toLowerCase()
          return (title.includes('split') || title.includes('new group')) &&
            (title.includes('down') || title.includes('below')) === down
        }
        const splitButton = (i, down = false) => {
          const strip = strips()[i]
          return strip ? ([...strip.querySelectorAll('button')].find(b => isSplit(b, down)) || null) : null
        }
        // The layout as text, sizes in percent: R50,50(g g) is two groups side by side.
        const shapeOf = (n) => n.kind === 'group' ? 'g'
          : (n.direction === 'row' ? 'R' : 'C') + n.sizes.map(s => Math.round(s * 100)).join(',') +
            '(' + n.children.map(shapeOf).join(' ') + ')'
        const buttonTitles = (i) => {
          const strip = strips()[i]
          return strip ? [...strip.querySelectorAll('button')].map(b => b.title).join(' | ') : ''
        }

        // A file can exist in two columns at once — that is the whole feature — so splitting one
        // COPIES it, and the copy needs an id of its own: the pty handles, the browser plugin's
        // native views and the PDF reader's scroll positions are all keyed by tab id.
        if (!(await reset())) return fail('could-not-clear-the-row')
        store.getState().openTab(ws, editor('s1'))
        await sleep(400)
        if (!splitButton(0)) return fail('no-split-button', { titles: buttonTitles(0) })
        splitButton(0).click()
        await sleep(600)

        trail.push('after splitting a file: ' + row().groups.map(g => g.tabs.length).join('+'))
        if (row().groups.length !== 2) return fail('split-made-no-second-group')
        if (strips().length !== 2) return fail('second-group-has-no-strip', { n: strips().length })
        // The class the positional '.pane' lookups in smoke:scroll and smoke:multirepo depend on.
        if (document.querySelectorAll('.group').length !== 2) {
          return fail('groups-are-not-.group-elements', { n: document.querySelectorAll('.group').length })
        }
        const left = row().groups[0]
        const right = row().groups[1]
        if (left.tabs.length !== 1 || right.tabs.length !== 1) {
          return fail('split-moved-the-file-instead-of-copying-it', { shape: order() })
        }
        if (left.tabs[0].filePath !== right.tabs[0].filePath) return fail('copy-is-a-different-file')
        if (left.tabs[0].id === right.tabs[0].id) {
          return fail('copy-reuses-the-source-tab-id', { id: left.tabs[0].id })
        }
        const across = row().layout
        trail.push('layout after split: ' + shapeOf(across))
        const sum = across.kind === 'split' ? across.sizes.reduce((a, b) => a + b, 0) : 0
        if (across.kind !== 'split' || across.direction !== 'row' || across.sizes.length !== 2 || Math.abs(sum - 1) > 0.001) {
          return fail('sizes-do-not-fill-the-row', { layout: across })
        }

        // A terminal cannot be copied — its ptys are keyed by <tabId>:<leafId>, so two tabs
        // sharing them would put two xterms on one shell — so splitting one MOVES it instead.
        if (!(await reset())) return fail('could-not-clear-the-row')
        store.getState().openTab(ws, editor('m1'))
        const moving = newTerminalTab()
        store.getState().openTab(ws, moving)
        let handle = null
        for (let i = 0; i < 80; i++) {
          await sleep(250)
          handle = getTerminal(paneKey(moving.id, moving.activeLeafId))
          if (handle && handle.paneId) break
        }
        if (!handle || !handle.paneId) return fail('terminal-never-got-a-pty')
        const ptyBefore = handle.paneId
        trail.push('terminal pty before the split: ' + ptyBefore)

        if (!splitButton(0)) return fail('no-split-button-with-a-terminal-active', { titles: buttonTitles(0) })
        splitButton(0).click()
        await sleep(800)
        trail.push('after splitting a terminal: ' + row().groups.map(g => g.tabs.map(t => t.id).join('/')).join(' + '))
        if (row().groups.length !== 2) return fail('terminal-split-made-no-second-group')
        if (row().groups[0].tabs.some(t => t.id === moving.id)) {
          return fail('terminal-was-duplicated-not-moved', { shape: order() })
        }
        if (!row().groups[1].tabs.some(t => t.id === moving.id)) {
          return fail('terminal-did-not-arrive-in-the-new-group', { shape: order() })
        }
        const after = getTerminal(paneKey(moving.id, moving.activeLeafId))
        trail.push('terminal pty after the split: ' + (after ? after.paneId : 'no handle'))
        if (!after || after.paneId !== ptyBefore) {
          return fail('the-move-respawned-the-shell', { before: ptyBefore, after: after ? after.paneId : null })
        }

        // And emptying a group takes the group with it: the width goes back to the survivor, or
        // the row is left not filling the window.
        const closer = tabEls(1)[0].querySelector('.tab__close')
        if (!closer) return fail('no-close-button-in-the-second-strip')
        closer.click()
        await sleep(600)
        trail.push('after closing the last tab of group 1: ' + row().groups.length + ' group(s), ' + shapeOf(row().layout))
        if (row().groups.length !== 1) return fail('emptied-group-survived')
        if (strips().length !== 1) return fail('emptied-group-still-has-a-strip')
        if (row().layout.kind !== 'group') {
          return fail('survivor-did-not-take-the-width-back', { layout: row().layout })
        }

        // Down: the same two answers, with the new group under the old one instead of beside it.
        // Asserted on screen as well as in the store — a column the store believes in and the
        // page lays out as a row would pass every check on the layout alone.
        if (!(await reset())) return fail('could-not-clear-the-row')
        store.getState().openTab(ws, editor('d1'))
        await sleep(400)
        if (!splitButton(0, true)) return fail('no-split-down-button', { titles: buttonTitles(0) })
        splitButton(0, true).click()
        await sleep(600)
        trail.push('after splitting a file down: ' + shapeOf(row().layout))
        if (shapeOf(row().layout) !== 'C50,50(g g)') return fail('split-down-made-no-column', { layout: row().layout })
        const [upper, lower] = row().groups
        if (upper.tabs[0].filePath !== lower.tabs[0].filePath || upper.tabs[0].id === lower.tabs[0].id) {
          return fail('split-down-did-not-copy-the-file', { shape: order() })
        }
        if (row().activeGroupId !== lower.id) return fail('the-lower-group-did-not-take-the-focus')
        const [above, below] = strips().map(s => s.getBoundingClientRect())
        trail.push('strips at y=' + Math.round(above.top) + ' and y=' + Math.round(below.top))
        if (!(below.top >= above.bottom && Math.abs(below.left - above.left) < 2)) {
          return fail('the-lower-group-is-not-below', { above, below })
        }
        if (!document.querySelector('.groups--column > [role="separator"][aria-orientation="horizontal"]')) {
          return fail('no-divider-across-the-column')
        }

        // Right, from the lower group, nests a row inside the column, under the upper group.
        splitButton(1).click()
        await sleep(600)
        trail.push('after splitting the lower group right: ' + shapeOf(row().layout))
        if (shapeOf(row().layout) !== 'C50,50(g R50,50(g g))') return fail('right-in-a-column-did-not-nest-a-row')
        const boxes = strips().map(s => s.getBoundingClientRect())
        if (boxes.length !== 3 || !(boxes[2].left >= boxes[1].right && Math.abs(boxes[2].top - boxes[1].top) < 2 &&
            boxes[1].top >= boxes[0].bottom)) {
          return fail('the-nested-row-is-not-laid-out-as-one', { boxes })
        }

        // A terminal moves down rather than being copied, and keeps its shell.
        if (!(await reset())) return fail('could-not-clear-the-row')
        store.getState().openTab(ws, editor('m2'))
        const sinking = newTerminalTab()
        store.getState().openTab(ws, sinking)
        let sinkingHandle = null
        for (let i = 0; i < 80; i++) {
          await sleep(250)
          sinkingHandle = getTerminal(paneKey(sinking.id, sinking.activeLeafId))
          if (sinkingHandle && sinkingHandle.paneId) break
        }
        if (!sinkingHandle || !sinkingHandle.paneId) return fail('second-terminal-never-got-a-pty')
        const sinkingPty = sinkingHandle.paneId
        if (!splitButton(0, true)) return fail('no-split-down-button-with-a-terminal-active', { titles: buttonTitles(0) })
        splitButton(0, true).click()
        await sleep(800)
        trail.push('after moving a terminal down: ' + shapeOf(row().layout) + ' ' + row().groups.map(g => g.tabs.map(t => t.id).join('/')).join(' + '))
        if (shapeOf(row().layout) !== 'C50,50(g g)') return fail('terminal-move-down-made-no-column')
        if (row().groups[0].tabs.some(t => t.id === sinking.id) || !row().groups[1].tabs.some(t => t.id === sinking.id)) {
          return fail('terminal-did-not-move-down', { shape: order() })
        }
        const sunk = getTerminal(paneKey(sinking.id, sinking.activeLeafId))
        if (!sunk || sunk.paneId !== sinkingPty) {
          return fail('the-move-down-respawned-the-shell', { before: sinkingPty, after: sunk ? sunk.paneId : null })
        }

        // Closing the lower group's last tab gives the upper group the whole column back. Once its
        // shell has settled, so the close is not a question about a program still starting.
        if (!(await idle(sinking))) return fail('moved-terminal-never-settled-at-a-prompt')
        const sinker = tabEls(1)[0] && tabEls(1)[0].querySelector('.tab__close')
        if (!sinker) return fail('no-close-button-in-the-lower-strip')
        sinker.click()
        await sleep(600)
        trail.push('after closing the lower group: ' + shapeOf(row().layout))
        if (row().layout.kind !== 'group' || strips().length !== 1) return fail('the-column-did-not-collapse')

        window.__rigee.menus.answer = null
        return JSON.stringify({ ok: true, trail, active })
      })()`,
      true
    )) as string
    console.log('[smoke:tabs]', result)
    if (!JSON.parse(result).ok) { app.exit(1); return }

    /*
     * The divider across a column, dragged for real. A splitter only follows a pointer it has
     * captured, and capture only holds while a button is really down — so a drag dispatched from
     * inside the page moves nothing. This one goes through Chromium's input pipeline, as the mouse
     * does, and the boundary must follow it by the column's height, not the row's width.
     */
    const before = (await wc.executeJavaScript(
      `(async () => {
        const { store } = window.__rigee
        const ws = store.getState().activeWorkspaceId
        store.getState().splitTab(ws, undefined, 'down')
        await new Promise(r => setTimeout(r, 600))
        const divider = document.querySelector('.groups--column > [role="separator"]')
        if (!divider) return null
        const r = divider.getBoundingClientRect()
        return {
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
          height: divider.parentElement.getBoundingClientRect().height,
          sizes: store.getState().rowsByWorkspace[ws].layout.sizes
        }
      })()`,
      true
    )) as { x: number; y: number; height: number; sizes: number[] } | null
    if (!before) {
      console.log('[smoke:tabs] drag: no divider across the column after splitting down')
      app.exit(1)
      return
    }
    wc.sendInputEvent({ type: 'mouseDown', x: before.x, y: before.y, button: 'left', clickCount: 1 })
    for (const dy of [30, 60, 90, 120]) {
      wc.sendInputEvent({ type: 'mouseMove', x: before.x, y: before.y + dy, modifiers: ['leftbuttondown'] })
      await new Promise((r) => setTimeout(r, 30))
    }
    wc.sendInputEvent({ type: 'mouseUp', x: before.x, y: before.y + 120, button: 'left', clickCount: 1 })
    await new Promise((r) => setTimeout(r, 300))
    const after = (await wc.executeJavaScript(
      `(() => { const s = window.__rigee.store.getState(); return s.rowsByWorkspace[s.activeWorkspaceId].layout.sizes })()`,
      true
    )) as number[] | undefined
    const want = 0.5 + 120 / before.height
    const dragOk = !!after && Math.abs((after[0] ?? 0) - want) < 0.01
    console.log('[smoke:tabs] drag', JSON.stringify({ ok: dragOk, before: before.sizes, after, want, height: before.height }))
    app.exit(dragOk ? 0 : 1)
  } catch (err) {
    console.error('[smoke:tabs] threw:', err)
    app.exit(1)
  }
}

/**
 * End-to-end check of filing workspaces under the folder Settings names for them.
 *
 * Through the real UI where there is one: the General page sets the folder, and "Save Workspace
 * As…" then asks only for a name and writes `<folder>/<name>/<name>.code-workspace` listing the
 * workspace's folders. Then main's side of it directly, where the UI would not let a test get: a
 * second save of the same workspace asks nothing, saving over ANOTHER workspace's file asks first
 * (answered Cancel, so that file must come through untouched), and a name that would climb out of
 * the folder is refused whatever the sidebar thought of it.
 *
 * Then what a saved workspace changes about terminals, asking each pane's process where it is. A
 * terminal in the saved workspace starts in the folder its file is in, without a word. One opened
 * in a workspace never saved asks first, and nothing has started while it asks: Not Now starts it
 * in the workspace's folder; the next terminal asks again, and saving from the question starts it
 * in the folder the file went to; Don't remind me again starts it and is kept in Settings, and the
 * next terminal does not ask. A workspace whose file has gone starts its terminals at home rather
 * than flashing a tab that dies. A pane restored with the directory its shell was last in starts
 * there — or, that folder gone, where its tab would start it.
 *
 * And the menu a workspace opens on right-click: Add Folder on a saved workspace that is not the
 * active one adds it there — without switching to it — and to the file, whose hand-written
 * comment and setting survive; Save Workspace As… opens the name form for the workspace clicked;
 * Scratch has nothing to add or remove. The folder picker is answered by RIGEE_SMOKE_PICK_FOLDER.
 * Remove Folder from Workspace, on that folder in the workspace's tree, takes it out of the file
 * again with the comment and setting still there, leaves it on disk, and leaves the keyboard on a
 * row still in the tree; the workspace's own folder does not offer it.
 * And a folder's own menu in the explorer: Open in Terminal Tab starts in that folder, not where the
 * workspace's terminals would, and does not stop to ask about saving; Open in Terminal Split adds a
 * pane to the terminal on screen that starts in the folder rather than where its neighbour is, and
 * two more make a grid of four — the left pane split down, then the right — not a row. A fifth,
 * split in while a pane is zoomed, ends the zoom and starts on screen; so does a pane picked from
 * outside, and going back to the pane that was zoomed does not zoom it again.
 * The tree keeps up with the disk: a file written or deleted from outside appears or goes by
 * itself, and the Refresh button reads folders again where the watcher does not look (.git).
 * And a saved workspace's tree is headed by its own folder, the one its file is in: marked as the
 * workspace's and divided from the repos, it lists the file and keeps up with the disk like any
 * other, opens on first sight with them, and is shown once when the file lists it too.
 * Rename Workspace…, from the same menu: one never saved only changes its name, as its form says.
 * A saved one's form says where the file will go as the name is typed, refusing a name already
 * filed before Rename can be pressed; renamed, its file and folder go together, the file's text as
 * it was, the other workspace opened on the same file follows without taking the name, a tab on the
 * file follows, and a new terminal starts in the renamed folder. A change of case renames too.
 * Main refuses a file that has gone, unsaved changes in what would move and a name that climbs; a
 * file saved in a repo is renamed where it is, and the repo stays as it was.
 *
 * With RIGEE_SHOT_DIR set it also photographs the General page, the name form, the head of the
 * explorer and the question a new terminal asks, which are reviewed by looking at them.
 */
async function runWorkspaceFilesSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const root = join(app.getPath('userData'), 'workspace-files')
  const filed = join(root, 'Workspaces')
  const repos = [join(root, 'repo-a'), join(root, 'repo-b')]
  for (const dir of repos) mkdirSync(dir, { recursive: true })
  // Made before the tree first reads repo-a: the explorer's watcher ignores .git, the folder itself
  // included, and the refresh stage needs one already listed.
  mkdirSync(join(repos[0]!, '.git'), { recursive: true })
  const target = join(filed, 'myworkspace', 'myworkspace.code-workspace')
  process.env.RIGEE_SMOKE_REPLACE_ANSWER = 'cancel'
  const trail: string[] = []
  const js = async <T>(code: string): Promise<T> => (await wc.executeJavaScript(code, true)) as T
  const shoot = async (name: string): Promise<void> => {
    const dir = process.env.RIGEE_SHOT_DIR
    if (!dir) return
    const image = await wc.capturePage()
    writeFileSync(join(dir, `${name}.png`), image.toPNG())
    trail.push(`photographed ${name}`)
  }
  const finish = (ok: boolean, stage: string, extra?: unknown): void => {
    console.log('[smoke:workspacefiles]', JSON.stringify({ ok, stage, trail, ...(extra ? { extra } : {}) }))
    app.exit(ok ? 0 : 1)
  }
  // A React text box takes a value through its prototype's setter and an input event, as typing would.
  const helpers = `
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const { store, getTerminal, paneKey, menus } = window.__rigee
    const type = (el, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value)
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    const until = async (test, ms = 8000) => {
      for (let waited = 0; waited < ms; waited += 100) { const v = test(); if (v) return v; await sleep(100) }
      return null
    }
    const activeTab = () => {
      const s = store.getState()
      const row = s.rowsByWorkspace[s.activeWorkspaceId]
      const group = row && row.groups.find(g => g.id === row.activeGroupId)
      return group && group.tabs.find(t => t.id === group.activeTabId)
    }
    // The tab strip's button, which is how a person opens one.
    const newTerminal = async () => {
      const before = activeTab()?.id
      document.querySelector('.tabstrip__actions button[title="New terminal"]').click()
      return until(() => { const t = activeTab(); return t && t.kind === 'terminal' && t.id !== before ? t : null })
    }
    const startedPane = (tab) => until(() => getTerminal(paneKey(tab.id, tab.activeLeafId))?.paneId, 15000)
    const button = (root, text) => [...root.querySelectorAll('button')].find(b => b.textContent.includes(text))
    const row = (label) => [...document.querySelectorAll('.row')].find(r => r.querySelector('.row__label')?.textContent === label)`
  /** Where a pane's process is, as the operating system says: the question a split asks too. */
  const whereIs = async (paneId: string | undefined): Promise<string | null> => {
    const at = paneId ? await ptys?.cwdOf(paneId) : null
    return at ? realpathSync(at) : null
  }
  const readDoc = (): { settings?: { remindToSaveWorkspace?: boolean } } => {
    try { return JSON.parse(readFileSync(join(app.getPath('userData'), 'workspaces.json'), 'utf8')) } catch { return {} }
  }

  try {
    // --- Settings: the General page ------------------------------------------------
    const page = await js<{ ok: boolean; stage?: string; note?: string }>(`(async () => {
      ${helpers}
      if (!(await until(() => store.getState().ready, 15000))) return { ok: false, stage: 'never-ready' }
      store.getState().setSettingsOpen(true)
      const general = await until(() => [...document.querySelectorAll('.settings__tab')].find(b => b.textContent === 'General'))
      if (!general) return { ok: false, stage: 'no-general-page' }
      general.click()
      const box = await until(() => document.querySelector('.settings__path'))
      if (!box) return { ok: false, stage: 'no-folder-box' }
      if (document.activeElement !== box) return { ok: false, stage: 'folder-box-does-not-have-the-keyboard' }
      type(box, 'relative/path')
      await sleep(150)
      const refused = document.querySelector('.settings__note--error')?.textContent || ''
      if (!refused) return { ok: false, stage: 'relative-folder-not-refused' }
      type(box, ${JSON.stringify(filed)})
      await sleep(150)
      // The folder's own note, under its field: the language above it has a note of its own.
      return { ok: true, note: box.closest('.settings__field')?.nextElementSibling?.textContent || '' }
    })()`)
    if (!page.ok) return finish(false, page.stage ?? 'settings')
    trail.push(`General page says: ${page.note}`)
    if (!page.note?.includes(target)) return finish(false, 'example-path-wrong', page.note)
    await shoot('settings-general')

    await js(`(async () => {
      ${helpers}
      document.querySelector('.modal__actions .btn--primary').click()
      await until(() => !store.getState().settingsOpen)
    })()`)
    // The dialog sends the save and closes without waiting for it, so the document gets a moment.
    let onDisk: { settings?: { workspaceFilesDir?: string } } = {}
    for (let i = 0; i < 20 && onDisk.settings?.workspaceFilesDir !== filed; i++) {
      await new Promise((r) => setTimeout(r, 100))
      try { onDisk = JSON.parse(readFileSync(join(app.getPath('userData'), 'workspaces.json'), 'utf8')) } catch { /* not yet */ }
    }
    trail.push(`settings on disk: ${JSON.stringify(onDisk.settings)}`)
    if (onDisk.settings?.workspaceFilesDir !== filed) return finish(false, 'folder-not-saved')

    // --- Save Workspace As…: only a name ------------------------------------------------
    const form = await js<{ ok: boolean; stage?: string; initial?: string; path?: string }>(`(async () => {
      ${helpers}
      store.getState().addWorkspace({
        id: 'ws-files', name: 'repo-a', createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: ${JSON.stringify(repos)}.map(path => ({ path, name: path.split('/').pop(), isGitRepo: false, repoRoot: null }))
      })
      await sleep(300)
      const plus = document.querySelector('.section-header button[title="Open…"]')
      if (!plus) return { ok: false, stage: 'no-open-button' }
      plus.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      const item = await until(() => [...document.querySelectorAll('.menu__item')].find(b => b.textContent.includes('Save Workspace As')))
      if (!item) return { ok: false, stage: 'no-save-as-item' }
      item.click()
      const input = await until(() => document.querySelector('.saveas input'))
      if (!input) return { ok: false, stage: 'name-form-never-appeared' }
      const initial = input.value
      type(input, 'my/work')
      await sleep(150)
      if (!document.querySelector('.saveas__error')) return { ok: false, stage: 'separator-in-name-not-refused' }
      type(input, 'myworkspace')
      await sleep(150)
      return { ok: true, initial, path: document.querySelector('.saveas__path')?.textContent || '' }
    })()`)
    if (!form.ok) return finish(false, form.stage ?? 'form')
    trail.push(`name form opened with "${form.initial}", would write ${form.path}`)
    if (form.initial !== 'repo-a') return finish(false, 'name-form-did-not-start-from-the-workspace-name')
    if (form.path !== target) return finish(false, 'name-form-path-wrong', form.path)
    await shoot('save-as-form')

    const saved = await js<{ ok: boolean; stage?: string; name?: string; filePath?: string }>(`(async () => {
      ${helpers}
      document.querySelector('.saveas input').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      const ws = await until(() => store.getState().workspaces.find(w => w.id === 'ws-files' && w.filePath))
      if (!ws) return { ok: false, stage: 'enter-did-not-save' }
      if (document.querySelector('.saveas')) return { ok: false, stage: 'name-form-stayed-open' }
      return { ok: true, name: ws.name, filePath: ws.filePath }
    })()`)
    if (!saved.ok) return finish(false, saved.stage ?? 'save')
    trail.push(`saved as "${saved.name}" at ${saved.filePath}`)
    if (saved.filePath !== target || saved.name !== 'myworkspace') return finish(false, 'saved-in-the-wrong-place', saved)
    const written = parseWorkspaceFile(readFileSync(target, 'utf8'), target)
    trail.push(`file lists ${written.folders.map((f) => f.path).join(', ')}`)
    if (written.name !== 'myworkspace' || written.folders.map((f) => f.path).join() !== repos.join()) {
      return finish(false, 'file-content-wrong', written)
    }

    // --- main's side ------------------------------------------------------------------
    const folders = repos.map((path) => ({ path, name: basename(path) }))
    const before = readFileSync(target, 'utf8')
    const outcomes = await js<{ again: unknown; other: unknown; climb: string }>(`(async () => {
      const save = (args) => window.rigee.invoke('workspace:saveWorkspaceFile', args)
      const folders = ${JSON.stringify(folders)}
      const again = await save({ name: 'myworkspace', folders, location: 'named', current: ${JSON.stringify(target)} })
      const other = await save({ name: 'myworkspace', folders: folders.slice(1), location: 'named', current: null })
      const climb = await save({ name: '../escape', folders, location: 'named' }).then(() => '', (e) => String(e && e.message || e))
      return { again, other, climb }
    })()`)
    trail.push(`saved again: ${JSON.stringify(outcomes.again)}; another workspace, same name: ${JSON.stringify(outcomes.other)}; ../escape: ${outcomes.climb}`)
    if (outcomes.again !== target) return finish(false, 'resaving-its-own-file-asked-or-failed')
    if (outcomes.other !== null || readFileSync(target, 'utf8') !== before) return finish(false, 'replaced-another-workspaces-file-without-asking')
    if (!outcomes.climb || existsSync(join(filed, '..', 'escape'))) return finish(false, 'a-climbing-name-was-not-refused')

    // --- terminals: a saved workspace's start in its folder -------------------------------
    const saved1 = await js<{ ok: boolean; stage?: string; paneId?: string }>(`(async () => {
      ${helpers}
      store.getState().setActiveWorkspace('ws-files')
      // A beat for the strip to render for it: its button opens into the workspace it was drawn for.
      await sleep(300)
      const tab = await newTerminal()
      if (!tab) return { ok: false, stage: 'no-terminal-tab' }
      const paneId = await startedPane(tab)
      if (document.querySelector('.saveprompt')) return { ok: false, stage: 'a-saved-workspace-asked-to-be-saved' }
      return paneId ? { ok: true, paneId } : { ok: false, stage: 'saved-workspace-terminal-never-started' }
    })()`)
    if (!saved1.ok) return finish(false, saved1.stage ?? 'saved-terminal')
    const savedAt = await whereIs(saved1.paneId)
    trail.push(`a terminal in the saved workspace started in ${savedAt}`)
    if (savedAt !== realpathSync(dirname(target))) return finish(false, 'saved-workspace-terminal-not-in-its-folder', savedAt)

    // --- the explorer: headed by the workspace's own folder -------------------------------------
    // The folder that terminal just started in is first in the tree, marked as the workspace's, with
    // the repos after a divider, and it is a folder like the rest: it opens, lists the workspace
    // file, and keeps up with the disk. It appeared when the workspace was saved, after the tree had
    // opened the repos on first sight, so it starts shut, as any folder added later does.
    const exploreRow = `const explorerRow = (name) => [...document.querySelectorAll('.explorer__body .row')]
      .find(r => r.querySelector('.row__label')?.textContent === name)`
    const seen = async (name: string, present: boolean, ms = 4000): Promise<boolean> =>
      js<boolean>(`(async () => { ${helpers}; ${exploreRow}
        return !!(await until(() => ${present ? '' : '!'}explorerRow(${JSON.stringify(name)}), ${ms})) })()`)
    const tree = `
      const tree = () => [...document.querySelectorAll('.explorer__body .row')]
      const label = (r) => r?.querySelector('.row__label')?.textContent ?? null
      const head = () => tree()[0]?.classList.contains('explorer__own') ? tree()[0] : null
      const afterDivider = () => label(document.querySelector('.explorer__divider')?.nextElementSibling)`
    const ownDir = dirname(target)
    const headed = await js<{ ok: boolean; stage?: string; name?: string | null; tag?: string; title?: string; after?: string | null }>(`(async () => {
      ${helpers}; ${tree}; ${exploreRow}
      const own = await until(head)
      if (!own) return { ok: false, stage: 'tree-not-headed-by-the-workspace-folder', name: label(tree()[0]) }
      if (document.querySelectorAll('.explorer__own').length !== 1) return { ok: false, stage: 'more-than-one-own-folder' }
      if (explorerRow('myworkspace.code-workspace')) return { ok: false, stage: 'own-folder-opened-over-a-remembered-tree' }
      own.click()
      if (!(await until(() => explorerRow('myworkspace.code-workspace')))) return { ok: false, stage: 'own-folder-does-not-list-the-workspace-file' }
      return { ok: true, name: label(own), tag: own.querySelector('.explorer__tag')?.textContent, title: own.title, after: afterDivider() }
    })()`)
    if (!headed.ok) return finish(false, headed.stage ?? 'own-folder', headed.name)
    trail.push(`the tree is headed by "${headed.name}", tagged ${headed.tag}, then "${headed.after}"; opened, it lists the workspace file`)
    if (headed.name !== 'myworkspace' || headed.tag !== 'Workspace' || headed.after !== 'repo-a') return finish(false, 'own-folder-drawn-wrong', headed)
    if (headed.title?.split('\n')[0] !== ownDir) return finish(false, 'own-folder-hover-names-the-wrong-path', headed.title)
    await shoot('explorer-own-folder')
    const noted = join(ownDir, 'written-by-an-agent.md')
    writeFileSync(noted, 'notes\n')
    if (!(await seen('written-by-an-agent.md', true))) return finish(false, 'a-file-in-the-own-folder-never-appeared')
    rmSync(noted)
    if (!(await seen('written-by-an-agent.md', false))) return finish(false, 'a-file-deleted-from-the-own-folder-stayed')
    trail.push('a file written into it from outside appeared by itself, and went when deleted')

    // Opened afresh, the workspace's folder opens with its repos. And a file that lists the folder it
    // is in — `"path": "."` — shows that folder once, at the head, rather than again among the rest.
    const reopened = await js<{ ok: boolean; stage?: string; open?: string[] }>(`(async () => {
      ${helpers}; ${tree}; ${exploreRow}
      store.getState().addWorkspace({
        id: 'ws-reopened', name: 'reopened', filePath: ${JSON.stringify(target)}, createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: [{ path: ${JSON.stringify(repos[1])}, name: 'repo-b', isGitRepo: false, repoRoot: null }]
      })
      const open = await until(() => store.getState().pluginStateByWorkspace['ws-reopened']?.['${EXPLORER_PLUGIN_ID}']?.expandedDirs)
      if (!open) return { ok: false, stage: 'first-sight-opened-nothing' }
      if (!(await until(() => explorerRow('myworkspace.code-workspace')))) return { ok: false, stage: 'first-sight-did-not-show-the-own-folder-open' }
      return { ok: true, open: open.slice().sort() }
    })()`)
    if (!reopened.ok) return finish(false, reopened.stage ?? 'own-folder-first-sight')
    trail.push(`opened afresh, the tree opened ${reopened.open?.join(', ')}`)
    if (reopened.open?.join() !== [ownDir, repos[1]!].sort().join()) return finish(false, 'first-sight-opened-the-wrong-folders', reopened.open)
    const inside = await js<{ ok: boolean; stage?: string; name?: string | null; times?: number; after?: string | null }>(`(async () => {
      ${helpers}; ${tree}
      store.getState().addWorkspace({
        id: 'ws-inside', name: 'inside', filePath: ${JSON.stringify(join(repos[1]!, 'inside.code-workspace'))},
        createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: ${JSON.stringify(repos)}.map(path => ({ path, name: path.split('/').pop(), isGitRepo: false, repoRoot: null }))
      })
      const own = await until(() => label(head()) === 'repo-b' && head())
      if (!own) return { ok: false, stage: 'listed-own-folder-not-at-the-head', name: label(tree()[0]) }
      return { ok: true, name: label(own), times: tree().filter(r => label(r) === 'repo-b').length, after: afterDivider() }
    })()`)
    if (!inside.ok) return finish(false, inside.stage ?? 'own-folder-listed', inside.name)
    trail.push(`a file inside one of its folders: headed by "${inside.name}", shown ${inside.times} time(s), then "${inside.after}"`)
    if (inside.times !== 1 || inside.after !== 'repo-a') return finish(false, 'listed-own-folder-shown-twice', inside)

    // --- an unsaved workspace asks first; Not Now ----------------------------------------
    const skipped = await js<{ ok: boolean; stage?: string; initial?: string; path?: string; paneId?: string }>(`(async () => {
      ${helpers}
      store.getState().addWorkspace({
        id: 'ws-unsaved', name: 'repo-b', createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: [{ path: ${JSON.stringify(repos[1])}, name: 'repo-b', isGitRepo: false, repoRoot: null }]
      })
      await sleep(300)
      const tab = await newTerminal()
      if (!tab) return { ok: false, stage: 'no-terminal-tab' }
      const prompt = await until(() => document.querySelector('.saveprompt'))
      if (!prompt) return { ok: false, stage: 'unsaved-workspace-did-not-ask' }
      const input = prompt.querySelector('input')
      if (!input) return { ok: false, stage: 'question-has-no-name-field' }
      if (document.activeElement !== input) return { ok: false, stage: 'question-does-not-have-the-keyboard' }
      await sleep(500)
      // The question comes BEFORE the shell, which is the only way the shell can start in the
      // folder the answer creates.
      if (getTerminal(paneKey(tab.id, tab.activeLeafId)) || document.querySelector('.term__pane')) {
        return { ok: false, stage: 'shell-started-before-the-answer' }
      }
      const initial = input.value
      const path = prompt.querySelector('.saveas__path')?.textContent || ''
      const notNow = button(prompt, 'Not Now')
      if (!notNow) return { ok: false, stage: 'no-not-now' }
      notNow.click()
      const paneId = await startedPane(tab)
      if (!paneId) return { ok: false, stage: 'not-now-did-not-start-the-shell' }
      return { ok: true, initial, path, paneId }
    })()`)
    if (!skipped.ok) return finish(false, skipped.stage ?? 'not-now')
    const skippedAt = await whereIs(skipped.paneId)
    trail.push(`asked with "${skipped.initial}" toward ${skipped.path}; Not Now started it in ${skippedAt}`)
    if (skipped.initial !== 'repo-b' || skipped.path !== join(filed, 'repo-b', 'repo-b.code-workspace')) {
      return finish(false, 'question-offered-the-wrong-name', skipped)
    }
    if (skippedAt !== realpathSync(repos[1]!)) return finish(false, 'not-now-started-somewhere-else', skippedAt)

    // --- the next terminal asks again; saving from the question -----------------------------
    const answered = await js<{ ok: boolean; stage?: string; name?: string; filePath?: string; paneId?: string }>(`(async () => {
      ${helpers}
      const tab = await newTerminal()
      if (!tab) return { ok: false, stage: 'no-terminal-tab' }
      const prompt = await until(() => document.querySelector('.saveprompt'))
      if (!prompt) return { ok: false, stage: 'did-not-ask-again' }
      const input = prompt.querySelector('input')
      type(input, 'second')
      await sleep(150)
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      const ws = await until(() => store.getState().workspaces.find(w => w.id === 'ws-unsaved' && w.filePath))
      if (!ws) return { ok: false, stage: 'enter-did-not-save' }
      const paneId = await startedPane(tab)
      if (!paneId) return { ok: false, stage: 'saving-did-not-start-the-shell' }
      if (document.querySelector('.saveprompt')) return { ok: false, stage: 'question-stayed-after-saving' }
      return { ok: true, name: ws.name, filePath: ws.filePath, paneId }
    })()`)
    if (!answered.ok) return finish(false, answered.stage ?? 'save-from-question')
    const secondFile = join(filed, 'second', 'second.code-workspace')
    const answeredAt = await whereIs(answered.paneId)
    trail.push(`asked again; saved as "${answered.name}" at ${answered.filePath}, and started in ${answeredAt}`)
    if (answered.filePath !== secondFile || answered.name !== 'second') return finish(false, 'question-saved-in-the-wrong-place', answered)
    if (parseWorkspaceFile(readFileSync(secondFile, 'utf8'), secondFile).folders.map((f) => f.path).join() !== repos[1]) {
      return finish(false, 'question-wrote-the-wrong-folders')
    }
    if (answeredAt !== realpathSync(dirname(secondFile))) return finish(false, 'saved-terminal-not-in-the-new-folder', answeredAt)
    if ((await whereIs(skipped.paneId)) !== realpathSync(repos[1]!)) return finish(false, 'saving-moved-a-running-terminal')

    // --- Open in Terminal, from a folder in the explorer --------------------------------------
    // A workspace whose terminals would start in repo-b, unsaved so a plain terminal would ask;
    // the folder picked must win, and must not be asked about.
    const opened = await js<{ ok: boolean; stage?: string; offered?: string[]; paneId?: string }>(`(async () => {
      ${helpers}
      store.getState().addWorkspace({
        id: 'ws-explore', name: 'explore', createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: ${JSON.stringify(repos.slice().reverse())}.map(path => ({ path, name: path.split('/').pop(), isGitRepo: false, repoRoot: null }))
      })
      await sleep(400)
      const folder = await until(() => [...document.querySelectorAll('.explorer__body .row')]
        .find(r => r.querySelector('.row__label')?.textContent === 'repo-a'))
      if (!folder) return { ok: false, stage: 'no-explorer-row-for-repo-a' }
      const before = activeTab()?.id
      let offered = null
      menus.answer = (items) => { offered = items; return 'terminal-tab' }
      folder.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const tab = await until(() => { const t = activeTab(); return t && t.kind === 'terminal' && t.id !== before ? t : null })
      menus.answer = null
      if (!offered) return { ok: false, stage: 'folder-right-click-opened-no-menu' }
      const labels = offered.map(i => i.label)
      if (!tab) return { ok: false, stage: 'open-in-terminal-opened-no-tab', offered: labels }
      const paneId = await startedPane(tab)
      if (document.querySelector('.saveprompt')) return { ok: false, stage: 'open-in-terminal-asked-to-save', offered: labels }
      return paneId ? { ok: true, offered: labels, paneId } : { ok: false, stage: 'open-in-terminal-never-started' }
    })()`)
    if (!opened.ok) return finish(false, opened.stage ?? 'open-in-terminal', opened.offered)
    const openedAt = await whereIs(opened.paneId)
    trail.push(`a folder's menu offered ${opened.offered?.join(', ')}; it started in ${openedAt}`)
    if (openedAt !== realpathSync(repos[0]!)) return finish(false, 'open-in-terminal-started-somewhere-else', openedAt)

    // The same folder as a split of the terminal just opened: one more pane in that tab, starting in
    // repo-b — not where the pane it was split from is, which is repo-a.
    const split = await js<{ ok: boolean; stage?: string; paneId?: string }>(`(async () => {
      ${helpers}
      const tab = activeTab()
      const folder = [...document.querySelectorAll('.explorer__body .row')]
        .find(r => r.querySelector('.row__label')?.textContent === 'repo-b')
      if (!tab || !folder) return { ok: false, stage: 'nothing-to-split-or-no-repo-b-row' }
      const count = (t) => JSON.stringify(t.root).split('"kind":"leaf"').length - 1
      menus.answer = () => 'terminal-split'
      folder.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const after = await until(() => { const t = activeTab(); return t && t.id === tab.id && count(t) === 2 ? t : null })
      menus.answer = null
      if (!after) return { ok: false, stage: 'split-from-the-explorer-did-not-split-the-terminal' }
      const paneId = await startedPane(after)
      return paneId ? { ok: true, paneId } : { ok: false, stage: 'split-pane-never-started' }
    })()`)
    if (!split.ok) return finish(false, split.stage ?? 'open-in-split')
    const splitAt = await whereIs(split.paneId)
    trail.push(`Open in Terminal Split put a second pane in that tab, started in ${splitAt}`)
    if (splitAt !== realpathSync(repos[1]!)) return finish(false, 'open-in-split-started-somewhere-else', splitAt)

    // Two more make a grid: the third goes under the left pane and the fourth under the right, where
    // splitting the newest pane each time would make a row of four, each half as wide as the last.
    const grid = await js<{ ok: boolean; stage?: string; shapes: string[]; paneIds: string[] }>(`(async () => {
      ${helpers}
      const tab = activeTab()
      const count = (t) => JSON.stringify(t.root).split('"kind":"leaf"').length - 1
      const shape = (n) => n.kind === 'leaf' ? 'L' : (n.direction === 'row' ? 'R' : 'C') + '(' + n.children.map(shape).join(' ') + ')'
      const shapes = [], paneIds = []
      for (const label of ['repo-a', 'repo-b']) {
        const folder = [...document.querySelectorAll('.explorer__body .row')]
          .find(r => r.querySelector('.row__label')?.textContent === label)
        if (!tab || !folder) return { ok: false, stage: 'nothing-to-split-or-no-row-for-' + label, shapes, paneIds }
        const before = count(activeTab())
        menus.answer = () => 'terminal-split'
        folder.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        const after = await until(() => { const t = activeTab(); return t && t.id === tab.id && count(t) === before + 1 ? t : null })
        menus.answer = null
        if (!after) return { ok: false, stage: 'split-from-the-explorer-did-not-split-again', shapes, paneIds }
        shapes.push(shape(after.root))
        const paneId = await startedPane(after)
        if (!paneId) return { ok: false, stage: 'a-pane-in-the-grid-never-started', shapes, paneIds }
        paneIds.push(paneId)
      }
      return { ok: true, shapes, paneIds }
    })()`)
    if (!grid.ok) return finish(false, grid.stage ?? 'open-in-split-grid', grid.shapes)
    trail.push(`two more Open in Terminal Splits made ${grid.shapes.join(', then ')}`)
    if (grid.shapes.join() !== 'R(C(L L) L),R(C(L L) C(L L))') return finish(false, 'four-panes-are-not-a-grid', grid.shapes)
    const gridAt = await Promise.all(grid.paneIds.map(whereIs))
    if (gridAt.join() !== [repos[0]!, repos[1]!].map((p) => realpathSync(p)).join()) {
      return finish(false, 'a-pane-in-the-grid-started-somewhere-else', gridAt)
    }

    // Zoomed in on one pane, a pane made active from outside still comes into view: the zoom ends.
    // A fifth split in from the explorer — whose shell is waited for, and a pane behind a zoom never
    // starts one — then a pane picked through the store, as following a badge in the side bar picks
    // it. Back on the pane that was zoomed, it is not zoomed again.
    const zoom = await js<{ ok: boolean; stage?: string; shape?: string }>(`(async () => {
      ${helpers}
      const tab = activeTab()
      const mac = navigator.platform.toLowerCase().includes('mac')
      const shape = (n) => n.kind === 'leaf' ? 'L' : (n.direction === 'row' ? 'R' : 'C') + '(' + n.children.map(shape).join(' ') + ')'
      const leafIds = (n) => n.kind === 'leaf' ? [n.id] : n.children.flatMap(leafIds)
      const shown = () => document.querySelectorAll('.term__pane').length
      const zoomed = () => !!document.querySelector('.term__prefix--left')
      const zoomIn = () => {
        const t = activeTab()
        getTerminal(paneKey(t.id, t.activeLeafId)).term.textarea.dispatchEvent(new KeyboardEvent('keydown', Object.assign(
          { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true, cancelable: true }, mac ? { metaKey: true } : { ctrlKey: true })))
        return until(() => zoomed() && shown() === 1)
      }
      const pick = (leafId) => store.getState().updateTab(store.getState().activeWorkspaceId, tab.id, { activeLeafId: leafId })
      if (!tab || leafIds(tab.root).length !== 4) return { ok: false, stage: 'no-grid-to-zoom-in-on' }
      if (!(await zoomIn())) return { ok: false, stage: 'the-zoom-key-did-not-zoom' }

      const folder = [...document.querySelectorAll('.explorer__body .row')]
        .find(r => r.querySelector('.row__label')?.textContent === 'repo-a')
      menus.answer = () => 'terminal-split'
      folder.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const after = await until(() => { const t = activeTab(); return t && t.id === tab.id && leafIds(t.root).length === 5 ? t : null })
      menus.answer = null
      if (!after) return { ok: false, stage: 'split-from-the-explorer-while-zoomed-did-not-split' }
      if (!(await startedPane(after))) return { ok: false, stage: 'a-pane-split-in-while-zoomed-never-started', shape: shape(after.root) }
      if (zoomed() || shown() !== 5) return { ok: false, stage: 'a-pane-split-in-while-zoomed-is-not-on-screen', shape: shape(after.root) }

      const was = after.activeLeafId
      if (!(await zoomIn())) return { ok: false, stage: 'the-zoom-key-did-not-zoom-again' }
      pick(leafIds(after.root)[0])
      if (!(await until(() => !zoomed() && shown() === 5))) return { ok: false, stage: 'a-pane-picked-from-outside-stayed-behind-the-zoom' }
      pick(was)
      await sleep(300)
      if (zoomed() || shown() !== 5) return { ok: false, stage: 'back-on-the-pane-that-was-zoomed-it-zoomed-again' }
      return { ok: true, shape: shape(activeTab().root) }
    })()`)
    if (!zoom.ok) return finish(false, zoom.stage ?? 'zoomed', zoom.shape)
    trail.push(`zoomed, a fifth Open in Terminal Split ended the zoom and started on screen, making ${zoom.shape}; a pane picked from outside ended it too, and going back did not zoom again`)

    // --- the explorer keeps up with the disk -------------------------------------------------
    // Still on ws-explore, whose roots the tree opened on first sight. A file written from outside
    // must appear by itself, and go when it is deleted. Inside .git, which the watcher ignores on
    // purpose, a new file stays out of the tree until Refresh is pressed — which is what proves the
    // button reads again rather than the watcher having done it.
    if (!(await seen('repo-a', true))) return finish(false, 'explorer-shows-no-repo-a')
    if (!(await seen('.git', true))) return finish(false, 'explorer-does-not-list-.git')
    const fresh = join(repos[0]!, 'appeared-from-outside.txt')
    writeFileSync(fresh, 'hello\n')
    if (!(await seen('appeared-from-outside.txt', true))) return finish(false, 'a-new-file-never-appeared-in-the-explorer')
    rmSync(fresh)
    if (!(await seen('appeared-from-outside.txt', false))) return finish(false, 'a-deleted-file-stayed-in-the-explorer')
    trail.push('a file written from outside appeared in the explorer by itself, and went when deleted')
    await js(`(async () => { ${helpers}; ${exploreRow}; explorerRow('.git').click(); await sleep(400) })()`)
    writeFileSync(join(repos[0]!, '.git', 'only-after-refresh'), '')
    if (await seen('only-after-refresh', true, 1500)) return finish(false, 'an-ignored-folder-refreshed-without-the-button')
    await js(`(async () => { document.querySelector('.section-header button[title="Refresh"]').click() })()`)
    if (!(await seen('only-after-refresh', true))) return finish(false, 'refresh-did-not-read-the-folder-again')
    trail.push('inside .git, ignored by the watcher, a new file showed only once Refresh was pressed')

    // --- Don't remind me again ------------------------------------------------------------------
    const quiet = await js<{ ok: boolean; stage?: string; paneId?: string }>(`(async () => {
      ${helpers}
      store.getState().addWorkspace({
        id: 'ws-quiet', name: 'repo-a', createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: [{ path: ${JSON.stringify(repos[0])}, name: 'repo-a', isGitRepo: false, repoRoot: null }]
      })
      await sleep(300)
      const tab = await newTerminal()
      if (!tab) return { ok: false, stage: 'no-terminal-tab' }
      const prompt = await until(() => document.querySelector('.saveprompt'))
      if (!prompt) return { ok: false, stage: 'did-not-ask' }
      const never = button(prompt, 'remind me again')
      if (!never) return { ok: false, stage: 'no-dont-remind' }
      never.click()
      const paneId = await startedPane(tab)
      if (!paneId) return { ok: false, stage: 'dont-remind-did-not-start-the-shell' }
      if (store.getState().settings.remindToSaveWorkspace !== false) return { ok: false, stage: 'reminder-still-on' }
      const next = await newTerminal()
      if (!next) return { ok: false, stage: 'no-second-terminal-tab' }
      const nextPane = await startedPane(next)
      if (document.querySelector('.saveprompt')) return { ok: false, stage: 'asked-after-being-told-not-to' }
      return nextPane ? { ok: true, paneId } : { ok: false, stage: 'unasked-terminal-never-started' }
    })()`)
    if (!quiet.ok) return finish(false, quiet.stage ?? 'dont-remind')
    const quietAt = await whereIs(quiet.paneId)
    let quietDoc = readDoc()
    for (let i = 0; i < 20 && quietDoc.settings?.remindToSaveWorkspace !== false; i++) {
      await new Promise((r) => setTimeout(r, 100))
      quietDoc = readDoc()
    }
    trail.push(`Don't remind me again started it in ${quietAt}; settings on disk: ${JSON.stringify(quietDoc.settings)}`)
    if (quietAt !== realpathSync(repos[0]!)) return finish(false, 'dont-remind-started-somewhere-else', quietAt)
    if (quietDoc.settings?.remindToSaveWorkspace !== false) return finish(false, 'dont-remind-not-saved')

    // --- a workspace whose file has gone --------------------------------------------------------
    const gone = await js<{ ok: boolean; stage?: string; paneId?: string }>(`(async () => {
      ${helpers}
      store.getState().addWorkspace({
        id: 'ws-gone', name: 'gone', filePath: '/nonexistent-rigee-smoke/gone/gone.code-workspace',
        createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: [{ path: ${JSON.stringify(repos[0])}, name: 'repo-a', isGitRepo: false, repoRoot: null }]
      })
      await sleep(300)
      const tab = await newTerminal()
      if (!tab) return { ok: false, stage: 'no-terminal-tab' }
      const paneId = await startedPane(tab)
      return paneId ? { ok: true, paneId } : { ok: false, stage: 'terminal-never-started' }
    })()`)
    if (!gone.ok) return finish(false, gone.stage ?? 'gone')
    await new Promise((r) => setTimeout(r, 500))
    const goneAt = await whereIs(gone.paneId)
    trail.push(`with its file gone, a terminal started in ${goneAt}`)
    if (goneAt !== realpathSync(homedir())) return finish(false, 'a-gone-folder-did-not-start-at-home', goneAt)
    // Its tree still heads with the folder, and says in one line under it that the folder has gone.
    const goneTree = await js<{ name: string | null; says: boolean }>(`(async () => {
      ${helpers}; ${tree}; ${exploreRow}
      const says = !!(await until(() => label(head()) === 'gone' && explorerRow('This folder is no longer there.')))
      return { name: label(head()), says }
    })()`)
    trail.push(`its tree is headed by "${goneTree.name}", which says ${goneTree.says ? 'it is no longer there' : 'nothing'}`)
    if (goneTree.name !== 'gone' || !goneTree.says) return finish(false, 'a-gone-own-folder-not-said-so', goneTree)

    // --- a pane comes back where its shell was ----------------------------------------------------
    // As a tab comes back from disk: leaves with no shell, each with the directory its last one was
    // in. One in repo-b starts there, where its tab alone would start it in repo-a, and its leaf says
    // so; one whose directory has gone since starts in the tab's folder rather than at home.
    const restored = await js<{ ok: boolean; stage?: string; paneIds?: string[]; kept?: string }>(`(async () => {
      ${helpers}
      store.getState().setActiveWorkspace('ws-quiet')
      await sleep(300)
      const paneIds = []
      let kept
      for (const cwd of [${JSON.stringify(repos[1])}, '/nonexistent-rigee-smoke/moved-away']) {
        const fresh = window.__rigee.newTerminalTab()
        const tab = { ...fresh, root: { ...fresh.root, cwd } }
        store.getState().openTab('ws-quiet', tab)
        const paneId = await startedPane(tab)
        if (!paneId) return { ok: false, stage: 'restored-pane-never-started' }
        paneIds.push(paneId)
        kept ??= store.getState().rowsByWorkspace['ws-quiet'].groups.flatMap(g => g.tabs).find(t => t.id === tab.id)?.root.cwd
      }
      return { ok: true, paneIds, kept }
    })()`)
    if (!restored.ok) return finish(false, restored.stage ?? 'restored')
    const restoredAt = await Promise.all(restored.paneIds!.map(whereIs))
    trail.push(`restored panes started in ${restoredAt.join(' and ')}`)
    if (restoredAt[0] !== realpathSync(repos[1]!) || restored.kept !== repos[1]) {
      return finish(false, 'restored-pane-not-where-its-shell-was', { restoredAt, kept: restored.kept })
    }
    if (restoredAt[1] !== realpathSync(repos[0]!)) return finish(false, 'restored-pane-with-a-gone-folder-not-in-the-tabs', restoredAt)

    // --- right-click: Add Folder, on a saved workspace that is not the active one ---------------
    // Hand-edited first, the way people keep these files: a note, and a setting.
    writeFileSync(
      target,
      readFileSync(target, 'utf8')
        .replace('{\n', '{\n  // kept by hand\n')
        .replace('"settings": {}', '"settings": { "files.exclude": { "**/.git": true } }')
    )
    const repoC = join(root, 'repo-c')
    mkdirSync(repoC, { recursive: true })
    process.env.RIGEE_SMOKE_PICK_FOLDER = repoC
    const added = await js<{ ok: boolean; stage?: string; labels?: string[] }>(`(async () => {
      ${helpers}
      const active = store.getState().activeWorkspaceId
      let offered = null
      menus.answer = (items) => { offered = items; return 'add-folder' }
      const target = row('myworkspace')
      if (!target) return { ok: false, stage: 'no-row-for-the-saved-workspace' }
      target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const ws = await until(() => store.getState().workspaces.find(w => w.id === 'ws-files' && w.folders.length === 3))
      menus.answer = null
      if (!offered) return { ok: false, stage: 'right-click-opened-no-menu' }
      const labels = offered.filter(i => i.kind === 'item').map(i => i.label + (i.enabled === false ? ' (greyed)' : ''))
      if (!ws) return { ok: false, stage: 'folder-not-added', labels }
      if (store.getState().activeWorkspaceId !== active) return { ok: false, stage: 'right-click-switched-workspace', labels }
      return { ok: true, labels }
    })()`)
    if (!added.ok) return finish(false, added.stage ?? 'menu-add-folder', added.labels)
    trail.push(`a saved workspace's menu offered ${added.labels?.join(', ')}`)
    if (!['Add Folder to Workspace…', 'Save Workspace As…', 'Rename Workspace…'].every((l) => added.labels?.includes(l))) {
      return finish(false, 'menu-lacks-add-folder-save-as-or-rename', added.labels)
    }
    let grown = ''
    for (let i = 0; i < 30 && !grown.includes('repo-c'); i++) {
      await new Promise((r) => setTimeout(r, 100))
      grown = readFileSync(target, 'utf8')
    }
    const grownFolders = parseWorkspaceFile(grown, target).folders.map((f) => f.path)
    trail.push(`its file now lists ${grownFolders.join(', ')}`)
    if (grownFolders.join() !== [...repos, repoC].join()) return finish(false, 'folder-not-added-to-the-file', grown)
    if (!grown.includes('// kept by hand') || !grown.includes('"files.exclude": { "**/.git": true }')) {
      return finish(false, 'adding-a-folder-lost-what-was-in-the-file', grown)
    }

    // --- right-click a folder in the explorer: Remove Folder from Workspace ---------------------
    // The same workspace, now on screen. Its own folder at the head of the tree offers no such thing;
    // repo-c does, and taking it out takes it out of the file, the note and the setting kept, while
    // the folder itself stays on disk and the keyboard goes to a row that is still there.
    const removed = await js<{ ok: boolean; stage?: string; own?: string[]; labels?: string[]; folders?: string[]; focused?: string | null }>(`(async () => {
      ${helpers}; ${tree}; ${exploreRow}
      store.getState().setActiveWorkspace('ws-files')
      // Until it draws, the head of the tree is still the last workspace's own folder.
      const folder = await until(() => explorerRow('repo-c'))
      const own = await until(() => label(head()) === 'myworkspace' && head())
      if (!own || !folder) return { ok: false, stage: 'no-own-folder-or-no-repo-c-in-the-tree' }
      const offered = async (target, pick) => {
        let items = null
        menus.answer = (offer) => { items = offer; return pick }
        target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
        await until(() => items)
        menus.answer = null
        return (items || []).filter(i => i.kind === 'item').map(i => i.label)
      }
      const ownLabels = await offered(own, null)
      const labels = await offered(folder, 'remove-folder')
      const ws = await until(() => store.getState().workspaces.find(w => w.id === 'ws-files' && w.folders.length === 2))
      if (!ws) return { ok: false, stage: 'folder-not-removed', own: ownLabels, labels }
      if (!(await until(() => !explorerRow('repo-c')))) return { ok: false, stage: 'removed-folder-still-in-the-tree', own: ownLabels, labels }
      const focused = document.querySelector('.explorer__row--focused')?.dataset.path ?? null
      return { ok: true, own: ownLabels, labels, folders: ws.folders.map(f => f.path), focused }
    })()`)
    if (!removed.ok) return finish(false, removed.stage ?? 'menu-remove-folder', removed)
    trail.push(`in the tree, repo-c's menu offered ${removed.labels?.join(', ')}; the workspace's own folder's offered ${removed.own?.join(', ')}`)
    if (!removed.labels?.includes('Remove Folder from Workspace')) return finish(false, 'a-workspace-folder-offers-no-remove', removed.labels)
    if (!removed.own?.includes('New File…') || removed.own.includes('Remove Folder from Workspace')) {
      return finish(false, 'the-own-folder-offers-remove-or-no-menu', removed.own)
    }
    if (removed.folders?.join() !== repos.join()) return finish(false, 'removed-the-wrong-folder', removed.folders)
    let shrunk = grown
    for (let i = 0; i < 30 && shrunk.includes('repo-c'); i++) {
      await new Promise((r) => setTimeout(r, 100))
      shrunk = readFileSync(target, 'utf8')
    }
    const shrunkFolders = parseWorkspaceFile(shrunk, target).folders.map((f) => f.path)
    trail.push(`its file lists ${shrunkFolders.join(', ')} again, repo-c is ${existsSync(repoC) ? 'still' : 'no longer'} on disk, and the keyboard is on ${removed.focused}`)
    if (shrunkFolders.join() !== repos.join()) return finish(false, 'folder-not-removed-from-the-file', shrunk)
    if (!shrunk.includes('// kept by hand') || !shrunk.includes('"files.exclude": { "**/.git": true }')) {
      return finish(false, 'removing-a-folder-lost-what-was-in-the-file', shrunk)
    }
    if (!existsSync(repoC)) return finish(false, 'removing-a-folder-deleted-it')
    // Rows that have gone are not drawn, so a keyboard left on one would leave no row marked at all.
    if (!removed.focused || removed.focused.startsWith(repoC)) return finish(false, 'the-keyboard-stayed-on-the-removed-folder', removed.focused)

    // --- right-click: Save Workspace As…, and Scratch's menu ------------------------------------
    const named = await js<{ ok: boolean; stage?: string; initial?: string; scratch?: string[] }>(`(async () => {
      ${helpers}
      menus.answer = () => 'save-as'
      row('repo-a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const input = await until(() => document.querySelector('.menu--inline.saveas input'))
      menus.answer = null
      if (!input) return { ok: false, stage: 'save-as-from-the-menu-showed-no-form' }
      const initial = input.value
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      if (!(await until(() => !document.querySelector('.menu--inline.saveas')))) return { ok: false, stage: 'escape-left-the-form' }
      let scratch = null
      menus.answer = (items) => { scratch = items; return null }
      row('Scratch').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await until(() => scratch)
      menus.answer = null
      if (!scratch) return { ok: false, stage: 'scratch-opened-no-menu' }
      return { ok: true, initial, scratch: scratch.filter(i => i.kind === 'item' && i.enabled === false).map(i => i.label) }
    })()`)
    if (!named.ok) return finish(false, named.stage ?? 'menu-save-as')
    trail.push(`Save Workspace As… from the menu offered "${named.initial}"; on Scratch greyed: ${named.scratch?.join(', ')}`)
    if (named.initial !== 'repo-a') return finish(false, 'menu-save-as-named-the-wrong-workspace', named.initial)
    if (!['Add Folder to Workspace…', 'Rename Workspace…', 'Remove Workspace'].every((l) => named.scratch?.includes(l))) {
      return finish(false, 'scratch-offers-what-it-cannot-do', named.scratch)
    }

    // --- right-click: Rename Workspace… ------------------------------------------------------------
    // Never saved, only the name changes, and the form says so.
    const plain = await js<{ ok: boolean; stage?: string; initial?: string; note?: string; filePath?: unknown }>(`(async () => {
      ${helpers}
      menus.answer = () => 'rename'
      row('explore').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const input = await until(() => document.querySelector('.menu--inline.saveas input'))
      menus.answer = null
      if (!input) return { ok: false, stage: 'rename-showed-no-form' }
      const initial = input.value
      const note = document.querySelector('.saveas__note')?.textContent || ''
      type(input, 'explorations')
      await sleep(150)
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      const ws = await until(() => store.getState().workspaces.find(w => w.id === 'ws-explore' && w.name === 'explorations'))
      if (!ws) return { ok: false, stage: 'unsaved-workspace-not-renamed', initial, note }
      if (!(await until(() => !document.querySelector('.menu--inline.saveas')))) return { ok: false, stage: 'rename-form-stayed-open' }
      return { ok: true, initial, note, filePath: ws.filePath ?? null }
    })()`)
    if (!plain.ok) return finish(false, plain.stage ?? 'rename-unsaved', plain)
    trail.push(`renaming "${plain.initial}", never saved, said "${plain.note}"; it is "explorations" now, still without a file`)
    if (plain.initial !== 'explore' || !plain.note || plain.filePath !== null) return finish(false, 'renaming-an-unsaved-workspace-went-wrong', plain)

    // Saved by name: the form says where the file goes as the name is typed, refusing one already
    // filed before Rename can be pressed. Renamed, the file and its folder go together, the file's
    // text as it was — the hand-written comment too; the other workspace opened on the same file
    // follows it without taking the name; a tab on the file follows it.
    const renamedFile = join(filed, 'renamed', 'renamed.code-workspace')
    const textBefore = readFileSync(target, 'utf8')
    const asked = await js<{ ok: boolean; stage?: string; initial?: string; shown?: string; taken?: string; disabled?: boolean; bad?: string; to?: string }>(`(async () => {
      ${helpers}
      store.getState().openTab('ws-files', {
        id: 'tab-workspace-file', kind: 'editor', title: 'myworkspace.code-workspace', pinned: false,
        filePath: ${JSON.stringify(target)}, repoId: null, readOnly: false,
        viewType: window.__rigee.plugins.resolveViewType(${JSON.stringify(target)})
      })
      menus.answer = () => 'rename'
      row('myworkspace').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const input = await until(() => document.querySelector('.menu--inline.saveas input'))
      menus.answer = null
      if (!input) return { ok: false, stage: 'rename-showed-no-form' }
      const initial = input.value
      const shown = document.querySelector('.saveas__path')?.textContent || ''
      type(input, 'second')
      const taken = (await until(() => document.querySelector('.saveas__error')?.textContent)) || ''
      const disabled = button(document.querySelector('.menu--inline.saveas'), 'Rename')?.disabled
      type(input, 'my/bad')
      await sleep(150)
      const bad = document.querySelector('.saveas__error')?.textContent || ''
      type(input, 'renamed')
      const to = await until(() => {
        const path = document.querySelector('.saveas__path')?.textContent
        return path && path.includes('renamed') ? path : null
      })
      if (!to) return { ok: false, stage: 'rename-form-never-said-where-the-file-goes', initial, shown, taken, bad }
      return { ok: true, initial, shown, taken, disabled, bad, to }
    })()`)
    if (!asked.ok) return finish(false, asked.stage ?? 'rename-form', asked)
    trail.push(`the rename form started at "${asked.initial}", showing ${asked.shown}; "second" got "${asked.taken}"; "my/bad" got "${asked.bad}"; "renamed" would go to ${asked.to}`)
    if (asked.initial !== 'myworkspace' || asked.shown !== target) return finish(false, 'rename-form-started-wrong', asked)
    if (!asked.taken?.includes('already') || !asked.disabled) return finish(false, 'a-taken-name-was-not-refused-before-rename', asked)
    if (!asked.bad) return finish(false, 'a-separator-in-the-new-name-was-not-refused', asked)
    if (asked.to !== renamedFile) return finish(false, 'rename-form-shows-the-wrong-place', asked)
    await shoot('rename-form')

    const done = await js<{ ok: boolean; stage?: string; ws?: { name: string; filePath?: string | null }; reopened?: { name?: string; filePath?: string | null }; tab?: string | null }>(`(async () => {
      ${helpers}
      document.querySelector('.menu--inline.saveas input').dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      const ws = await until(() => store.getState().workspaces.find(w => w.id === 'ws-files' && w.name === 'renamed'))
      if (!ws) return { ok: false, stage: 'saved-workspace-not-renamed' }
      if (!(await until(() => !document.querySelector('.menu--inline.saveas')))) return { ok: false, stage: 'rename-form-stayed-open' }
      const reopened = store.getState().workspaces.find(w => w.id === 'ws-reopened')
      const tab = store.getState().rowsByWorkspace['ws-files'].groups.flatMap(g => g.tabs).find(t => t.id === 'tab-workspace-file')
      return { ok: true, ws: { name: ws.name, filePath: ws.filePath }, reopened: { name: reopened?.name, filePath: reopened?.filePath }, tab: tab?.filePath ?? null }
    })()`)
    if (!done.ok) return finish(false, done.stage ?? 'rename', done)
    trail.push(`renamed: ${JSON.stringify(done.ws)}; the other entry on its file ${JSON.stringify(done.reopened)}; the file's tab ${done.tab}`)
    if (done.ws?.filePath !== renamedFile) return finish(false, 'renamed-workspace-points-at-the-wrong-file', done)
    if (!existsSync(renamedFile) || existsSync(dirname(target))) return finish(false, 'file-and-folder-not-renamed-together', readdirSync(filed))
    if (readFileSync(renamedFile, 'utf8') !== textBefore) return finish(false, 'renaming-changed-what-is-in-the-file')
    if (done.reopened?.filePath !== renamedFile || done.reopened.name !== 'reopened') return finish(false, 'the-other-entry-did-not-follow-or-took-the-name', done.reopened)
    if (done.tab !== renamedFile) return finish(false, 'a-tab-on-the-file-did-not-follow-it', done.tab)
    trail.push(`on disk: ${readdirSync(filed).join(', ')}; the file's text, comment and all, as it was`)

    // A change of case only, which disks that ignore case see as the same name: renamed all the same.
    const recased = await js<{ ok: boolean; stage?: string; filePath?: string | null }>(`(async () => {
      ${helpers}
      menus.answer = () => 'rename'
      row('renamed').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const input = await until(() => document.querySelector('.menu--inline.saveas input'))
      menus.answer = null
      if (!input) return { ok: false, stage: 'rename-showed-no-form' }
      type(input, 'Renamed')
      if (!(await until(() => document.querySelector('.saveas__path')?.textContent?.includes('Renamed')))) {
        return { ok: false, stage: 'a-change-of-case-was-refused', said: document.querySelector('.saveas__error')?.textContent }
      }
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      const ws = await until(() => store.getState().workspaces.find(w => w.id === 'ws-files' && w.name === 'Renamed'))
      return ws ? { ok: true, filePath: ws.filePath } : { ok: false, stage: 'a-change-of-case-did-not-rename' }
    })()`)
    if (!recased.ok) return finish(false, recased.stage ?? 'recase', recased)
    const recasedDir = join(filed, 'Renamed')
    const listed = { filed: readdirSync(filed), own: readdirSync(recasedDir) }
    trail.push(`a change of case: ${recased.filePath}, the files folder holding ${listed.filed.join(', ')} and its own ${listed.own.join(', ')}`)
    if (recased.filePath !== join(recasedDir, 'Renamed.code-workspace')) return finish(false, 'recased-workspace-points-at-the-wrong-file', recased)
    if (!listed.filed.includes('Renamed') || listed.filed.includes('renamed') || !listed.own.includes('Renamed.code-workspace')) {
      return finish(false, 'the-case-did-not-change-on-disk', listed)
    }
    const recasedTerminal = await js<{ ok: boolean; stage?: string; paneId?: string }>(`(async () => {
      ${helpers}
      store.getState().setActiveWorkspace('ws-files')
      await sleep(300)
      const tab = await newTerminal()
      if (!tab) return { ok: false, stage: 'no-terminal-tab' }
      const paneId = await startedPane(tab)
      return paneId ? { ok: true, paneId } : { ok: false, stage: 'terminal-never-started' }
    })()`)
    if (!recasedTerminal.ok) return finish(false, recasedTerminal.stage ?? 'renamed-terminal')
    const renamedAt = await whereIs(recasedTerminal.paneId)
    trail.push(`a new terminal in it starts in ${renamedAt}`)
    if (renamedAt !== realpathSync(recasedDir)) return finish(false, 'renamed-workspace-terminal-not-in-its-new-folder', renamedAt)

    // Main's side: what the form would not let through, and a file saved somewhere that is not the
    // workspace files folder, renamed where it is with its folder left alone — here, a repo.
    const recasedFile = join(recasedDir, 'Renamed.code-workspace')
    const insideFile = join(repos[1]!, 'inside.code-workspace')
    const outsideFile = join(repos[1]!, 'outside.code-workspace')
    writeFileSync(insideFile, serializeWorkspaceFile(folders, insideFile), 'utf8')
    const refusals = await js<{ gone: unknown; unsaved: unknown; climb: unknown; elsewhere: unknown }>(`(async () => {
      const rename = (args) => window.rigee.invoke('workspace:renameWorkspaceFile', { keep: [], unsaved: [], apply: true, ...args })
        .then((answer) => answer, (e) => String(e && e.message || e))
      return {
        gone: await rename({ file: '/nonexistent-rigee-smoke/gone/gone.code-workspace', name: 'went' }),
        unsaved: await rename({ file: ${JSON.stringify(recasedFile)}, name: 'other', unsaved: [${JSON.stringify(recasedFile)}] }),
        climb: await rename({ file: ${JSON.stringify(recasedFile)}, name: '../escape' }),
        elsewhere: await rename({ file: ${JSON.stringify(insideFile)}, name: 'outside', keep: ${JSON.stringify(repos)} })
      }
    })()`)
    trail.push(`main refused a file gone: ${JSON.stringify(refusals.gone)}; unsaved changes: ${JSON.stringify(refusals.unsaved)}; ../escape: ${JSON.stringify(refusals.climb)}`)
    if (typeof refusals.gone !== 'string' || !refusals.gone.includes('no longer in')) return finish(false, 'renaming-a-file-that-has-gone-was-not-refused', refusals)
    if (typeof refusals.unsaved !== 'string' || !refusals.unsaved.includes('unsaved changes') || !existsSync(recasedFile)) {
      return finish(false, 'renaming-over-unsaved-changes-was-not-refused', refusals)
    }
    if (typeof refusals.climb !== 'string' || existsSync(join(filed, '..', 'escape'))) return finish(false, 'a-climbing-name-was-not-refused', refusals)
    trail.push(`a file saved in a repo: ${JSON.stringify(refusals.elsewhere)}`)
    if (JSON.stringify(refusals.elsewhere) !== JSON.stringify({ file: outsideFile, moves: [{ from: insideFile, to: outsideFile }] })) {
      return finish(false, 'a-file-saved-elsewhere-was-not-renamed-alone', refusals.elsewhere)
    }
    if (!existsSync(outsideFile) || existsSync(insideFile) || !existsSync(repos[1]!)) return finish(false, 'renaming-a-file-in-a-repo-moved-the-repo')

    // Last, because it turns the reminder back on to have something to photograph.
    if (process.env.RIGEE_SHOT_DIR) {
      await js(`(async () => {
        ${helpers}
        store.getState().setSettings({ ...store.getState().settings, remindToSaveWorkspace: undefined })
        store.getState().setActiveWorkspace('ws-quiet')
        await sleep(300)
        await newTerminal()
        await until(() => document.querySelector('.saveprompt'))
        await sleep(300)
      })()`)
      await shoot('terminal-asks-to-save')
    }

    finish(true, 'filed')
  } catch (err) {
    console.error('[smoke:workspacefiles] threw:', err)
    finish(false, 'threw')
  }
}

/**
 * The video player, end to end, against a film it makes itself.
 *
 * The fixture is recorded in the renderer — a canvas animated for a moment, through MediaRecorder —
 * so the check needs no ffmpeg and no file in the repo, and the packaged app can run it. What it
 * asserts: the containers that are claimed resolve to the player and AVI does not; the main half
 * loads only when a video opens; the film plays from its rigee-media:// URL at the size it was
 * recorded; that URL answers a Range request with 206 and exactly those bytes, a range past the end
 * with 416, and nothing at all once the tab is closed, when main is serving nothing; and a missing
 * file and a file that is not a video each say so in words.
 *
 * With RIGEE_SMOKE_VIDEO_DIR naming a folder of videos — ffmpeg makes a good one — it also opens
 * every file there and reports which play, which is how the extension list was decided. That part
 * reports and does not fail: what Chromium plays is Chromium's business. RIGEE_SHOT leaves a PNG of
 * the player.
 */
async function runVideoSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const dir = app.getPath('userData')
  const trail: string[] = []
  const js = async <T>(code: string): Promise<T> => (await wc.executeJavaScript(code, true)) as T
  const finish = (ok: boolean, stage: string, extra?: unknown): void => {
    console.log('[smoke:video]', JSON.stringify({ ok, stage, trail, ...(extra === undefined ? {} : { extra }) }))
    app.exit(ok ? 0 : 1)
  }
  const helpers = `
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const { store, plugins } = window.__rigee
    const until = async (test, ms = 10000) => {
      for (let waited = 0; waited < ms; waited += 100) { const v = test(); if (v) return v; await sleep(100) }
      return null
    }
    const open = (id, path) => store.getState().openTab('__scratch__', {
      id, kind: 'editor', title: path.split('/').pop(), pinned: false,
      filePath: path, repoId: null, readOnly: true, viewType: plugins.resolveViewType(path)
    })
    const noticeText = () => [...document.querySelectorAll('div')].find(d => d.style.placeItems === 'center' && d.textContent)?.textContent || ''`
  try {
    // --- a film of its own ------------------------------------------------------------------
    const recorded = await js<{ ok: boolean; stage?: string; base64?: string; mime?: string }>(`(async () => {
      ${helpers}
      if (!(await until(() => store.getState().ready, 15000))) return { ok: false, stage: 'never-ready' }
      const mime = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t))
      if (!mime) return { ok: false, stage: 'no-webm-recorder' }
      const canvas = document.createElement('canvas')
      canvas.width = 160
      canvas.height = 90
      const g = canvas.getContext('2d')
      let frame = 0
      const draw = () => {
        g.fillStyle = 'hsl(' + (frame * 37 % 360) + ', 70%, 50%)'
        g.fillRect(0, 0, 160, 90)
        g.fillStyle = '#fff'
        g.fillRect((frame * 7) % 160, 30, 24, 24)
        frame++
      }
      draw()
      const recorder = new MediaRecorder(canvas.captureStream(25), { mimeType: mime })
      const chunks = []
      recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data) }
      const stopped = new Promise(r => { recorder.onstop = r })
      recorder.start(200)
      const tick = setInterval(draw, 40)
      await sleep(2000)
      clearInterval(tick)
      recorder.stop()
      await stopped
      const bytes = new Uint8Array(await new Blob(chunks, { type: mime }).arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      return { ok: true, base64: btoa(binary), mime }
    })()`)
    if (!recorded.ok) return finish(false, recorded.stage ?? 'record')
    const film = join(dir, 'smoke.webm')
    writeFileSync(film, Buffer.from(recorded.base64!, 'base64'))
    const filmSize = statSync(film).size
    trail.push(`recorded ${filmSize} B of ${recorded.mime}`)
    if (filmSize < 200) return finish(false, 'recording-is-empty', filmSize)

    // --- which files are claimed --------------------------------------------------------------
    const claims = await js<Record<string, string | null>>(`(() => {
      ${helpers}
      return Object.fromEntries(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv', 'avi', 'wmv']
        .map(ext => [ext, plugins.resolveViewType('/films/a.' + ext)]))
    })()`)
    trail.push(`claims: ${Object.entries(claims).map(([ext, v]) => `${ext}→${v}`).join(' ')}`)
    const claimed = ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'ogv']
    if (!claimed.every((ext) => claims[ext] === 'video.player')) return finish(false, 'a-container-is-not-claimed', claims)
    if (claims.avi === 'video.player' || claims.wmv === 'video.player') return finish(false, 'claims-what-chromium-cannot-play', claims)

    // --- it plays, from a streaming URL ----------------------------------------------------------
    const activeBefore = pluginHost?.active().includes('video') ?? false
    const played = await js<{ ok: boolean; stage?: string; url?: string; size?: string; info?: string; t?: number }>(`(async () => {
      ${helpers}
      open('video-smoke', ${JSON.stringify(film)})
      const v = await until(() => { const el = document.querySelector('.video__element'); return el && el.readyState >= 1 ? el : null })
      if (!v) return { ok: false, stage: 'never-loaded', notice: noticeText() }
      const size = v.videoWidth + ' × ' + v.videoHeight
      if (v.videoWidth !== 160 || v.videoHeight !== 90) return { ok: false, stage: 'wrong-size', size }
      const info = await until(() => document.querySelector('.video__info')?.textContent)
      v.muted = true
      await v.play().catch(() => {})
      const moved = await until(() => v.currentTime > 0.2, 8000)
      v.pause()
      return { ok: !!moved, stage: moved ? 'played' : 'never-played', url: v.src, size, info, t: v.currentTime }
    })()`)
    if (!played.ok) return finish(false, played.stage ?? 'play', played)
    trail.push(`played ${played.size} from ${played.url?.split('/').slice(0, 3).join('/')}/…, to ${played.t?.toFixed(2)} s; the bar says "${played.info}"`)
    if (!played.url?.startsWith('rigee-media://')) return finish(false, 'not-streamed-from-the-media-scheme', played.url)
    if (activeBefore || !pluginHost?.active().includes('video')) return finish(false, 'main-half-not-loaded-on-demand', { activeBefore })
    if (!played.info?.startsWith('160 × 90 · ') || !played.info.includes('WEBM')) return finish(false, 'info-wrong', played.info)
    // As smoke:pdf does: a picture of the player it just asserted on, for looking at.
    if (process.env.RIGEE_SHOT) writeFileSync(process.env.RIGEE_SHOT, (await wc.capturePage()).toPNG())

    // --- the URL, as a server ---------------------------------------------------------------------
    const ranged = await net.fetch(played.url, { headers: { Range: 'bytes=0-3' } })
    const head = Buffer.from(await ranged.arrayBuffer())
    trail.push(`bytes=0-3 → ${ranged.status} ${ranged.headers.get('content-range')} ${head.toString('hex')}`)
    if (ranged.status !== 206 || ranged.headers.get('content-range') !== `bytes 0-3/${filmSize}` || head.toString('hex') !== '1a45dfa3') {
      return finish(false, 'range-request-wrong')
    }
    const tail = await net.fetch(played.url, { headers: { Range: 'bytes=-10' } })
    const tailBytes = Buffer.from(await tail.arrayBuffer())
    const past = await net.fetch(played.url, { headers: { Range: `bytes=${filmSize}-` } })
    const whole = await net.fetch(played.url)
    const wholeBytes = Buffer.from(await whole.arrayBuffer())
    trail.push(`bytes=-10 → ${tail.status} ${tailBytes.length} B; past the end → ${past.status}; no range → ${whole.status} ${wholeBytes.length} B`)
    if (tail.status !== 206 || !tailBytes.equals(readFileSync(film).subarray(filmSize - 10))) return finish(false, 'suffix-range-wrong')
    if (past.status !== 416) return finish(false, 'range-past-the-end-not-416', past.status)
    if (whole.status !== 200 || wholeBytes.length !== filmSize) return finish(false, 'whole-file-wrong')

    // --- picking up where it was -----------------------------------------------------------------------
    // Switching to another tab unmounts the player, and coming back must not start the film again;
    // a split copy starts where the tab it was split from had got to.
    const resumed = await js<{ ok: boolean; stage?: string; left?: number; back?: number; copy?: number }>(`(async () => {
      ${helpers}
      const v = document.querySelector('.video__element')
      const left = v.currentTime
      open('video-elsewhere', ${JSON.stringify(join(dir, 'no-such-film.mp4'))})
      if (!(await until(() => !document.querySelector('.video__element')))) return { ok: false, stage: 'player-never-unmounted' }
      store.getState().setActiveTab('__scratch__', 'video-smoke')
      store.getState().closeTab('__scratch__', 'video-elsewhere')
      const again = await until(() => { const el = document.querySelector('.video__element'); return el && el.readyState >= 1 ? el : null })
      if (!again) return { ok: false, stage: 'player-never-came-back', left }
      await sleep(400)
      const back = again.currentTime
      if (Math.abs(back - left) > 0.15) return { ok: false, stage: 'came-back-at-the-wrong-place', left, back }
      store.getState().splitTab('__scratch__')
      const copy = await until(() => {
        const all = [...document.querySelectorAll('.video__element')]
        return all.length === 2 && all[1].readyState >= 1 ? all[1] : null
      })
      if (!copy) return { ok: false, stage: 'split-made-no-second-player', left, back }
      await sleep(400)
      const at = copy.currentTime
      const row = store.getState().rowsByWorkspace['__scratch__']
      const copyTab = row.groups[1]?.activeTabId
      if (copyTab) store.getState().closeTab('__scratch__', copyTab)
      return { ok: Math.abs(at - left) <= 0.15, stage: 'copy', left, back, copy: at }
    })()`)
    trail.push(`left at ${resumed.left?.toFixed(2)} s, back at ${resumed.back?.toFixed(2)} s, split copy at ${resumed.copy?.toFixed(2)} s`)
    if (!resumed.ok) return finish(false, resumed.stage === 'copy' ? 'split-copy-started-elsewhere' : (resumed.stage ?? 'resume'), resumed)

    // --- closing lets the file go -------------------------------------------------------------------
    const servingOpen = servedCount()
    await js(`(async () => { ${helpers}; store.getState().closeTab('__scratch__', 'video-smoke'); await sleep(600) })()`)
    const afterClose = await net.fetch(played.url)
    trail.push(`serving ${servingOpen} while open, ${servedCount()} after closing; the old URL → ${afterClose.status}`)
    if (servingOpen < 1 || servedCount() !== 0 || afterClose.status !== 404) return finish(false, 'closing-did-not-release-the-file')

    // --- failures, in words -----------------------------------------------------------------------------
    const notVideo = join(dir, 'not-a-video.mp4')
    writeFileSync(notVideo, 'this is plain text, not a film\n')
    const failures = await js<{ missing: string; garbage: string }>(`(async () => {
      ${helpers}
      open('video-missing', ${JSON.stringify(join(dir, 'no-such-film.mp4'))})
      const missing = await until(() => noticeText().includes('no-such-film') ? noticeText() : null)
      store.getState().closeTab('__scratch__', 'video-missing')
      open('video-garbage', ${JSON.stringify(notVideo)})
      const garbage = await until(() => noticeText().includes('not-a-video') ? noticeText() : null)
      store.getState().closeTab('__scratch__', 'video-garbage')
      return { missing: missing || '', garbage: garbage || '' }
    })()`)
    trail.push(`missing: "${failures.missing}"; not a video: "${failures.garbage}"`)
    if (failures.missing !== 'no-such-film.mp4 does not exist') return finish(false, 'missing-file-not-said', failures.missing)
    if (!failures.garbage.includes('format Chromium cannot play')) return finish(false, 'unplayable-file-not-said', failures.garbage)

    // --- a survey, when there is a folder of films ----------------------------------------------------
    const surveyDir = process.env.RIGEE_SMOKE_VIDEO_DIR
    if (surveyDir) {
      const files = readdirSync(surveyDir).filter((f) => !f.startsWith('.')).sort()
      const survey = await js<Record<string, string>>(`(async () => {
        ${helpers}
        const out = {}
        for (const name of ${JSON.stringify(files)}) {
          const path = ${JSON.stringify(surveyDir)} + '/' + name
          // As the player whether or not it is claimed: the point is to see what would happen.
          store.getState().openTab('__scratch__', {
            id: 'survey-' + name, kind: 'editor', title: name, pinned: false,
            filePath: path, repoId: null, readOnly: true, viewType: 'video.player'
          })
          const result = await until(() => {
            const v = document.querySelector('.video__element')
            if (v && v.readyState >= 1 && v.videoWidth > 0) return 'plays ' + v.videoWidth + '×' + v.videoHeight + ', ' + v.duration.toFixed(1) + ' s'
            const n = noticeText()
            return n ? 'refused: ' + n.slice(0, 60) : null
          }, 8000)
          out[name] = result || 'timed out'
          store.getState().closeTab('__scratch__', 'survey-' + name)
          await sleep(200)
        }
        return out
      })()`)
      for (const [name, result] of Object.entries(survey)) trail.push(`survey ${name}: ${result}`)
    }

    finish(true, 'played')
  } catch (err) {
    console.error('[smoke:video] threw:', err)
    finish(false, 'threw')
  }
}

/**
 * The Markdown preview, end to end, from a right-click in the explorer.
 *
 * What it asserts: a Markdown file still opens as text and offers Open Preview instead, and a file
 * nothing previews offers no menu at all; the preview opens from that menu, once, titled as what
 * it is, its main half loaded only then; the document is drawn — GitHub's heading anchors, a
 * table, a task list, an alert, the front matter, code coloured without losing a tab — and nothing
 * hostile in it survives: no script runs, no style, no borrowed class, no bare id; a picture on disk
 * is shown and one on the web is not fetched until asked for; Cmd+F finds in the document as it
 * reads, and keeps finding as the file grows; links go where they say and the window never
 * navigates; Mermaid diagrams are drawn as pictures that leave nothing of Mermaid's in the page,
 * stay put while the file changes around them and never flash their text when edited; the file
 * changing, going and coming back is followed on screen; and choosing Chinese in Settings puts the
 * preview's own words into Chinese, main's included.
 *
 * The picture "on the web" is served from here, so every request for it is counted. RIGEE_SHOT
 * leaves a PNG of the preview, and one of the diagrams beside it.
 */
async function runMarkdownSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const { createServer } = await import('node:http')
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAFElEQVR4nGP4z8DwHwgbQBQDMgcAeyoI+eLGsqMAAAAASUVORK5CYII=', 'base64')
  let requests = 0
  // Read through a call: the server's callback counts, and a narrowed `requests` would not see it.
  const fetched = (): number => requests
  const server = createServer((_req, res) => {
    requests++
    res.writeHead(200, { 'Content-Type': 'image/png' })
    res.end(png)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const port = (server.address() as { port: number }).port

  const trail: string[] = []
  const js = async <T>(code: string): Promise<T> => (await wc.executeJavaScript(code, true)) as T
  const finish = (ok: boolean, stage: string, extra?: unknown): void => {
    console.log('[smoke:markdown]', JSON.stringify({ ok, stage, trail, ...(extra === undefined ? {} : { extra }) }))
    server.close()
    app.exit(ok ? 0 : 1)
  }

  const root = join(app.getPath('userData'), 'markdown-fixture')
  const readme = join(root, 'docs', 'README.md')
  const source = join(root, 'src', 'app.ts')
  const filler = Array.from({ length: 60 }, (_, i) => `Filler paragraph ${i + 1}.`).join('\n\n')
  const code = "const answer: number = 42\n\tconst tabbed = 'kept'\n"
  const readmeText = [
    '---',
    'title: Smoke',
    '---',
    '',
    '# Markdown smoke',
    '',
    "Some **bold**, `code`, and [the guide's setup](guide.md#setup).",
    '',
    '[external](https://example.com/) · [line three](../src/app.ts#L3) · [rooted](/src/app.ts) · [jump](#install)',
    '',
    '> [!WARNING]',
    '> Mind the gap.',
    '',
    '| a | b |',
    '|---|---|',
    '| 1 | 2 |',
    '| 3 | 4 |',
    '',
    '- [x] done',
    '- [ ] todo',
    '',
    '<details><summary>More</summary>',
    '',
    'Folded away: a needle.',
    '',
    '</details>',
    '',
    '```ts',
    code + '```',
    '',
    `![local picture](pic.png) ![badge](http://127.0.0.1:${port}/badge.png)`,
    '',
    '![tall](tall.png)',
    '',
    // Written before the picture it shows exists, as an agent might; and three it must not read:
    // another machine's share, two ways, and a device that never ends.
    '![later](later.png) ![zero](zero.png)',
    '',
    '<img src="\\\\host\\share\\a.png" alt="unc"> <img src="/\\host\\share\\b.png" alt="unc-slash">',
    '',
    "<script>window.__mdPwned = 'script'</script>",
    '<img src="x" onerror="window.__mdPwned = \'onerror\'">',
    '<a href="javascript:window.__mdPwned=\'href\'">js link</a>',
    '<div style="position:fixed;inset:0" class="tabstrip" id="rigee">borrowed</div>',
    '<iframe src="https://example.com/"></iframe>',
    '',
    filler,
    '',
    '## Install',
    '',
    // As much again below the heading, or the end of the document stops it short of the top.
    filler,
    ''
  ].join('\n')
  mkdirSync(join(root, 'docs'), { recursive: true })
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(readme, readmeText)
  writeFileSync(join(root, 'docs', 'guide.md'), `# Guide\n\n${filler}\n\n## Setup\n\n${filler}\n`)
  writeFileSync(join(root, 'docs', 'pic.png'), png)
  // Tall enough that the page laid out without it for a frame would lose the reader's place.
  writeFileSync(join(root, 'docs', 'tall.png'), solidPng(40, 600))
  // A picture checked in as a symlink to a device: no size, no end. Read whole, it would fill main.
  if (process.platform !== 'win32') symlinkSync('/dev/zero', join(root, 'docs', 'zero.png'))
  // Two small files that render to a great deal: a thousand-column table, and one long link
  // definition used twenty thousand times.
  const wide = join(root, 'docs', 'wide.md')
  const refs = join(root, 'docs', 'refs.md')
  writeFileSync(wide, `|${Array.from({ length: 1000 }, (_, i) => `c${i}`).join('|')}|\n|${'-|'.repeat(1000)}\n${'|a|\n'.repeat(2000)}`)
  writeFileSync(refs, `[d]: https://e.com/${'a'.repeat(5000)}\n\n${'[x][d] '.repeat(20000)}\n`)
  // Mermaid: two diagrams, one whose labels try to run script, and three that are not drawn — a
  // kind Mermaid does not know, one cut off mid-edge, and one longer than the preview draws.
  const diagrams = join(root, 'docs', 'diagrams.md')
  const fence = (body: string): string => ['```mermaid', body, '```', ''].join('\n')
  const flow = (plan: string): string => `flowchart LR\n  A[${plan}] --> B{Agent}\n  B -->|writes| C[Code<br>and tests]\n  B -->|asks| D((You))`
  const diagramsText = (plan: string, after = ''): string => [
    '# Diagrams',
    '',
    fence(flow(plan)),
    fence('sequenceDiagram\n  accTitle: Rigee and the preview\n  participant R as Rigee\n  participant P as Preview\n  R->>P: the file changed\n  P-->>R: drawn again'),
    fence('flowchart TD\n  X["<img src=x onerror=window.__mdPwned=\'mermaid\'>"] --> Y["<a href=\'javascript:window.__mdPwned=1\'>y</a><script>window.__mdPwned=2</script>"]'),
    fence('not a diagram at all'),
    fence('flowchart TD\n  A -->'),
    fence(`flowchart TD\n  %% ${'x'.repeat(50_000)}\n  A --> B`),
    '## After',
    '',
    `Text below the diagrams.${after}`,
    ''
  ].join('\n')
  writeFileSync(diagrams, diagramsText('Plan'))
  writeFileSync(source, 'export const a = 1\nexport const b = 2\nexport const c = 3\n')

  const helpers = `
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const { store, plugins, menus } = window.__rigee
    const until = async (test, ms = 10000) => {
      for (let waited = 0; waited < ms; waited += 100) { const v = test(); if (v) return v; await sleep(100) }
      return null
    }
    const row = (label) => [...document.querySelectorAll('.explorer__body .row')]
      .find(r => r.querySelector('.row__label')?.textContent === label)
    const activeTab = () => {
      const s = store.getState()
      const r = s.rowsByWorkspace[s.activeWorkspaceId]
      const g = r?.groups.find(g => g.id === r.activeGroupId)
      return g?.tabs.find(t => t.id === g.activeTabId) ?? null
    }
    const tabsOf = (path, viewType) => store.getState().rowsByWorkspace['ws-markdown'].groups
      .flatMap(g => g.tabs).filter(t => t.kind === 'editor' && t.filePath === path && t.viewType === viewType)
    const doc = () => document.querySelector('.markdown__doc')
    const link = (text) => [...(doc()?.querySelectorAll('a') ?? [])].find(a => a.textContent === text)
    const bar = (label) => [...document.querySelectorAll('.markdown__bar .btn')].find(b => b.textContent === label)
    // The preview's own notice: other panels in a workspace with folders have notices of their own.
    const noticeText = () => [...(document.querySelector('.markdown__body')?.querySelectorAll('div') ?? [])]
      .find(d => d.style.placeItems === 'center' && d.textContent)?.textContent || ''`

  try {
    // --- a Markdown file is text that offers a preview ------------------------------------------
    const claims = await js<{ ready: boolean; md: string | null; offers: unknown; ts: unknown }>(`(async () => {
      ${helpers}
      const ready = !!(await until(() => store.getState().ready, 15000))
      return {
        ready,
        md: plugins.resolveViewType('/x/notes.md'),
        offers: plugins.editorsOnRequest('/x/NOTES.MARKDOWN'),
        ts: plugins.editorsOnRequest('/x/a.ts')
      }
    })()`)
    if (!claims.ready) return finish(false, 'never-ready')
    trail.push(`.md opens in ${claims.md}; offers ${JSON.stringify(claims.offers)}; .ts offers ${JSON.stringify(claims.ts)}`)
    if (claims.md !== 'text-editor.monaco') return finish(false, 'markdown-taken-from-the-text-editor')
    if (JSON.stringify(claims.offers) !== '[{"viewType":"markdown.preview","label":"Open Preview"}]') return finish(false, 'preview-not-offered')
    if (JSON.stringify(claims.ts) !== '[]') return finish(false, 'preview-offered-for-a-ts-file')

    // --- Open Preview, from the explorer ------------------------------------------------------------
    const activeBefore = pluginHost?.active().includes('markdown') ?? false
    const opened = await js<{ ok: boolean; stage?: string; offered?: string[]; title?: string; notice?: string }>(`(async () => {
      ${helpers}
      store.getState().addWorkspace({
        id: 'ws-markdown', name: 'markdown', createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: [{ path: ${JSON.stringify(root)}, name: 'mdroot', isGitRepo: false, repoRoot: null }]
      })
      const docs = await until(() => row('docs'))
      if (!docs) return { ok: false, stage: 'no-docs-row' }
      docs.click()
      const file = await until(() => row('README.md'))
      if (!file) return { ok: false, stage: 'no-readme-row' }
      let offered = null
      menus.answer = (items) => { offered = items; return 'markdown.preview' }
      file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const tab = await until(() => { const t = activeTab(); return t && t.viewType === 'markdown.preview' ? t : null })
      menus.answer = null
      if (!offered) return { ok: false, stage: 'right-click-opened-no-menu' }
      const labels = offered.map(i => i.kind === 'separator' ? '—' : i.label)
      if (!tab) return { ok: false, stage: 'open-preview-opened-nothing', offered: labels }
      const drawn = await until(() => doc()?.querySelector('h1'))
      return { ok: !!drawn, stage: 'never-drawn', offered: labels, title: tab.title, notice: noticeText() }
    })()`)
    if (!opened.ok) return finish(false, opened.stage ?? 'open', opened)
    trail.push(`README.md's menu: ${opened.offered?.join(' | ')}; Open Preview opened "${opened.title}"`)
    // First, and in a group of its own, ahead of everything the tree offers for any file.
    if (opened.offered?.[0] !== 'Open Preview' || opened.offered[1] !== '—') return finish(false, 'open-preview-not-first-in-the-menu', opened.offered)
    if (opened.title !== 'Preview README.md') return finish(false, 'preview-tab-titled-wrong', opened.title)
    if (activeBefore || !pluginHost?.active().includes('markdown')) return finish(false, 'main-half-not-loaded-on-demand', { activeBefore })

    // --- what was drawn ---------------------------------------------------------------------------
    const drawn = await js<Record<string, unknown>>(`(async () => {
      ${helpers}
      const d = doc()
      const code = d.querySelector('pre code.language-ts')
      const coloured = await until(() => code?.querySelector('.tok-keyword'), 20000)
      return {
        h1: d.querySelector('h1')?.textContent,
        install: d.querySelector('h2')?.id,
        rows: d.querySelectorAll('table tbody tr').length,
        boxes: [...d.querySelectorAll('input[type=checkbox]')].map(b => (b.checked ? 'x' : 'o') + (b.disabled ? 'd' : 'e')).join(','),
        alert: d.querySelector('.markdown-alert--warning .markdown-alert__title')?.textContent,
        alertBody: d.querySelector('.markdown-alert--warning p:last-child')?.textContent,
        front: d.querySelector('.markdown-frontmatter code')?.textContent,
        frontLabel: getComputedStyle(d.querySelector('.markdown-frontmatter'), '::before').content,
        coloured: !!coloured,
        code: code?.textContent
      }
    })()`)
    trail.push(`drawn: ${JSON.stringify({ ...drawn, code: undefined })}`)
    if (drawn.h1 !== 'Markdown smoke') return finish(false, 'heading-not-drawn', drawn)
    if (drawn.install !== 'user-content-install') return finish(false, 'heading-anchor-not-githubs', drawn)
    if (drawn.rows !== 2 || drawn.boxes !== 'xd,od') return finish(false, 'table-or-task-list-wrong', drawn)
    if (drawn.alert !== 'Warning' || drawn.alertBody !== 'Mind the gap.') return finish(false, 'alert-not-drawn', drawn)
    if (drawn.front !== 'title: Smoke\n' || drawn.frontLabel !== '"Front matter"') return finish(false, 'front-matter-not-shown', drawn)
    if (!drawn.coloured) return finish(false, 'code-never-coloured', drawn)
    if (drawn.code !== code) return finish(false, 'coloured-code-is-not-the-code', drawn.code)

    // --- what was not -------------------------------------------------------------------------------
    const hostile = await js<Record<string, unknown>>(`(async () => {
      ${helpers}
      await sleep(500)
      const d = doc()
      return {
        ran: window.__mdPwned ?? null,
        elements: d.querySelectorAll('script, style, iframe').length,
        handlers: [...d.querySelectorAll('*')].filter(e => [...e.attributes].some(a => a.name.startsWith('on'))).length,
        styled: d.querySelectorAll('[style]').length,
        borrowed: d.querySelectorAll('.tabstrip').length,
        bareId: d.querySelectorAll('#rigee').length,
        prefixedId: d.querySelectorAll('#user-content-rigee').length,
        scripted: d.querySelectorAll('a[href^="javascript"]').length
      }
    })()`)
    trail.push(`hostile HTML: ${JSON.stringify(hostile)}`)
    if (hostile.ran !== null) return finish(false, 'a-document-ran-script', hostile)
    if (hostile.elements !== 0 || hostile.handlers !== 0 || hostile.styled !== 0 || hostile.scripted !== 0) {
      return finish(false, 'hostile-html-survived', hostile)
    }
    if (hostile.borrowed !== 0 || hostile.bareId !== 0 || hostile.prefixedId !== 1) return finish(false, 'class-or-id-not-contained', hostile)

    // --- pictures: on disk at once, on the web only when asked -----------------------------------------
    const pictures = await js<{ local: boolean; held?: string; offered: boolean; standing: Record<string, string> }>(`(async () => {
      ${helpers}
      const d = doc()
      const local = await until(() => [...d.querySelectorAll('img')].find(i => i.src.startsWith('blob:') && i.complete && i.naturalWidth === 3))
      await until(() => d.querySelector('.markdown-image[title*="later.png"]'))
      await sleep(300)
      return {
        local: !!local,
        held: d.querySelector('.markdown-image[title*="127.0.0.1"]')?.textContent,
        offered: !!bar('Show remote images'),
        standing: Object.fromEntries([...d.querySelectorAll('.markdown-image')].map(b => [b.textContent, b.title]))
      }
    })()`)
    trail.push(`local picture shown: ${pictures.local}; remote one held as "${pictures.held}", fetched ${fetched()} times; offered: ${pictures.offered}`)
    trail.push(`standing in: ${JSON.stringify(pictures.standing)}`)
    if (!pictures.local) return finish(false, 'local-picture-not-shown')
    if (pictures.held !== 'badge' || !pictures.offered) return finish(false, 'remote-picture-not-held', pictures)
    if (fetched() !== 0) return finish(false, 'remote-picture-fetched-unasked', fetched())
    const refused = (alt: string): boolean => pictures.standing[alt]?.endsWith('is not somewhere this preview can load a picture from.') ?? false
    if (!refused('unc') || !refused('unc-slash')) return finish(false, 'a-share-on-another-machine-was-not-refused', pictures.standing)
    if (process.platform !== 'win32' && pictures.standing.zero !== 'zero.png is not a picture') return finish(false, 'a-device-was-read-as-a-picture', pictures.standing)
    if (pictures.standing.later !== 'later.png was not found.') return finish(false, 'missing-picture-not-said', pictures.standing)
    if (process.env.RIGEE_SHOT) writeFileSync(process.env.RIGEE_SHOT, (await wc.capturePage()).toPNG())

    const asked = await js<{ shown: boolean; offered: boolean }>(`(async () => {
      ${helpers}
      bar('Show remote images').click()
      const shown = await until(() => [...doc().querySelectorAll('img')].filter(i => i.src.startsWith('blob:') && i.complete && i.naturalWidth === 3).length === 2)
      return { shown: !!shown, offered: !!bar('Show remote images') }
    })()`)
    trail.push(`asked: remote picture shown ${asked.shown}, fetched ${fetched()} time(s)`)
    if (!asked.shown || asked.offered || fetched() !== 1) {
      return finish(false, 'remote-picture-not-fetched-when-asked', { ...asked, fetched: fetched() })
    }

    // --- links ---------------------------------------------------------------------------------------
    const links = await js<Record<string, unknown>>(`(async () => {
      ${helpers}
      const real = window.open
      const opened = []
      window.open = (url) => { opened.push(String(url)); return null }
      const before = location.href
      link('external').click()
      const aux = new MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true })
      link('external').dispatchEvent(aux)
      window.open = real
      const scroller = document.querySelector('.markdown__scroller')
      scroller.scrollTop = 0
      link('jump').click()
      await sleep(100)
      const install = doc().querySelector('#user-content-install')
      return {
        opened,
        stayed: location.href === before,
        auxCancelled: aux.defaultPrevented,
        jumped: scroller.scrollTop,
        offset: Math.round(install.getBoundingClientRect().top - scroller.getBoundingClientRect().top)
      }
    })()`)
    trail.push(`links: ${JSON.stringify(links)}`)
    if (JSON.stringify(links.opened) !== '["https://example.com/"]' || !links.stayed || !links.auxCancelled) {
      return finish(false, 'external-link-not-handed-to-the-browser', links)
    }
    if ((links.jumped as number) < 300 || Math.abs((links.offset as number) - 12) > 3) return finish(false, 'anchor-link-did-not-scroll', links)

    const across = await js<{ ok: boolean; stage?: string; title?: string; top?: number; offset?: number }>(`(async () => {
      ${helpers}
      link("the guide's setup").click()
      const tab = await until(() => { const t = activeTab(); return t?.title === 'Preview guide.md' ? t : null })
      if (!tab || tab.viewType !== 'markdown.preview') return { ok: false, stage: 'guide-link-opened-no-preview' }
      const setup = await until(() => document.querySelector('.markdown__doc #user-content-setup'))
      if (!setup) return { ok: false, stage: 'guide-never-drawn' }
      await sleep(200)
      const scroller = document.querySelector('.markdown__scroller')
      return { ok: true, title: tab.title, top: scroller.scrollTop, offset: Math.round(setup.getBoundingClientRect().top - scroller.getBoundingClientRect().top) }
    })()`)
    trail.push(`a link to guide.md#setup opened "${across.title}", scrolled to ${across.top} (heading at ${across.offset}px)`)
    if (!across.ok) return finish(false, across.stage ?? 'guide')
    if ((across.top ?? 0) < 300 || Math.abs((across.offset ?? 0) - 12) > 3) return finish(false, 'linked-anchor-not-scrolled-to', across)

    const files = await js<{ ok: boolean; stage?: string; lineThree?: string; rooted?: string }>(`(async () => {
      ${helpers}
      const back = async () => {
        store.getState().setActiveTab('ws-markdown', tabsOf(${JSON.stringify(readme)}, 'markdown.preview')[0].id)
        return await until(() => link('line three'))
      }
      const opensText = () => until(() => { const t = activeTab(); return t?.viewType === 'text-editor.monaco' ? t : null })
      if (!(await back())) return { ok: false, stage: 'readme-preview-never-came-back' }
      link('line three').click()
      const first = await opensText()
      if (!first) return { ok: false, stage: 'file-link-opened-nothing' }
      store.getState().closeTab('ws-markdown', first.id)
      if (!(await back())) return { ok: false, stage: 'readme-preview-never-came-back' }
      link('rooted').click()
      const second = await opensText()
      if (!second) return { ok: false, stage: 'rooted-link-opened-nothing' }
      store.getState().closeTab('ws-markdown', second.id)
      return { ok: true, lineThree: first.filePath, rooted: second.filePath }
    })()`)
    trail.push(`../src/app.ts#L3 opened ${files.lineThree}; /src/app.ts opened ${files.rooted}`)
    if (!files.ok) return finish(false, files.stage ?? 'file-links')
    if (files.lineThree !== source || files.rooted !== source) return finish(false, 'file-link-resolved-wrong', files)

    // --- Edit, unsaved changes beside the preview ----------------------------------------------------
    const edited = await js<{ ok: boolean; stage?: string; edit?: string }>(`(async () => {
      ${helpers}
      const preview = tabsOf(${JSON.stringify(readme)}, 'markdown.preview')[0]
      store.getState().setActiveTab('ws-markdown', preview.id)
      // README's own bar, not the one still on screen from the tab before it.
      const edit = await until(() => document.querySelector('.markdown__where')?.textContent === 'docs/README.md' && bar('Edit'))
      if (!edit) return { ok: false, stage: 'no-edit-button' }
      edit.click()
      const text = await until(() => { const t = activeTab(); return t?.viewType === 'text-editor.monaco' && t.filePath === ${JSON.stringify(readme)} ? t : null })
      if (!text) return { ok: false, stage: 'edit-opened-no-text-editor' }
      const input = await until(() => document.querySelector('.monaco-editor .native-edit-context, .monaco-editor textarea'), 15000)
      if (!input) return { ok: false, stage: 'text-editor-never-mounted' }
      input.focus()
      return { ok: document.activeElement === input, stage: 'text-editor-would-not-take-the-keyboard', edit: text.title }
    })()`)
    if (!edited.ok) return finish(false, edited.stage ?? 'edit', edited)
    await typeText(wc, 'x')
    // The preview open beside it must not count as the changes still being open somewhere.
    process.env.RIGEE_SMOKE_UNSAVED_ANSWER = 'cancel'
    const unsaved = await js<{ ok: boolean; stage?: string; marked?: string[]; kept?: boolean }>(`(async () => {
      ${helpers}
      if (!(await until(() => document.querySelector('.tab__close--dirty'), 5000))) return { ok: false, stage: 'typing-left-nothing-unsaved' }
      const tabs = () => [...document.querySelectorAll('.tab')]
      const marked = tabs().filter(t => t.querySelector('.tab__close--dirty')).map(t => t.querySelector('.tab__label')?.textContent)
      tabs().find(t => t.querySelector('.tab__label')?.textContent === 'README.md')?.querySelector('.tab__close')?.click()
      await sleep(600)
      return { ok: true, marked, kept: tabsOf(${JSON.stringify(readme)}, 'text-editor.monaco').length === 1 }
    })()`)
    process.env.RIGEE_SMOKE_UNSAVED_ANSWER = 'discard'
    const dropped = await js<boolean>(`(async () => {
      ${helpers}
      ;[...document.querySelectorAll('.tab')].find(t => t.querySelector('.tab__label')?.textContent === 'README.md')?.querySelector('.tab__close')?.click()
      return !!(await until(() => tabsOf(${JSON.stringify(readme)}, 'text-editor.monaco').length === 0 && !store.getState().dirtyFiles[${JSON.stringify(readme)}], 5000))
    })()`)
    delete process.env.RIGEE_SMOKE_UNSAVED_ANSWER
    trail.push(`Edit opened "${edited.edit}"; typed into it, the unsaved dot was on ${JSON.stringify(unsaved.marked)}; closing it with the preview open asked (kept on Cancel: ${unsaved.kept}); Don't Save closed it: ${dropped}`)
    if (!unsaved.ok) return finish(false, unsaved.stage ?? 'unsaved', unsaved)
    if (edited.edit !== 'README.md' || JSON.stringify(unsaved.marked) !== '["README.md"]') return finish(false, 'unsaved-dot-on-the-wrong-tab', unsaved)
    if (!unsaved.kept) return finish(false, 'closing-unsaved-text-beside-its-preview-did-not-ask', unsaved)
    if (!dropped) return finish(false, 'dont-save-did-not-close', unsaved)

    // --- the same preview twice, and a file nothing previews ----------------------------------------
    const menus = await js<{ ok: boolean; stage?: string; previews?: number; tsOffered?: string[] | null }>(`(async () => {
      ${helpers}
      const preview = tabsOf(${JSON.stringify(readme)}, 'markdown.preview')[0]
      menus.answer = () => 'markdown.preview'
      row('README.md').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await until(() => activeTab()?.id === preview.id)
      menus.answer = null
      const previews = tabsOf(${JSON.stringify(readme)}, 'markdown.preview').length
      row('src').click()
      const ts = await until(() => row('app.ts'))
      if (!ts) return { ok: false, stage: 'no-app-ts-row' }
      let tsOffered = null
      menus.answer = (items) => { tsOffered = items.map(i => i.kind === 'separator' ? '—' : i.label); return null }
      ts.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await sleep(300)
      menus.answer = null
      return { ok: activeTab()?.id === preview.id, stage: 'preview-not-reactivated', previews, tsOffered }
    })()`)
    trail.push(`previews of README.md after asking twice: ${menus.previews}; app.ts's menu: ${menus.tsOffered?.join(' | ')}`)
    if (!menus.ok) return finish(false, menus.stage ?? 'menus', menus)
    if (menus.previews !== 1) return finish(false, 'asking-twice-opened-two-previews', menus)
    // The tree's own menu, as for any file, with nothing in it that previews.
    if (!menus.tsOffered || menus.tsOffered.includes('Open Preview')) return finish(false, 'a-file-nothing-previews-was-offered-a-preview', menus.tsOffered)

    // --- the file changes while it is read ---------------------------------------------------------
    // The picture the document has shown as missing since it opened turns up, and then the document
    // changes: the redraw asks for the picture again.
    writeFileSync(join(root, 'docs', 'later.png'), solidPng(30, 20))
    writeFileSync(readme, readmeText + '\n## Late\n\nThe picture is there now.\n')
    const late = await js<boolean>(`(async () => {
      ${helpers}
      await until(() => doc()?.querySelector('#user-content-late'), 5000)
      return !!(await until(() => [...doc().querySelectorAll('img')].find(i => i.complete && i.naturalWidth === 30), 5000))
    })()`)
    trail.push(`a picture written after the document, shown at its next change: ${late}`)
    if (!late) return finish(false, 'a-picture-that-turned-up-was-not-shown')

    // --- find in the document -----------------------------------------------------------------------
    // Cmd+F in the preview. Matches are painted, not marked up, so the document stays the nodes it
    // was; text is found as it reads — across bold, across coloured code's tokens, in any case — and
    // never from one block into the next; a match folded in a <details> is opened to.
    const finds = await js<Record<string, unknown>>(`(async () => {
      ${helpers}
      const scroller = document.querySelector('.markdown__scroller')
      const box = () => document.querySelector('.markdown__findbox')
      const painted = (name) => CSS.highlights.get(name)?.size ?? 0
      const said = () => document.querySelector('.markdown__findcount')?.textContent + ' (' + painted('markdown-find') + '/' + painted('markdown-find-active') + ')'
      const key = (target, key, more = {}) => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...more }))
      const type = async (text) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box(), text)
        box().dispatchEvent(new Event('input', { bubbles: true }))
        await sleep(150)
        return said()
      }
      const enter = async (shift = false) => { key(box(), 'Enter', { shiftKey: shift }); await sleep(150); return said() }
      const inView = () => {
        const range = [...(CSS.highlights.get('markdown-find-active') ?? [])][0]
        if (!range) return false
        const r = range.getBoundingClientRect(), v = scroller.getBoundingClientRect()
        return r.height > 0 && r.top >= v.top && r.bottom <= v.bottom
      }
      const nodes = doc().querySelectorAll('*').length
      scroller.scrollTop = 0
      scroller.focus()
      key(scroller, 'f', ${JSON.stringify(process.platform === 'darwin' ? { metaKey: true } : { ctrlKey: true })})
      if (!(await until(() => box() && document.activeElement === box(), 3000))) return { ok: false, stage: 'cmd-f-opened-no-find-bar' }
      const filler = await type('FILLER   paragraph 1')
      const next = await enter()
      const wrapped = [await enter(true), await enter(true)]
      const last = { top: Math.round(scroller.scrollTop), inView: inView() }
      const bold = await type('some bold')
      const code = await type('const tabbed')
      const across = await type('done todo')
      const details = doc().querySelector('details')
      const needle = await type('needle')
      return {
        ok: true, filler, next, wrapped, last, bold, code, across, needle,
        opened: details?.open, needleInView: inView(), sameNodes: doc().querySelectorAll('*').length === nodes
      }
    })()`)
    trail.push(`find: ${JSON.stringify(finds)}`)
    if (!finds.ok) return finish(false, finds.stage as string, finds)
    // The fillers 1 and 10 to 19, twice over; "1 of" because the reader was at the top.
    if (finds.filler !== '1 of 22 (22/1)' || finds.next !== '2 of 22 (22/1)') return finish(false, 'find-counted-wrong', finds)
    if (JSON.stringify(finds.wrapped) !== '["1 of 22 (22/1)","22 of 22 (22/1)"]') return finish(false, 'find-did-not-wrap', finds)
    if (!(finds.last as { inView: boolean }).inView || (finds.last as { top: number }).top < 300) return finish(false, 'find-did-not-scroll-to-the-match', finds)
    if (finds.bold !== '1 of 1 (1/1)' || finds.code !== '1 of 1 (1/1)') return finish(false, 'find-missed-text-split-across-elements', finds)
    if (finds.across !== 'No results (0/0)') return finish(false, 'find-ran-from-one-block-into-the-next', finds)
    if (finds.needle !== '1 of 1 (1/1)' || finds.opened !== true || !finds.needleInView) return finish(false, 'find-did-not-open-the-details-it-found-in', finds)
    if (!finds.sameNodes) return finish(false, 'find-changed-the-document', finds)

    // The file grows under the open bar, as a plan an agent is writing does: the new match is
    // counted, the bar stays on the one it was on, the <details> it opened stays open, and the
    // reader — who has scrolled away from it by hand — is not taken back there.
    const before = await js<number>(`(() => { const s = document.querySelector('.markdown__scroller'); s.scrollTop = 1500; return s.scrollTop })()`)
    writeFileSync(readme, readmeText + '\n## Late\n\nThe picture is there now.\n\nAnother needle, written while the bar was open.\n')
    const grown = await js<Record<string, unknown>>(`(async () => {
      ${helpers}
      const scroller = document.querySelector('.markdown__scroller')
      const count = () => document.querySelector('.markdown__findcount')?.textContent
      const counted = await until(() => count() === '1 of 2', 5000)
      const top = scroller.scrollTop
      const unfolded = doc().querySelector('details')?.open
      document.querySelector('.markdown__findbox').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await sleep(150)
      return {
        counted: !!counted, top, unfolded,
        closed: !document.querySelector('.markdown__findbox'),
        painted: (CSS.highlights.get('markdown-find')?.size ?? 0) + (CSS.highlights.get('markdown-find-active')?.size ?? 0),
        selected: String(window.getSelection()),
        focused: document.activeElement === scroller,
        offered: !!bar('Find')
      }
    })()`)
    trail.push(`find, the file growing under it: ${JSON.stringify({ before, ...grown })}`)
    if (!grown.counted) return finish(false, 'find-did-not-follow-the-file', grown)
    if (Math.abs((grown.top as number) - before) > 1) return finish(false, 'find-moved-the-reader-on-a-redraw', { before, ...grown })
    if (grown.unfolded !== true) return finish(false, 'a-redraw-folded-the-details-away-again', grown)
    if (!grown.closed || grown.painted !== 0 || !grown.focused || !grown.offered) return finish(false, 'escape-did-not-close-find', grown)
    if (grown.selected !== 'needle') return finish(false, 'closing-find-did-not-select-the-match', grown)

    // Read from below the tall picture, and measure what the reader sees — where the Install heading
    // sits — while the file grows at its end, as a plan an agent is writing does. Nothing above the
    // reader changes, so nothing they are looking at may move: not by a scroll, and not by the page
    // being laid out for a frame without the pictures above.
    const where = `(() => {
      const scroller = document.querySelector('.markdown__scroller')
      const heading = doc()?.querySelector('#user-content-install')
      return heading && scroller ? Math.round(heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null
    })()`
    const reading = await js<number | null>(`(async () => {
      ${helpers}
      await until(() => [...doc().querySelectorAll('img')].find(i => i.complete && i.naturalHeight === 600))
      link('jump').click()
      await sleep(100)
      return ${where}
    })()`)
    writeFileSync(readme, readmeText + '\n## Late\n\nThe picture is there now.\n\n## Fresh\n\nWritten while it was open.\n')
    const fresh = await js<{ drawn: boolean; at: number | null }>(`(async () => {
      ${helpers}
      const drawn = !!(await until(() => doc()?.querySelector('#user-content-fresh'), 5000))
      await sleep(300)
      return { drawn, at: ${where} }
    })()`)
    trail.push(`a change at the end drawn: ${fresh.drawn}; Install heading at ${reading}px before, ${fresh.at}px after`)
    if (!fresh.drawn) return finish(false, 'change-on-disk-not-drawn')
    if (reading === null || Math.abs((fresh.at ?? 0) - reading) > 1) return finish(false, 'redraw-lost-the-readers-place', { reading, ...fresh })

    // --- away and back ------------------------------------------------------------------------------
    // Another tab takes the column and the preview unmounts; coming back finds its pictures already
    // here, so the page is its full height at once and the place is where it was — and the
    // <details> find opened is open again before it is laid out.
    const remount = await js<{ ok: boolean; stage?: string; at?: number | null; unfolded?: boolean }>(`(async () => {
      ${helpers}
      const preview = tabsOf(${JSON.stringify(readme)}, 'markdown.preview')[0]
      const guide = tabsOf(${JSON.stringify(join(root, 'docs', 'guide.md'))}, 'markdown.preview')[0]
      store.getState().setActiveTab('ws-markdown', guide.id)
      if (!(await until(() => document.querySelector('.markdown__where')?.textContent === 'docs/guide.md'))) return { ok: false, stage: 'guide-never-came' }
      store.getState().setActiveTab('ws-markdown', preview.id)
      if (!(await until(() => document.querySelector('.markdown__where')?.textContent === 'docs/README.md' && doc()?.querySelector('#user-content-install')))) {
        return { ok: false, stage: 'readme-never-came-back' }
      }
      await sleep(500)
      return { ok: true, at: ${where}, unfolded: doc()?.querySelector('details')?.open }
    })()`)
    trail.push(`away and back: Install heading at ${remount.at}px, the <details> find opened still open: ${remount.unfolded}`)
    if (!remount.ok) return finish(false, remount.stage ?? 'remount')
    if (remount.unfolded !== true) return finish(false, 'coming-back-folded-the-details-away', remount)
    if (Math.abs((remount.at ?? 0) - (fresh.at ?? 0)) > 2) return finish(false, 'coming-back-lost-the-readers-place', { before: fresh.at, after: remount.at })

    // --- documents that render to too much ---------------------------------------------------------
    const bombs = await js<{ wide: boolean; table: boolean; refs: string | null }>(`(async () => {
      ${helpers}
      const open = (id, path) => store.getState().openTab('ws-markdown', {
        id, kind: 'editor', title: 'Preview ' + path.split('/').pop(), pinned: false,
        filePath: path, repoId: null, readOnly: false, viewType: 'markdown.preview'
      })
      const at = (name) => document.querySelector('.markdown__where')?.textContent === 'docs/' + name
      open('md-wide', ${JSON.stringify(wide)})
      const wide = !!(await until(() => at('wide.md') && doc()?.textContent.includes('c999'), 15000))
      const table = !!doc()?.querySelector('table')
      open('md-refs', ${JSON.stringify(refs)})
      const refs = await until(() => at('refs.md') && noticeText().includes('renders to more') ? noticeText() : null, 15000)
      store.getState().closeTab('ws-markdown', 'md-wide')
      store.getState().closeTab('ws-markdown', 'md-refs')
      store.getState().setActiveTab('ws-markdown', tabsOf(${JSON.stringify(readme)}, 'markdown.preview')[0].id)
      await until(() => at('README.md') && doc()?.querySelector('h1'))
      return { wide, table, refs }
    })()`)
    trail.push(`a thousand-column table drawn as text: ${bombs.wide && !bombs.table}; a link used 20,000 times: "${bombs.refs}"`)
    if (!bombs.wide || bombs.table) return finish(false, 'oversized-table-was-built', bombs)
    if (bombs.refs !== 'This document renders to more than the preview can show.') return finish(false, 'link-expansion-not-stopped', bombs)

    // --- Mermaid diagrams ----------------------------------------------------------------------------
    // Drawn as pictures, never as markup: an SVG in an <img> that decodes at its own size, and no
    // <svg>, <style> or element of Mermaid's left in the shell's page. A label's script runs
    // nowhere. A diagram that cannot be drawn says why over the text it was written as.
    const shownDiagrams = await js<{ ok: boolean; stage?: string; [k: string]: unknown }>(`(async () => {
      ${helpers}
      const styles = document.querySelectorAll('style').length
      store.getState().openTab('ws-markdown', {
        id: 'md-diagrams', kind: 'editor', title: 'Preview diagrams.md', pinned: false,
        filePath: ${JSON.stringify(diagrams)}, repoId: null, readOnly: false, viewType: 'markdown.preview'
      })
      const pictures = () => [...(doc()?.querySelectorAll('.markdown-mermaid--drawn img') ?? [])]
      const ready = await until(() => document.querySelector('.markdown__where')?.textContent === 'docs/diagrams.md'
        && pictures().length === 3 && doc().querySelectorAll('.markdown-mermaid--failed').length === 3
        && pictures().every(i => i.complete && i.naturalWidth > 0), 30000)
      if (!ready) {
        return { ok: false, stage: 'diagrams-never-drawn', drawn: pictures().length, html: doc()?.innerHTML.slice(0, 2000) }
      }
      await sleep(300)
      const failed = [...doc().querySelectorAll('.markdown-mermaid--failed')]
      return {
        ok: true,
        sizes: pictures().map(i => [i.naturalWidth, i.naturalHeight, Number(i.getAttribute('width')), Number(i.getAttribute('height'))]),
        sources: pictures().map(i => i.src.slice(0, 30)),
        alts: pictures().map(i => i.alt),
        failed: failed.map(f => [f.querySelector('.markdown-mermaid__said')?.textContent, f.querySelector('.markdown-mermaid__reason')?.textContent.slice(0, 60)]),
        written: failed.map(f => f.querySelector('pre code.language-mermaid')?.textContent.slice(0, 20)),
        markup: doc().querySelectorAll('svg, style, foreignObject, script').length,
        leftover: document.querySelectorAll('.markdown-mermaid-stage, [id^="markdown-mermaid-"], [id^="dmarkdown-mermaid-"], .mermaidTooltip, #cy').length,
        styles: document.querySelectorAll('style').length - styles,
        ran: window.__mdPwned ?? null
      }
    })()`)
    trail.push(`diagrams: ${JSON.stringify(shownDiagrams)}`)
    if (!shownDiagrams.ok) return finish(false, shownDiagrams.stage ?? 'diagrams', shownDiagrams)
    if (shownDiagrams.ran !== null) return finish(false, 'a-diagram-ran-script', shownDiagrams)
    if (shownDiagrams.markup !== 0 || shownDiagrams.leftover !== 0 || shownDiagrams.styles !== 0) {
      return finish(false, 'mermaid-left-markup-in-the-page', shownDiagrams)
    }
    const sizes = shownDiagrams.sizes as number[][]
    if (!sizes.every(([w, h, aw, ah]) => w === aw && h === ah && w > 50 && h > 50)) return finish(false, 'diagram-picture-not-at-its-own-size', shownDiagrams)
    if (!(shownDiagrams.sources as string[]).every((s) => s.startsWith('data:image/svg+xml'))) return finish(false, 'diagram-not-a-picture', shownDiagrams)
    if (JSON.stringify(shownDiagrams.alts) !== '["Diagram","Rigee and the preview","Diagram"]') return finish(false, 'diagram-alt-text-wrong', shownDiagrams)
    const failed = shownDiagrams.failed as string[][]
    if (!failed.every(([said]) => said === 'This diagram could not be drawn.')) return finish(false, 'diagram-failure-not-said', shownDiagrams)
    if (failed[0]?.[1] !== 'Mermaid does not know this kind of diagram.') return finish(false, 'unknown-diagram-not-said', shownDiagrams)
    if (!failed[1]?.[1]?.startsWith('Parse error on line')) return finish(false, 'parse-error-not-said', shownDiagrams)
    if (!/^This diagram is \d+ characters long, past the 50000/.test(failed[2]?.[1] ?? '')) return finish(false, 'long-diagram-not-refused', shownDiagrams)
    if (JSON.stringify(shownDiagrams.written) !== JSON.stringify(['not a diagram at all', 'flowchart TD\n  A -->', 'flowchart TD\n  %% xx'])) {
      return finish(false, 'undrawn-diagram-not-shown-as-written', shownDiagrams)
    }
    if (process.env.RIGEE_SHOT) writeFileSync(process.env.RIGEE_SHOT.replace(/(\.png)?$/, '-diagrams.png'), (await wc.capturePage()).toPNG())

    // The file changes below the diagrams, as a plan an agent is writing does: each picture stays
    // the element it was, never drawn again. Then the first diagram is edited: until it is drawn
    // again the picture it had stays in its place, and its text never reaches the page.
    // Anything put on the page with the edited diagram's text in it: there should never be any.
    await js(`(() => {
      window.__mdFirst = document.querySelector('.markdown__doc .markdown-mermaid--drawn')
      window.__mdSeen = []
      window.__mdWatch = new MutationObserver((records) => {
        for (const r of records) for (const n of r.addedNodes) {
          if (n.textContent?.includes('Plan v2')) window.__mdSeen.push(n.nodeName + ': ' + n.textContent.slice(0, 40))
        }
      })
      window.__mdWatch.observe(document.querySelector('.markdown__doc'), { childList: true, subtree: true, characterData: true })
    })()`)
    writeFileSync(diagrams, diagramsText('Plan', ' And more, written while it was open.'))
    const kept = await js<{ redrawn: boolean; same: boolean }>(`(async () => {
      ${helpers}
      const redrawn = !!(await until(() => doc()?.textContent.includes('And more'), 5000))
      return { redrawn, same: doc().querySelector('.markdown-mermaid--drawn') === window.__mdFirst }
    })()`)
    writeFileSync(diagrams, diagramsText('Plan v2', ' And more, written while it was open.'))
    const reworked = await js<{ redrawn: boolean; seen: string[] }>(`(async () => {
      ${helpers}
      const old = window.__mdFirst.querySelector('img').src
      const redrawn = !!(await until(() => {
        const img = doc()?.querySelector('.markdown-mermaid img')
        return img && img.src !== old && img.complete && img.naturalWidth > 0
      }, 10000))
      window.__mdWatch.disconnect()
      return { redrawn, seen: window.__mdSeen }
    })()`)
    trail.push(`a change below the diagrams kept their pictures as they were: ${JSON.stringify(kept)}; editing one: ${JSON.stringify(reworked)}`)
    if (!kept.redrawn || !kept.same) return finish(false, 'a-redraw-drew-an-unchanged-diagram-again', kept)
    if (!reworked.redrawn) return finish(false, 'an-edited-diagram-was-not-drawn-again', reworked)
    if (reworked.seen.length !== 0) return finish(false, 'an-edited-diagram-flashed-its-text', reworked)
    await js(`(async () => {
      ${helpers}
      store.getState().closeTab('ws-markdown', 'md-diagrams')
      store.getState().setActiveTab('ws-markdown', tabsOf(${JSON.stringify(readme)}, 'markdown.preview')[0].id)
      await until(() => document.querySelector('.markdown__where')?.textContent === 'docs/README.md' && doc()?.querySelector('h1'))
    })()`)

    // --- the folder goes, and comes back --------------------------------------------------------------
    // A checkout of a branch without it, and back again: the preview says what happened, and then
    // follows the file again — including the change after, which needs the folder watched anew.
    rmSync(join(root, 'docs'), { recursive: true, force: true })
    const gone = await js<string | null>(`(async () => {
      ${helpers}
      return await until(() => noticeText().includes('no longer there') ? noticeText() : null, 5000)
    })()`)
    trail.push(`folder deleted: "${gone}"`)
    if (gone !== 'README.md is no longer there.') return finish(false, 'deletion-not-said', gone)
    mkdirSync(join(root, 'docs'), { recursive: true })
    writeFileSync(readme, readmeText)
    const back = await js<boolean>(`(async () => { ${helpers}; return !!(await until(() => !noticeText() && doc()?.querySelector('h1'), 8000)) })()`)
    writeFileSync(readme, readmeText + '\n## Again\n\nFollowed after the folder came back.\n')
    const again = await js<boolean>(`(async () => { ${helpers}; return !!(await until(() => doc()?.querySelector('#user-content-again'), 8000)) })()`)
    trail.push(`folder back: drawn again ${back}, and a change after it followed: ${again}`)
    if (!back) return finish(false, 'recreated-folder-not-drawn')
    if (!again) return finish(false, 'change-after-the-folder-came-back-not-followed')

    // --- renamed in the tree ----------------------------------------------------------------------
    // The tree's own Rename, from its menu: the preview follows the file and stays a preview, under
    // its new name, still watching it.
    const renamed = await js<{ ok: boolean; stage?: string; viewType?: string; title?: string }>(`(async () => {
      ${helpers}
      const file = await until(() => row('README.md'))
      if (!file) return { ok: false, stage: 'no-readme-row-after-the-folder-came-back' }
      menus.answer = () => 'rename'
      file.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      const input = await until(() => document.querySelector('.explorer__input'))
      menus.answer = null
      if (!input) return { ok: false, stage: 'no-name-box' }
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'OVERVIEW.md')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await sleep(50)
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }))
      const tab = await until(() => { const t = activeTab(); return t?.filePath.endsWith('OVERVIEW.md') ? t : null }, 8000)
      if (!tab) return { ok: false, stage: 'the-preview-did-not-follow-the-rename' }
      const drawn = await until(() => document.querySelector('.markdown__where')?.textContent === 'docs/OVERVIEW.md' && doc()?.querySelector('h1'), 8000)
      return { ok: !!drawn, stage: 'the-renamed-preview-never-drew', viewType: tab.viewType, title: tab.title }
    })()`)
    const overview = join(root, 'docs', 'OVERVIEW.md')
    if (renamed.ok) writeFileSync(overview, readmeText + '\n## Renamed\n\nStill followed under its new name.\n')
    const followed = renamed.ok && (await js<boolean>(`(async () => { ${helpers}; return !!(await until(() => doc()?.querySelector('#user-content-renamed'), 8000)) })()`))
    trail.push(`renamed in the tree: the tab is "${renamed.title}", ${renamed.viewType}; a change to OVERVIEW.md followed: ${followed}`)
    if (!renamed.ok) return finish(false, renamed.stage ?? 'rename', renamed)
    if (renamed.viewType !== 'markdown.preview' || renamed.title !== 'Preview OVERVIEW.md') return finish(false, 'a-renamed-preview-stopped-being-one', renamed)
    if (!followed) return finish(false, 'the-renamed-file-is-not-watched')

    // --- in Chinese ---------------------------------------------------------------------------------
    // Chosen in Settings with the preview open: its toolbar and find bar change at once, the shell's
    // menu offers the preview in the manifest's own words, and the next redraw says the alert's title
    // and why a picture is missing — the last from main — in Chinese too.
    const chinese = await js<{ ok: boolean; stage?: string; [k: string]: unknown }>(`(async () => {
      ${helpers}
      store.getState().setSettingsOpen(true)
      const select = await until(() => document.querySelector('.modal--settings .settings__select'), 10000)
      if (!select) return { ok: false, stage: 'no-language-menu' }
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'zh-CN')
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await sleep(50)
      ;[...document.querySelectorAll('.modal--settings .modal__actions .btn--primary')].pop()?.click()
      if (!(await until(() => !document.querySelector('.modal--settings'), 5000))) return { ok: false, stage: 'settings-did-not-close' }
      const toolbar = await until(() => bar('编辑') && bar('重新加载') && bar('查找') ? [...document.querySelectorAll('.markdown__bar .btn')].map(b => b.textContent) : null, 5000)
      const offered = plugins.editorsOnRequest('/x/notes.md')
      const scroller = document.querySelector('.markdown__scroller')
      scroller.focus()
      scroller.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true, cancelable: true, ${process.platform === 'darwin' ? 'metaKey' : 'ctrlKey'}: true }))
      const box = await until(() => document.querySelector('.markdown__findbox'), 3000)
      if (!box) return { ok: false, stage: 'cmd-f-opened-no-find-bar-in-chinese' }
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, 'needle')
      box.dispatchEvent(new Event('input', { bubbles: true }))
      const count = await until(() => document.querySelector('.markdown__findcount')?.textContent?.startsWith('第') ? document.querySelector('.markdown__findcount').textContent : null, 3000)
      const placeholder = box.placeholder
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      return { ok: true, toolbar, offered, count, placeholder }
    })()`)
    writeFileSync(overview, readmeText + '\n## Renamed\n\nStill followed under its new name.\n\n## Chinese\n\nDrawn again in Chinese.\n')
    // `<img src="x">` is refused by main, which says why: not a picture.
    const redrawnInChinese = await js<{ alert?: string; front?: string; refused?: string[] | null }>(`(async () => {
      ${helpers}
      await until(() => doc()?.querySelector('#user-content-chinese'), 8000)
      const box = await until(() => doc().querySelector('.markdown-image[title^="x 不"]'), 5000)
      return {
        alert: doc().querySelector('.markdown-alert--warning .markdown-alert__title')?.textContent,
        front: getComputedStyle(doc().querySelector('.markdown-frontmatter'), '::before').content,
        refused: box ? [box.textContent, box.title] : null
      }
    })()`)
    // A diagram Mermaid does not know, remembered from when the preview was in English, is said not
    // to be drawn in Chinese: what is remembered is why, not the words for it.
    writeFileSync(diagrams, diagramsText('Plan'))
    const diagramInChinese = await js<string[] | null>(`(async () => {
      ${helpers}
      store.getState().openTab('ws-markdown', {
        id: 'md-diagrams-zh', kind: 'editor', title: 'Preview diagrams.md', pinned: false,
        filePath: ${JSON.stringify(diagrams)}, repoId: null, readOnly: false, viewType: 'markdown.preview'
      })
      const failed = await until(() => document.querySelector('.markdown__where')?.textContent === 'docs/diagrams.md'
        && doc()?.querySelector('.markdown-mermaid--failed'), 10000)
      const said = failed ? [failed.querySelector('.markdown-mermaid__said')?.textContent, failed.querySelector('.markdown-mermaid__reason')?.textContent] : null
      store.getState().closeTab('ws-markdown', 'md-diagrams-zh')
      return said
    })()`)
    trail.push(`in Chinese: ${JSON.stringify({ ...chinese, ...redrawnInChinese, diagram: diagramInChinese })}`)
    if (!chinese.ok) return finish(false, chinese.stage ?? 'chinese', chinese)
    if (JSON.stringify(chinese.toolbar) !== '["编辑","重新加载","查找"]') return finish(false, 'toolbar-not-in-chinese', chinese)
    if (JSON.stringify(chinese.offered) !== '[{"viewType":"markdown.preview","label":"打开预览"}]') return finish(false, 'menu-label-not-in-chinese', chinese)
    if (chinese.count !== '第 1 个，共 1 个' || chinese.placeholder !== '在文档中查找') return finish(false, 'find-bar-not-in-chinese', chinese)
    if (redrawnInChinese.alert !== '警告' || redrawnInChinese.front !== '"前置元数据"') return finish(false, 'document-labels-not-in-chinese', redrawnInChinese)
    if (JSON.stringify(redrawnInChinese.refused) !== '["图片","x 不是图片"]') return finish(false, 'mains-words-not-in-chinese', redrawnInChinese)
    if (JSON.stringify(diagramInChinese) !== '["无法绘制此图表。","Mermaid 不认识这种图表。"]') return finish(false, 'diagram-failure-not-in-chinese', diagramInChinese)

    finish(true, 'previewed')
  } catch (err) {
    console.error('[smoke:markdown] threw:', err)
    finish(false, 'threw')
  }
}

/**
 * A document from before heat: two workspaces with no activity record, one of them with a record
 * nobody could compute with. Planted during module evaluation, as the migrate mode's is, because
 * `loadState()` reads the document once and caches it for the life of the process.
 */
function plantHeatDocument(dir: string): void {
  const folder = join(dir, 'heat', 'before')
  mkdirSync(folder, { recursive: true })
  const workspace = (id: string, name: string): Workspace => ({
    id, name, createdAt: 1, lastOpenedAt: 1,
    folders: [{ path: folder, name: 'before', isGitRepo: false, repoRoot: null }]
  })
  writeFileSync(join(dir, 'workspaces.json'), JSON.stringify({
    version: 4,
    workspaces: [workspace('ws-before', 'before'), workspace('ws-garbled', 'garbled')],
    activeWorkspaceId: '__scratch__',
    ui: { 'ws-garbled': { activity: { since: 7, days: 'lots' } } },
    keybindings: {}
  }, null, 2), 'utf8')
  console.log('[smoke:heat] planted a document from before heat in the throwaway userData directory')
}

/**
 * End-to-end check of workspace heat: the side bar ordered and coloured by how recently, and how
 * much, each workspace has been used, the order held still while the pointer is over it, use and terminal output each
 * counted — output in a workspace nobody is looking at, too — and the cold ones cleared out through
 * their checklist, with what it all comes to read back from disk.
 *
 * It starts from workspaces that predate heat, because that is where everybody upgrading starts,
 * and none of them may come up cold. `RIGEE_SHOT_DIR` leaves PNGs of the list and the checklist.
 */
async function runHeatSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const dir = app.getPath('userData')
  const trail: string[] = []
  const js = async <T>(code: string): Promise<T> => (await wc.executeJavaScript(code, true)) as T
  const finish = (ok: boolean, stage: string, extra?: unknown): void => {
    console.log('[smoke:heat]', JSON.stringify({ ok, stage, trail, ...(extra === undefined ? {} : { extra }) }))
    app.exit(ok ? 0 : 1)
  }
  const shoot = async (name: string): Promise<void> => {
    const to = process.env.RIGEE_SHOT_DIR
    if (!to) return
    writeFileSync(join(to, `${name}.png`), (await wc.capturePage()).toPNG())
    trail.push(`photographed ${name}`)
  }
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const folders = Object.fromEntries(
    ['hot', 'warm', 'agent', 'cool', 'new', 'cold', 'stale', 'chatty', 'quiet'].map((name) => {
      const path = join(dir, 'heat', name)
      mkdirSync(path, { recursive: true })
      return [name, path]
    })
  )
  const helpers = `
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const { store, getTerminal, paneKey, newTerminalTab } = window.__rigee
    const until = async (test, ms = 10000) => {
      for (let waited = 0; waited < ms; waited += 100) { const v = test(); if (v) return v; await sleep(100) }
      return null
    }
    const DAY = 86400000
    const pad = (n) => String(n).padStart(2, '0')
    const day = (n) => { const d = new Date(Date.now() - n * DAY); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) }
    const folders = ${JSON.stringify(folders)}
    const workspace = (id, name) => ({
      id, name, createdAt: Date.now(), lastOpenedAt: Date.now(),
      folders: [{ path: folders[name], name, isGitRepo: false, repoRoot: null }]
    })
    const rows = () => [...document.querySelectorAll('.workspace-list .row')]
    const row = (label) => rows().find(r => r.querySelector('.row__label').textContent === label)
    // A row's heat as drawn: 'cold', or what its colour is mixed by, 0 to 1.
    const heat = (label) => {
      const r = row(label)
      return !r ? undefined : r.classList.contains('heat--cold') ? 'cold' : Number(r.style.getPropertyValue('--heat'))
    }
    const meta = (label) => row(label)?.querySelector('.row__meta')?.textContent
    const divider = () => document.querySelector('.workspace-list .heat-divider')?.textContent || ''
    // The list as it reads down the side bar, the divider as a bar.
    const layout = () => [...(row('Scratch')?.parentElement?.children ?? [])]
      .map(e => e.classList.contains('heat-divider') ? '|' : e.querySelector('.row__label')?.textContent ?? '?')
    const activity = (id) => store.getState().activityByWorkspace[id]`
  /**
   * The middle of a workspace's row, in the window's coordinates, as a pointer would reach it —
   * scrolled into view first, as a person would: the list scrolls, and a point below its fold is
   * on whatever is drawn there instead.
   */
  const rowCentre = (label: string): Promise<{ x: number; y: number } | null> => js(`(() => {
    ${helpers}
    row(${JSON.stringify(label)})?.scrollIntoView({ block: 'nearest' })
    const r = row(${JSON.stringify(label)})?.getBoundingClientRect()
    return r ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null
  })()`)
  const pointTo = (at: { x: number; y: number }): void => wc.sendInputEvent({ type: 'mouseMove', x: at.x, y: at.y })
  // The middle of the centre pane: well away from the list.
  const away = { x: 760, y: 460 }
  const layout = (): Promise<string> => js(`(() => { ${helpers}; return layout().join(' ') })()`)
  const readDoc = (): {
    workspaces?: Workspace[]
    settings?: { workspaceSort?: string }
    ui?: Record<string, { activity?: WorkspaceActivity; layout?: { workspacesHeight?: number } }>
  } => {
    try { return JSON.parse(readFileSync(join(dir, 'workspaces.json'), 'utf8')) } catch { return {} }
  }

  try {
    // --- the workspaces there were before heat -------------------------------------------------
    const booted = await js<{ ok: boolean; stage?: string; today?: string; before?: unknown; garbled?: unknown; heats?: Array<number | string>; divider?: string }>(`(async () => {
      ${helpers}
      if (!(await until(() => store.getState().ready && row('garbled'), 15000))) return { ok: false, stage: 'never-ready' }
      await sleep(300)
      return { ok: true, today: day(0), before: activity('ws-before'), garbled: activity('ws-garbled'),
        heats: [heat('before'), heat('garbled')], divider: divider() }
    })()`)
    if (!booted.ok) return finish(false, booted.stage ?? 'boot')
    const fresh = JSON.stringify({ since: booted.today, days: [] })
    trail.push(`before heat, read back as ${JSON.stringify(booted.before)}; the garbled one as ${JSON.stringify(booted.garbled)}`)
    if (JSON.stringify(booted.before) !== fresh) return finish(false, 'a-workspace-from-before-heat-did-not-start-today')
    if (JSON.stringify(booted.garbled) !== fresh) return finish(false, 'a-garbled-record-was-not-replaced')
    if (booted.heats?.join() !== '0,0' || booted.divider) {
      return finish(false, 'a-workspace-from-before-heat-came-up-cold', booted)
    }
    trail.push('neither came up cold, nor lit')

    // --- ordered and coloured --------------------------------------------------------------------
    const planted = await js<{ layout: string; heats: Record<string, number | string>; metas: Record<string, string>; divider: string; hint: string }>(`(async () => {
      ${helpers}
      const now = Date.now()
      const s = store.getState()
      s.setWorkspaces([...s.workspaces, workspace('ws-hot', 'hot'), workspace('ws-warm', 'warm'),
        workspace('ws-agent', 'agent'), workspace('ws-cool', 'cool'), workspace('ws-new', 'new'),
        workspace('ws-cold', 'cold'), workspace('ws-stale', 'stale')])
      // Eleven days of use behind today, all of them in ws-hot: that is the clock the others age by.
      const hotDays = [{ day: day(0), used: 90, output: 0 }]
      for (let i = 1; i <= 11; i++) hotDays.push({ day: day(i), used: 30, output: 0 })
      store.setState((st) => ({ activityByWorkspace: { ...st.activityByWorkspace,
        'ws-hot': { since: day(11), usedAt: now - 5.5 * 60000, days: hotDays },
        'ws-warm': { since: day(0), usedAt: now - 1.5 * 3600000, days: [{ day: day(0), used: 20, output: 0 }] },
        'ws-agent': { since: day(0), outputAt: now - 3.5 * 60000, days: [{ day: day(0), used: 0, output: 300 }] },
        'ws-cool': { since: day(3), usedAt: now - 3.5 * DAY, days: [{ day: day(3), used: 2, output: 0 }] },
        'ws-cold': { since: day(11), usedAt: now - 11.5 * DAY, days: [{ day: day(11), used: 60, output: 0 }] },
        'ws-stale': { since: day(13), usedAt: now - 13.5 * DAY, days: [{ day: day(13), used: 10, output: 0 }] }
      } }))
      await sleep(400)
      const labels = layout().filter(l => l !== '|')
      return { layout: layout().join(' '), divider: divider(), hint: document.querySelector('.heat-hint')?.textContent || '',
        heats: Object.fromEntries(labels.map(l => [l, heat(l)])), metas: Object.fromEntries(labels.map(l => [l, meta(l)])) }
    })()`)
    trail.push(`the list: ${planted.layout}`)
    if (planted.layout !== 'Scratch hot warm agent cool before garbled new | cold stale') return finish(false, 'not-ordered-by-heat', planted)
    // Mostly how recently, partly how much: hot used minutes ago after eleven busy days; warm an
    // hour and a half ago; agent only printing, minutes ago; cool a couple of minutes three days
    // of use ago; nothing ever in the rest.
    const between = (lo: number, hi: number) => (h: number | string | undefined): boolean => typeof h === 'number' && h > lo && h < hi
    const wanted: Record<string, (h: number | string | undefined) => boolean> = {
      Scratch: (h) => h === 0, hot: between(0.95, 1.01), warm: between(0.5, 0.8), agent: between(0.2, 0.45),
      cool: between(0, 0.2), before: (h) => h === 0, garbled: (h) => h === 0, new: (h) => h === 0,
      cold: (h) => h === 'cold', stale: (h) => h === 'cold'
    }
    const wrong = Object.entries(wanted).filter(([label, ok]) => !ok(planted.heats[label]))
    trail.push(`heats: ${JSON.stringify(planted.heats)}`)
    if (wrong.length > 0) return finish(false, 'wrong-heats', { wrong: wrong.map(([label]) => label), heats: planted.heats })
    trail.push('an agent printing on its own is lit, but less than the user lights one up')
    const times = ['hot', 'agent', 'warm', 'cool', 'new', 'cold', 'stale'].map((l) => `${l} ${planted.metas[l] || '—'}`).join(', ')
    trail.push(`last active: ${times}`)
    if (times !== 'hot 5m, agent 3m, warm 1h, cool 3d, new —, cold 11d, stale 13d') return finish(false, 'wrong-times', planted.metas)
    if (!planted.divider.includes('Cold · 2')) return finish(false, 'no-cold-divider', planted.divider)
    if (planted.hint !== '2 cold') return finish(false, 'no-cold-hint-in-the-header', planted.hint)
    trail.push(`the header says ${planted.hint}, the list scrolling or not`)
    await shoot('heat-list')
    if (process.env.RIGEE_SHOT_DIR) {
      await js(`(async () => { ${helpers}; row('stale').scrollIntoView({ block: 'end' }); await sleep(150) })()`)
      await shoot('heat-cold')
      await js(`(async () => { ${helpers}; row('Scratch').scrollIntoView({ block: 'start' }); await sleep(150) })()`)
    }

    // --- held still under the pointer --------------------------------------------------------
    const coolAt = await rowCentre('cool')
    if (!coolAt) return finish(false, 'no-cool-row')
    pointTo(coolAt)
    await sleep(250)
    const underPointer = await js<{ layout: string; heat: number | string }>(`(async () => {
      ${helpers}
      const a = activity('ws-cool')
      store.getState().setActivity('ws-cool', { ...a, usedAt: Date.now(), days: [{ day: day(0), used: 500, output: 0 }, ...a.days] })
      await sleep(400)
      return { layout: layout().join(' '), heat: heat('cool') }
    })()`)
    trail.push(`with the pointer on it, cool lit to ${underPointer.heat} and the list stayed: ${underPointer.layout}`)
    if (typeof underPointer.heat !== 'number' || underPointer.heat < 0.95) return finish(false, 'heat-did-not-change-under-the-pointer', underPointer)
    if (underPointer.layout !== planted.layout) return finish(false, 'the-list-moved-under-the-pointer', underPointer)
    pointTo(away)
    await sleep(400)
    const resorted = await layout()
    trail.push(`pointer gone, the list re-sorted: ${resorted}`)
    if (resorted !== 'Scratch cool hot warm agent before garbled new | cold stale') return finish(false, 'did-not-re-sort-once-the-pointer-left', resorted)

    // --- a cold workspace, clicked --------------------------------------------------------------
    const coldAt = await rowCentre('cold')
    if (!coldAt) return finish(false, 'no-cold-row')
    pointTo(coldAt)
    await sleep(250)
    wc.sendInputEvent({ type: 'mouseDown', x: coldAt.x, y: coldAt.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: coldAt.x, y: coldAt.y, button: 'left', clickCount: 1 })
    await sleep(400)
    const clicked = await js<{ active: string; today: unknown; usedAgo: number; scratchUsed: boolean; layout: string; heat: number | string; selected: boolean; divider: string }>(`(() => {
      ${helpers}
      const a = activity('ws-cold')
      return { active: store.getState().activeWorkspaceId, today: a.days[0], usedAgo: Date.now() - a.usedAt,
        scratchUsed: activity('__scratch__').days.some(d => d.used > 0),
        layout: layout().join(' '), heat: heat('cold'), selected: row('cold').classList.contains('row--selected'), divider: divider() }
    })()`)
    trail.push(`clicking cold switched to ${clicked.active} and counted ${JSON.stringify(clicked.today)}`)
    if (clicked.active !== 'ws-cold') return finish(false, 'the-click-did-not-switch', clicked)
    if (JSON.stringify(clicked.today) !== JSON.stringify({ day: booted.today, used: 1, output: 0 }) || clicked.usedAgo > 5000) {
      return finish(false, 'switching-was-not-counted-as-use', clicked)
    }
    if (clicked.scratchUsed) return finish(false, 'the-press-in-the-list-counted-for-the-workspace-left')
    // Used just now, if only for a moment: at least a glance's heat, however long it was cold.
    if (typeof clicked.heat !== 'number' || clicked.heat < 0.5 || !clicked.selected) return finish(false, 'a-clicked-cold-workspace-did-not-warm', clicked)
    if (clicked.layout !== resorted) return finish(false, 'the-clicked-row-moved-under-the-pointer', clicked)
    if (!clicked.divider.includes('Cold · 1')) return finish(false, 'divider-still-counts-the-clicked-one', clicked.divider)
    trail.push(`it lit to ${clicked.heat} where it was, under the pointer: ${clicked.layout}`)
    pointTo(away)
    await sleep(400)
    const promoted = await layout()
    trail.push(`pointer gone: ${promoted}`)
    if (promoted !== 'Scratch cool hot warm cold agent before garbled new | stale') return finish(false, 'clicked-workspace-did-not-move-up', promoted)

    // --- a minute counts once -----------------------------------------------------------------
    const usedBefore = await js<number>(`window.__rigee.store.getState().activityByWorkspace['ws-cold'].days[0].used`)
    for (let i = 0; i < 5; i++) {
      keystroke(wc, 'Shift')
      await sleep(30)
    }
    await sleep(200)
    const usedAfter = await js<number>(`window.__rigee.store.getState().activityByWorkspace['ws-cold'].days[0].used`)
    trail.push(`five keystrokes took the minutes from ${usedBefore} to ${usedAfter}`)
    if (usedAfter - usedBefore > 1) return finish(false, 'keystrokes-counted-more-than-once-a-minute')

    // --- terminals printing, with nobody looking ---------------------------------------------
    const printing = await js<{ ok: boolean; stage?: string; left?: number; chatty?: WorkspaceActivity; quiet?: WorkspaceActivity | null; scratch?: WorkspaceActivity }>(`(async () => {
      ${helpers}
      const s = store.getState()
      s.setWorkspaces([...s.workspaces, workspace('ws-chatty', 'chatty'), workspace('ws-quiet', 'quiet')])
      await sleep(100)
      store.getState().setActiveWorkspace('ws-chatty')
      const chattyTab = newTerminalTab()
      store.getState().openTab('ws-chatty', chattyTab)
      if (!(await until(() => getTerminal(paneKey(chattyTab.id, chattyTab.activeLeafId))?.paneId, 15000))) return { ok: false, stage: 'chatty-terminal-never-started' }
      // Away before it prints: its shell waits three seconds first.
      store.getState().setActiveWorkspace('ws-quiet')
      const left = Date.now()
      const quietTab = newTerminalTab()
      store.getState().openTab('ws-quiet', quietTab)
      if (!(await until(() => getTerminal(paneKey(quietTab.id, quietTab.activeLeafId))?.paneId, 15000))) return { ok: false, stage: 'quiet-terminal-never-started' }
      if (!(await until(() => activity('ws-chatty')?.outputAt, 10000))) return { ok: false, stage: 'output-in-the-background-not-counted' }
      await sleep(1000)
      return { ok: true, left, chatty: activity('ws-chatty'), quiet: activity('ws-quiet') ?? null, scratch: activity('__scratch__') }
    })()`)
    if (!printing.ok) return finish(false, printing.stage ?? 'printing')
    trail.push(`chatty printed ${printing.chatty!.outputAt! - printing.left!} ms after it was left: ${JSON.stringify(printing.chatty!.days[0])}`)
    if (printing.chatty!.outputAt! <= printing.left!) return finish(false, 'output-was-counted-before-it-was-in-the-background')
    if (printing.chatty!.days[0]!.output !== 1) return finish(false, 'a-burst-counted-other-than-once', printing.chatty)
    if (printing.quiet?.outputAt) return finish(false, 'a-prompt-counted-as-output', printing.quiet)
    if (printing.scratch?.outputAt) return finish(false, 'scratch-prompt-counted-as-output', printing.scratch)
    trail.push('a prompt is not output: neither quiet nor Scratch has any')

    // --- sorted another way --------------------------------------------------------------------
    // From the sort button in the header. Its menu is native, so it is answered here: what it
    // offered is kept, and the order named is what the user "picked". The pointer stays off the
    // rows throughout, so no order is held.
    const sortBy = async (id: string): Promise<{ offered: string; layout: string }> => {
      await js(`(() => {
        window.__offered = ''
        window.__rigee.menus.answer = (items) => {
          window.__offered = items.filter(i => i.kind === 'item').map(i => i.label + (i.checked ? ' ✓' : '')).join(', ')
          window.__rigee.menus.answer = null
          return ${JSON.stringify(id)}
        }
      })()`)
      if (!(await clickAt(wc, '[aria-label="Sort workspaces"]'))) return { offered: 'no sort button', layout: '' }
      await sleep(400)
      return js(`(() => { ${helpers}; return { offered: window.__offered, layout: layout().join(' ') } })()`)
    }
    const sortOnDisk = async (want: string | undefined): Promise<boolean> => {
      for (let i = 0; i < 30; i++) {
        if (readDoc().settings?.workspaceSort === want) return true
        await sleep(100)
      }
      return false
    }
    const byHeat = await js<string>(`(async () => {
      ${helpers}
      // Each added at a time of its own, in an order that is neither the list's nor any other's.
      const hoursAgo = { cool: 1, stale: 2, before: 3, quiet: 4, hot: 5, garbled: 6, chatty: 7, cold: 8, new: 9, agent: 10, warm: 11 }
      const s = store.getState()
      s.setWorkspaces(s.workspaces.map(w => w.name in hoursAgo ? { ...w, createdAt: Date.now() - hoursAgo[w.name] * 3600000 } : w))
      await sleep(300)
      return layout().join(' ')
    })()`)
    trail.push(`by heat: ${byHeat}`)

    const byName = await sortBy('name')
    trail.push(`the sort menu: ${byName.offered}`)
    if (byName.offered !== 'Sort by Heat ✓, Sort by Last Active, Sort by Date Added, Sort by Name') return finish(false, 'sort-menu-wrong', byName)
    trail.push(`by name: ${byName.layout}`)
    if (byName.layout !== 'Scratch agent before chatty cold cool garbled hot new quiet stale warm') return finish(false, 'not-sorted-by-name', byName)
    const faded = await js<{ heat: number | string; hint: string }>(`(() => { ${helpers}; return { heat: heat('stale'), hint: document.querySelector('.heat-hint')?.textContent || '' } })()`)
    if (faded.heat !== 'cold' || faded.hint !== '1 cold') return finish(false, 'sorted-by-name-the-cold-one-lost-its-heat', faded)
    trail.push('stale keeps its place among the names, faded, and the header still says 1 cold')
    if (!(await sortOnDisk('name'))) return finish(false, 'the-order-was-not-saved', readDoc().settings)
    await shoot('heat-by-name')

    const byAdded = await sortBy('created')
    if (byAdded.offered !== 'Sort by Heat, Sort by Last Active, Sort by Date Added, Sort by Name ✓') return finish(false, 'sort-menu-did-not-tick-name', byAdded)
    trail.push(`by date added: ${byAdded.layout}`)
    if (byAdded.layout !== 'Scratch cool stale before quiet hot garbled chatty cold new agent warm') return finish(false, 'not-sorted-by-date-added', byAdded)

    // chatty printed after quiet was switched to, which was after cold was clicked, after cool was
    // used under the pointer; agent, hot and warm are as planted; nothing ever happened in the rest.
    const byRecent = await sortBy('recent')
    trail.push(`by last active: ${byRecent.layout}`)
    if (byRecent.layout !== 'Scratch chatty quiet cold cool agent hot warm before garbled new | stale') return finish(false, 'not-sorted-by-last-active', byRecent)

    const heatAgain = await sortBy('heat')
    trail.push(`by heat again: ${heatAgain.layout}`)
    if (heatAgain.layout !== byHeat) return finish(false, 'heat-did-not-come-back', heatAgain)
    if (!(await sortOnDisk(undefined))) return finish(false, 'heat-was-saved-as-something', readDoc().settings)
    trail.push('heat, the default, is saved as nothing')

    // --- the divider under the list ------------------------------------------------------------
    // Dragged for real: a splitter only follows a pointer it has captured, and capture only holds
    // while a button is really down, so a drag dispatched from inside the page would move nothing.
    const measure = (): Promise<{ top: number; block: number; rows: number; full: number; pane: number; below: number; at: { x: number; y: number }; lastRow: number; stored: number | null }> => js(`(() => {
      const block = document.querySelector('.workspace-list')
      const rows = block.lastElementChild
      const divider = block.nextElementSibling
      const r = divider.getBoundingClientRect()
      return {
        top: Math.round(block.getBoundingClientRect().top),
        block: block.offsetHeight, rows: rows.clientHeight, full: rows.scrollHeight,
        pane: block.parentElement.clientHeight, below: divider.nextElementSibling?.offsetHeight ?? 0,
        at: { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) },
        lastRow: Math.round([...rows.querySelectorAll('.row')].pop().getBoundingClientRect().bottom),
        stored: window.__rigee.store.getState().layout.workspacesHeight ?? null
      }
    })()`)
    const drag = async (from: { x: number; y: number }, toY: number): Promise<void> => {
      wc.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 })
      for (let i = 1; i <= 4; i++) {
        wc.sendInputEvent({ type: 'mouseMove', x: from.x, y: Math.round(from.y + ((toY - from.y) * i) / 4), modifiers: ['leftbuttondown'] })
        await sleep(30)
      }
      wc.sendInputEvent({ type: 'mouseUp', x: from.x, y: toY, button: 'left', clickCount: 1 })
      await sleep(300)
    }
    const heightOnDisk = async (want: number): Promise<boolean> => {
      for (let i = 0; i < 30; i++) {
        if (readDoc().ui?.['ws-hot']?.layout?.workspacesHeight === want) return true
        await sleep(100)
      }
      return false
    }
    const first = await measure()
    trail.push(`the list at first: ${first.block}px, its rows ${first.rows} of ${first.full}, in a panel of ${first.pane}`)
    if (first.stored !== null || first.rows !== 220) return finish(false, 'the-list-did-not-start-as-it-always-has', first)

    await drag(first.at, first.at.y + 81)
    const lower = await measure()
    trail.push(`down 81px: ${lower.block}px`)
    if (lower.block !== first.block + 81 || lower.stored !== first.block + 81) return finish(false, 'the-list-did-not-follow-the-divider', lower)
    if (Math.abs(lower.at.y - (first.at.y + 81)) > 1) return finish(false, 'the-divider-is-not-where-it-was-let-go', lower)

    await drag(lower.at, 880)
    const all = await measure()
    trail.push(`to the bottom of the window: ${all.block}px, its rows ${all.rows} of ${all.full}, the last ending at ${all.lastRow} and the divider at ${all.at.y}`)
    if (all.rows !== all.full) return finish(false, 'pulled-down-not-every-row-shows', all)
    if (all.stored !== all.block || all.at.y - all.lastRow > 6) return finish(false, 'the-divider-opened-a-gap-under-the-rows', all)
    await shoot('heat-divider-down')

    await drag(all.at, all.top + 20)
    const least = await measure()
    trail.push(`to the top: ${least.block}px, and the view below ${least.below} of ${least.pane}`)
    if (least.block !== 61 || least.stored !== 61) return finish(false, 'the-list-went-shorter-than-a-row', least)
    if (Math.abs(least.below - (least.pane - least.block - 1)) > 1) return finish(false, 'the-view-below-did-not-take-the-rest', least)
    if (!(await heightOnDisk(61))) return finish(false, 'the-height-was-not-saved', readDoc().ui?.['ws-hot']?.layout)

    // A short window, and more rows than it has room for: the view below keeps its room, whatever
    // the layout says and however far the divider is pulled.
    const win = BrowserWindow.fromWebContents(wc)
    win?.setSize(1400, 560)
    const squeezed = await js<{ block: number; pane: number }>(`(async () => {
      ${helpers}
      const s = store.getState()
      s.setWorkspaces([...s.workspaces, ...[1, 2, 3, 4, 5, 6].map(i => workspace('ws-extra' + i, 'cool'))])
      s.setLayout({ workspacesHeight: 5000 })
      await sleep(400)
      const block = document.querySelector('.workspace-list')
      return { block: block.offsetHeight, pane: block.parentElement.clientHeight }
    })()`)
    trail.push(`in a short window, told 5000px, the list took ${squeezed.block} of ${squeezed.pane}`)
    if (Math.abs(squeezed.pane - 120 - squeezed.block) > 1) return finish(false, 'a-short-window-lost-the-view-below', squeezed)
    const short = await measure()
    await drag(short.at, short.at.y + 100)
    const pulled = await measure()
    trail.push(`pulled 100px further: ${pulled.block}px, stored ${pulled.stored}`)
    if (pulled.stored !== pulled.pane - 120 || Math.abs(pulled.block - pulled.stored) > 1) return finish(false, 'pulled-past-the-room-for-the-view-below', pulled)
    await js(`(async () => {
      ${helpers}
      for (const i of [1, 2, 3, 4, 5, 6]) store.getState().removeWorkspace('ws-extra' + i)
      await sleep(100)
    })()`)
    win?.setSize(1400, 900)
    await sleep(400)
    const back = await measure()
    await drag(back.at, back.at.y + (first.block - back.block))
    const kept = await measure()
    trail.push(`back in a full window and dragged to ${kept.block}px`)
    if (kept.stored !== first.block || !(await heightOnDisk(first.block))) return finish(false, 'the-height-was-not-saved', kept)
    pointTo(away)
    await sleep(300)

    // --- clearing out the cold --------------------------------------------------------------
    // From the header, which is always in view: the divider's own button is at the bottom of a list
    // that scrolls.
    if (!(await js<boolean>(`!!document.querySelector('.heat-divider__review')`))) return finish(false, 'no-review-button-on-the-divider')
    if (!(await clickAt(wc, '.heat-hint'))) return finish(false, 'no-cold-hint')
    // Fetched on demand, and React holds a freshly suspended boundary back for a moment even when
    // the chunk is already there: waited for, not slept on.
    await js(`(async () => { ${helpers}; await until(() => document.querySelector('.heat-review'), 3000) })()`)
    const panel = (): Promise<{ names: string[]; checked: boolean[]; button: string; disabled: boolean } | null> => js(`(() => {
      const p = document.querySelector('.heat-review')
      if (!p) return null
      const b = p.querySelector('.btn--primary')
      return { names: [...p.querySelectorAll('.heat-review__name')].map(n => n.textContent),
        checked: [...p.querySelectorAll('input')].map(i => i.checked), button: b.textContent, disabled: b.disabled }
    })()`)
    const opened = await panel()
    trail.push(`the checklist: ${JSON.stringify(opened)}`)
    if (!opened) return finish(false, 'review-did-not-open')
    if (opened.names.join() !== 'stale' || opened.checked.join() !== 'true' || opened.button !== 'Remove 1 Workspace') {
      return finish(false, 'checklist-wrong', opened)
    }
    await clickAt(wc, '.heat-review__item input')
    await sleep(150)
    const unticked = await panel()
    if (unticked?.button !== 'Remove 0 Workspaces' || !unticked.disabled) return finish(false, 'unticking-did-not-take-it-out', unticked)
    await clickAt(wc, '.heat-review__item input')
    await sleep(150)
    await shoot('heat-review')
    await clickAt(wc, '.heat-review .btn--primary')
    const cleared = await js<{ ok: boolean; panel: boolean; divider: string; record: boolean; layout: string }>(`(async () => {
      ${helpers}
      const ok = !!(await until(() => !store.getState().workspaces.some(w => w.id === 'ws-stale'), 5000))
      await sleep(200)
      return { ok, panel: !!document.querySelector('.heat-review'), divider: divider(), record: !!activity('ws-stale'), layout: layout().join(' ') }
    })()`)
    trail.push(`after removing: ${cleared.layout}`)
    if (!cleared.ok) return finish(false, 'stale-not-removed', cleared)
    if (cleared.panel || cleared.divider || cleared.record) return finish(false, 'removal-left-something-behind', cleared)

    // --- what reached the disk ----------------------------------------------------------------
    let doc = readDoc()
    for (let i = 0; i < 30 && (doc.ui?.['ws-stale'] || !doc.ui?.['ws-chatty']?.activity?.outputAt); i++) {
      await sleep(100)
      doc = readDoc()
    }
    const hot = doc.ui?.['ws-hot']?.activity
    const before = doc.ui?.['ws-before']?.activity
    const garbled = doc.ui?.['ws-garbled']?.activity
    trail.push(`on disk: hot has ${hot?.days.length} days, before ${JSON.stringify(before)}, garbled ${JSON.stringify(garbled)}`)
    if (hot?.days.length !== 12) return finish(false, 'activity-not-persisted', hot)
    if (before?.since !== booted.today || before?.days.length !== 0) return finish(false, 'the-fresh-record-not-persisted', before)
    if (garbled?.since !== booted.today) return finish(false, 'the-garbled-record-persisted-as-it-was', garbled)
    if (!doc.ui?.['ws-chatty']?.activity?.outputAt) return finish(false, 'output-not-persisted')
    if (doc.ui?.['ws-stale'] || doc.workspaces?.some((w) => w.id === 'ws-stale')) return finish(false, 'removed-workspace-still-on-disk')
    trail.push('the removed workspace and its record are gone from disk')

    finish(true, 'heat')
  } catch (err) {
    console.error('[smoke:heat] threw:', err)
    finish(false, 'threw')
  }
}

/**
 * End-to-end check of terminals at work: an agent and a build running in a workspace nobody is
 * looking at, counted on its row with a light along it; both counted again as finished unseen once
 * they stop — the agent alive and silent, the build gone — and the count followed to the terminal,
 * which clears it; a tab's dot and a split pane's mark doing the same; and neither somebody typing
 * nor a quick command counted as work. Real programs under a real shell with job control, real
 * keystrokes, real clicks. And a `cd` typed into a pane kept on its leaf and saved, which is where
 * the pane starts again after a restart.
 *
 * `RIGEE_SHOT_DIR` leaves PNGs of the counts and of a finished split pane.
 */
async function runRunningSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const dir = app.getPath('userData')
  const trail: string[] = []
  const js = async <T>(code: string): Promise<T> => (await wc.executeJavaScript(code, true)) as T
  const finish = (ok: boolean, stage: string, extra?: unknown): void => {
    console.log('[smoke:running]', JSON.stringify({ ok, stage, trail, ...(extra === undefined ? {} : { extra }) }))
    app.exit(ok ? 0 : 1)
  }
  const shoot = async (name: string): Promise<void> => {
    const to = process.env.RIGEE_SHOT_DIR
    if (!to) return
    writeFileSync(join(to, `${name}.png`), (await wc.capturePage()).toPNG())
    trail.push(`photographed ${name}`)
  }
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const folders = Object.fromEntries(['busy', 'quiet'].map((name) => {
    const path = join(dir, 'running', name)
    mkdirSync(path, { recursive: true })
    return [name, path]
  }))
  const helpers = `
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const { store, getTerminal, paneKey, newTerminalTab } = window.__rigee
    const until = async (test, ms = 10000) => {
      for (let waited = 0; waited < ms; waited += 100) { const v = test(); if (v) return v; await sleep(100) }
      return null
    }
    const folders = ${JSON.stringify(folders)}
    const run = (workspaceId, paneId, script) =>
      window.rigee.writeTerminal(workspaceId, paneId, 'sh ' + ${JSON.stringify(dir)} + '/' + script + '\\r')
    const row = (label) => [...document.querySelectorAll('.workspace-list .row')].find(r => r.querySelector('.row__label')?.textContent === label)
    const badge = (label, kind) => row(label)?.querySelector('.job-badge--' + kind)
    const counts = (label) => ({ working: badge(label, 'working')?.textContent ?? null, finished: badge(label, 'finished')?.textContent ?? null,
      light: !!row(label)?.classList.contains('row--working') })
    const s = () => store.getState()`
  /** The middle of the first element matching `selector` that is on screen, as a pointer reaches it. */
  const centre = (selector: string, index = 0): Promise<{ x: number; y: number } | null> => js(`(() => {
    const el = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.offsetParent !== null)[${index}]
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
  })()`)
  const click = async (selector: string, index = 0): Promise<boolean> => {
    const at = await centre(selector, index)
    if (!at) return false
    wc.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button: 'left', clickCount: 1 })
    return true
  }

  try {
    // --- two terminals in a workspace, then away from it -----------------------------------------
    const opened = await js<{ ok: boolean; stage?: string; t1?: string; t2?: string; p1?: string; p2?: string }>(`(async () => {
      ${helpers}
      if (!(await until(() => s().ready, 15000))) return { ok: false, stage: 'never-ready' }
      const workspace = (id, name) => ({ id, name, createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: [{ path: folders[name], name, isGitRepo: false, repoRoot: null }] })
      s().setWorkspaces([...s().workspaces, workspace('ws-busy', 'busy'), workspace('ws-quiet', 'quiet')])
      s().setActiveWorkspace('ws-busy')
      const open = async () => {
        const tab = newTerminalTab()
        s().openTab('ws-busy', tab)
        return { tab, paneId: await until(() => getTerminal(paneKey(tab.id, tab.activeLeafId))?.paneId, 15000) }
      }
      const one = await open()
      const two = await open()
      if (!one.paneId || !two.paneId) return { ok: false, stage: 'terminals-never-started' }
      s().setActiveWorkspace('ws-quiet')
      await sleep(500)
      return { ok: true, t1: one.tab.id, t2: two.tab.id, p1: one.paneId, p2: two.paneId }
    })()`)
    if (!opened.ok) return finish(false, opened.stage ?? 'open')
    const { t1, t2, p1, p2 } = opened as Required<typeof opened>
    trail.push(`busy has ${p1} in ${t1} and ${p2} in ${t2}; quiet is on screen`)

    // --- at work, with nobody looking ------------------------------------------------------------
    const working = await js<{ ok: boolean; counts: unknown; programs?: unknown }>(`(async () => {
      ${helpers}
      run('ws-busy', ${JSON.stringify(p1)}, 'agent.sh')
      run('ws-busy', ${JSON.stringify(p2)}, 'build.sh')
      const ok = !!(await until(() => ${JSON.stringify(p1)} in s().workingPanes && ${JSON.stringify(p2)} in s().workingPanes, 9000))
      await sleep(300)
      return { ok, counts: counts('busy'), programs: s().workingPanes }
    })()`)
    trail.push(`at work: ${JSON.stringify(working.counts)}, running ${JSON.stringify(working.programs)}`)
    if (!working.ok) return finish(false, 'work-in-the-background-not-noticed', working)
    if (JSON.stringify(working.counts) !== JSON.stringify({ working: '2', finished: null, light: true })) {
      return finish(false, 'busy-row-does-not-say-two-at-work', working.counts)
    }
    // The light along the row is mid-run in the photograph, wherever its animation happens to be —
    // in a hidden window, at its first frame, which is off the row's left end.
    await js(`document.head.insertAdjacentHTML('beforeend', '<style id="smoke-still">.row--working::after { animation-delay: -0.9s !important; animation-play-state: paused !important }</style>')`)
    await shoot('running-working')
    await js(`document.getElementById('smoke-still')?.remove()`)

    // --- finished, unseen: the agent waiting, the build gone ------------------------------------
    const done = await js<{ ok: boolean; counts: unknown; unseen?: Record<string, string>; title?: string }>(`(async () => {
      ${helpers}
      const ok = !!(await until(() => ${JSON.stringify(p1)} in s().unseenPanes && ${JSON.stringify(p2)} in s().unseenPanes, 16000))
      await sleep(300)
      return { ok, counts: counts('busy'), unseen: s().unseenPanes, title: badge('busy', 'finished')?.title }
    })()`)
    trail.push(`finished: ${JSON.stringify(done.counts)}, "${done.title}"`)
    if (!done.ok) return finish(false, 'finishing-unseen-not-noticed', done)
    if (JSON.stringify(done.counts) !== JSON.stringify({ working: null, finished: '2', light: false })) {
      return finish(false, 'busy-row-does-not-say-two-finished', done.counts)
    }
    if (!done.unseen?.[p1] || !done.title?.includes(done.unseen[p1]!)) return finish(false, 'finished-count-does-not-name-the-program', done)
    await shoot('running-finished')

    // --- the count followed, then the tab with the dot ----------------------------------------
    if (!(await click('.job-badge--finished'))) return finish(false, 'no-finished-badge')
    const followed = await js<{ active: string; tab: string | null; unseen: string[]; counts: unknown; dots: string[] }>(`(async () => {
      ${helpers}
      await until(() => !(${JSON.stringify(p1)} in s().unseenPanes), 5000)
      await sleep(300)
      const r = s().rowsByWorkspace['ws-busy']
      const g = r.groups.find(x => x.id === r.activeGroupId)
      return { active: s().activeWorkspaceId, tab: g?.activeTabId ?? null, unseen: Object.keys(s().unseenPanes), counts: counts('busy'),
        dots: [...document.querySelectorAll('.tab')].filter(t => t.querySelector('.tab__finished')).map(t => t.querySelector('.tab__label').textContent) }
    })()`)
    trail.push(`the count went to ${followed.active}, tab ${followed.tab}; still unseen ${JSON.stringify(followed.unseen)}, a dot on ${followed.dots.length} tab(s)`)
    if (followed.active !== 'ws-busy' || followed.tab !== t1) return finish(false, 'the-count-did-not-go-to-the-terminal', followed)
    if (followed.unseen.join() !== p2) return finish(false, 'going-there-did-not-clear-it', followed)
    if (JSON.stringify(followed.counts) !== JSON.stringify({ working: null, finished: '1', light: false })) return finish(false, 'count-not-down-to-one', followed)
    if (followed.dots.length !== 1) return finish(false, 'no-dot-on-the-other-tab', followed)
    if (!(await click('.tab', 1))) return finish(false, 'no-second-tab')
    const cleared = await js<{ unseen: string[]; counts: unknown; dots: number }>(`(async () => {
      ${helpers}
      await until(() => !(${JSON.stringify(p2)} in s().unseenPanes), 5000)
      await sleep(200)
      return { unseen: Object.keys(s().unseenPanes), counts: counts('busy'), dots: document.querySelectorAll('.tab__finished').length }
    })()`)
    trail.push(`its tab opened: unseen ${JSON.stringify(cleared.unseen)}, ${cleared.dots} dot(s)`)
    if (cleared.unseen.length || cleared.dots || JSON.stringify(cleared.counts) !== JSON.stringify({ working: null, finished: null, light: false })) {
      return finish(false, 'opening-the-tab-did-not-clear-it', cleared)
    }

    // --- somebody typing is not work --------------------------------------------------------------
    for (let i = 0; i < 30; i++) {
      keystroke(wc, 'x', [], 'x')
      await sleep(100)
    }
    const typed = await js<{ working: boolean; unseen: boolean }>(`(async () => {
      ${helpers}
      await sleep(1500)
      return { working: ${JSON.stringify(p2)} in s().workingPanes, unseen: ${JSON.stringify(p2)} in s().unseenPanes }
    })()`)
    keystroke(wc, 'u', ['control'])
    trail.push(`three seconds of typing: working ${typed.working}`)
    if (typed.working || typed.unseen) return finish(false, 'typing-counted-as-work', typed)

    // --- a split pane, finished beside the one being typed in ------------------------------------
    const split = await js<{ ok: boolean; stage?: string; p3?: string }>(`(async () => {
      ${helpers}
      const tab = s().rowsByWorkspace['ws-busy'].groups.flatMap(g => g.tabs).find(t => t.id === ${JSON.stringify(t2)})
      const leaf = { kind: 'leaf', id: 'leaf-split', paneId: null }
      s().updateTab('ws-busy', tab.id, { root: { kind: 'split', id: 'split-1', direction: 'row', children: [tab.root, leaf], sizes: [0.5, 0.5] }, activeLeafId: leaf.id })
      const p3 = await until(() => getTerminal(paneKey(tab.id, leaf.id))?.paneId, 15000)
      return p3 ? { ok: true, p3 } : { ok: false, stage: 'split-never-started' }
    })()`)
    if (!split.ok) return finish(false, split.stage ?? 'split')
    const p3 = split.p3!
    if (!(await click('.term__pane', 0))) return finish(false, 'no-left-pane')
    await sleep(300)
    const marked = await js<{ ok: boolean; marked: string; counts: unknown; dots: number }>(`(async () => {
      ${helpers}
      run('ws-busy', ${JSON.stringify(p3)}, 'build.sh')
      const ok = !!(await until(() => ${JSON.stringify(p3)} in s().unseenPanes, 16000))
      await sleep(300)
      const panes = [...document.querySelectorAll('.term__pane')].filter(e => e.offsetParent !== null)
      return { ok, marked: panes.map(p => p.classList.contains('term__pane--finished')).join(),
        counts: counts('busy'), dots: document.querySelectorAll('.tab__finished').length }
    })()`)
    trail.push(`the split pane beside the keyboard finished: outlined ${marked.marked}, ${JSON.stringify(marked.counts)}`)
    if (!marked.ok) return finish(false, 'split-pane-finishing-not-noticed', marked)
    if (marked.marked !== 'false,true' || marked.dots !== 1) return finish(false, 'finished-split-pane-not-marked', marked)
    if (JSON.stringify(marked.counts) !== JSON.stringify({ working: null, finished: '1', light: false })) return finish(false, 'split-pane-not-counted', marked)
    await shoot('running-pane')
    if (!(await click('.term__pane', 1))) return finish(false, 'no-right-pane')
    const seen = await js<{ unseen: boolean; marked: boolean; counts: unknown }>(`(async () => {
      ${helpers}
      await until(() => !(${JSON.stringify(p3)} in s().unseenPanes), 5000)
      await sleep(200)
      return { unseen: ${JSON.stringify(p3)} in s().unseenPanes, marked: !!document.querySelector('.term__pane--finished'), counts: counts('busy') }
    })()`)
    trail.push(`clicked into it: unseen ${seen.unseen}, marked ${seen.marked}`)
    if (seen.unseen || seen.marked || JSON.stringify(seen.counts) !== JSON.stringify({ working: null, finished: null, light: false })) {
      return finish(false, 'clicking-the-pane-did-not-clear-it', seen)
    }

    // --- a quick command is not work ----------------------------------------------------------------
    const quick = await js<{ working: boolean; unseen: boolean }>(`(async () => {
      ${helpers}
      window.rigee.writeTerminal('ws-busy', ${JSON.stringify(p2)}, 'echo hello\\r')
      let working = false
      for (let i = 0; i < 30; i++) { working ||= ${JSON.stringify(p2)} in s().workingPanes; await sleep(100) }
      return { working, unseen: ${JSON.stringify(p2)} in s().unseenPanes }
    })()`)
    trail.push(`echo hello: working ${quick.working}, finished ${quick.unseen}`)
    if (quick.working || quick.unseen) return finish(false, 'a-quick-command-counted-as-work', quick)

    // --- a terminal closed while at work takes its count with it -----------------------------------
    const closed = await js<{ ok: boolean; counts: unknown; working: boolean; unseen: boolean }>(`(async () => {
      ${helpers}
      window.rigee.writeTerminal('ws-busy', ${JSON.stringify(p1)}, '\\r')
      await sleep(300)
      run('ws-busy', ${JSON.stringify(p1)}, 'agent.sh')
      if (!(await until(() => ${JSON.stringify(p1)} in s().workingPanes, 9000))) return { ok: false }
      s().closeTab('ws-busy', ${JSON.stringify(t1)})
      const gone = !!(await until(() => !(${JSON.stringify(p1)} in s().workingPanes), 5000))
      await sleep(200)
      return { ok: gone, counts: counts('busy'), working: ${JSON.stringify(p1)} in s().workingPanes, unseen: ${JSON.stringify(p1)} in s().unseenPanes }
    })()`)
    trail.push(`closed while at work: ${JSON.stringify(closed.counts)}`)
    if (!closed.ok || closed.unseen) return finish(false, 'a-closed-terminal-left-its-count-behind', closed)
    if (JSON.stringify(closed.counts) !== JSON.stringify({ working: null, finished: null, light: false })) return finish(false, 'counts-left-after-closing', closed)

    // --- a pane keeps where its shell went -----------------------------------------------------------
    const movedTo = realpathSync(folders.quiet!)
    const moved = await js<{ ok: boolean; leafId?: string; cwd?: string | null }>(`(async () => {
      ${helpers}
      const leafOf = () => {
        const tab = s().rowsByWorkspace['ws-busy'].groups.flatMap(g => g.tabs).find(t => t.id === ${JSON.stringify(t2)})
        const find = (n) => n.kind === 'leaf' ? (n.paneId === ${JSON.stringify(p2)} ? n : null) : n.children.map(find).find(Boolean) ?? null
        return tab ? find(tab.root) : null
      }
      const leaf = leafOf()
      if (!leaf) return { ok: false, cwd: null }
      // Through xterm, the road a keystroke takes, which is where Enter is noticed.
      getTerminal(paneKey(${JSON.stringify(t2)}, leaf.id)).term.input('cd "' + folders.quiet + '"\\r', true)
      const kept = await until(() => leafOf()?.cwd === ${JSON.stringify(movedTo)}, 5000)
      return { ok: !!kept, leafId: leaf.id, cwd: leafOf()?.cwd ?? null }
    })()`)
    trail.push(`cd into quiet: the pane's leaf says ${moved.cwd}`)
    if (!moved.ok) return finish(false, 'cd-not-kept-on-the-leaf', moved.cwd)
    type Node = { id?: string; cwd?: string; children?: Node[] }
    const leafOnDisk = (): string | undefined => {
      try {
        const doc = JSON.parse(readFileSync(join(dir, 'workspaces.json'), 'utf8')) as {
          ui?: Record<string, { groups?: Array<{ tabs?: Array<{ id?: string; root?: Node }> }> }>
        }
        const find = (n: Node | undefined): Node | undefined =>
          !n ? undefined : n.id === moved.leafId ? n : n.children?.map(find).find(Boolean)
        return find(doc.ui?.['ws-busy']?.groups?.flatMap((g) => g.tabs ?? []).find((t) => t.id === t2)?.root)?.cwd
      } catch {
        return undefined
      }
    }
    let onDisk = leafOnDisk()
    for (let i = 0; i < 30 && onDisk !== movedTo; i++) {
      await sleep(100)
      onDisk = leafOnDisk()
    }
    trail.push(`and on disk, ${onDisk}`)
    if (onDisk !== movedTo) return finish(false, 'cd-not-saved', onDisk)

    finish(true, 'running')
  } catch (err) {
    console.error('[smoke:running] threw:', err)
    finish(false, 'threw')
  }
}

/**
 * The languages, end to end, on a system whose first language is Simplified Chinese — the script
 * says so through `RIGEE_SMOKE_LANGUAGES` — and with nothing chosen in Settings:
 *
 *   1. It comes up in Chinese, with no English on its first frame: the side bar and Scratch's name,
 *      the tab strip and a terminal's tab, the activity bar and a plugin's own panel, the document's
 *      `lang`, and in main the menu bar. The text editor loads Monaco with Monaco's Chinese, and the
 *      keyboard shortcuts are listed by Chinese names, under Chinese headings.
 *   2. English, chosen on the General page through the dialog itself — its menu, its Save — puts
 *      all of that into English at once, with no reload: the terminal that was open is the same
 *      xterm on the same pty, and main has redrawn the menu bar. The choice is what reached disk.
 *   3. The system's language, chosen the same way, brings Chinese back, and the disk forgets the
 *      choice.
 *
 * `RIGEE_SHOT_DIR` leaves PNGs of the window and of both pages of the Settings dialog, in Chinese.
 */
async function runL10nSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const dir = app.getPath('userData')
  const trail: string[] = []
  const js = async <T>(code: string): Promise<T> => (await wc.executeJavaScript(code, true)) as T
  const finish = (ok: boolean, stage: string, extra?: unknown): void => {
    console.log('[smoke:l10n]', JSON.stringify({ ok, stage, trail, ...(extra === undefined ? {} : { extra }) }))
    app.exit(ok ? 0 : 1)
  }
  const shoot = async (name: string): Promise<void> => {
    const to = process.env.RIGEE_SHOT_DIR
    if (!to) return
    writeFileSync(join(to, `${name}.png`), (await wc.capturePage()).toPNG())
    trail.push(`photographed ${name}`)
  }
  /** The menu bar's titles, and the Edit menu's first few items: what main says. */
  const menuBar = (): { top: string[]; edit: string[] } => {
    const items = Menu.getApplicationMenu()?.items ?? []
    const edit = items.find((i) => i.role?.toLowerCase() === 'editmenu')
    return {
      top: items.filter((i) => i.role?.toLowerCase() !== 'appmenu').map((i) => i.label),
      edit: edit?.submenu?.items.slice(0, 2).map((i) => i.label) ?? []
    }
  }
  const project = join(dir, 'l10n', 'demo')
  mkdirSync(project, { recursive: true })
  writeFileSync(join(project, 'hello.ts'), "export const greeting = '你好'\n")
  const helpers = `
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const { store, getTerminal, paneKey } = window.__rigee
    const s = () => store.getState()
    const until = async (test, ms = 10000) => {
      for (let waited = 0; waited < ms; waited += 100) { const v = test(); if (v) return v; await sleep(100) }
      return null
    }
    const text = (selector) => document.querySelector(selector)?.textContent ?? null
    /** What a reader sees of the window, in the places this mode reads it. */
    const seen = () => ({
      lang: document.documentElement.lang,
      header: text('.workspace-list .section-header__title'),
      scratch: [...document.querySelectorAll('.workspace-list .row__label')].map(e => e.textContent)[0] ?? null,
      tab: [...document.querySelectorAll('.tab__label')].map(e => e.textContent).find(l => l !== 'hello.ts') ?? null,
      newTerminal: document.querySelector('.tabstrip__actions .icon-button')?.title ?? null,
      rail: [...document.querySelectorAll('.activitybar__item')].map(e => e.getAttribute('aria-label')),
      panel: [...document.querySelectorAll('.pane .section-header__title')].map(e => e.textContent)[1] ?? null
    })
    /** The language menu on the General page, set as a person would set it, and Saved. */
    const choose = async (value) => {
      s().setSettingsOpen(true)
      const select = await until(() => document.querySelector('.modal--settings .settings__select'), 10000)
      if (!select) return { ok: false, stage: 'no-language-menu' }
      const options = [...select.options].map(o => o.textContent)
      const before = select.value
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, value)
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await sleep(50)
      const title = text('.modal--settings .modal__title')
      ;[...document.querySelectorAll('.modal--settings .modal__actions .btn--primary')].pop()?.click()
      const closed = await until(() => !document.querySelector('.modal--settings'), 5000)
      return { ok: !!closed, stage: closed ? '' : 'settings-did-not-close', options, before, title }
    }`

  try {
    // --- 1. Chinese from the first frame ----------------------------------------------------------
    const boot = await js<{ ok: boolean; stage?: string; seen?: Record<string, unknown>; key?: string }>(`(async () => {
      ${helpers}
      if (!(await until(() => s().ready, 15000))) return { ok: false, stage: 'never-ready' }
      // Scratch opens a terminal on arrival; its pty is the one that must outlive the switches below.
      const tab = await until(() => s().rowsByWorkspace['__scratch__']?.groups[0]?.tabs.find(t => t.kind === 'terminal'), 10000)
      if (!tab) return { ok: false, stage: 'no-terminal-in-scratch' }
      const key = paneKey(tab.id, tab.activeLeafId)
      if (!(await until(() => getTerminal(key)?.paneId, 15000))) return { ok: false, stage: 'terminal-never-started' }
      window.__l10nTerm = getTerminal(key).term
      window.__l10nPane = getTerminal(key).paneId
      await until(() => seen().panel, 10000)
      return { ok: true, seen: seen(), key }
    })()`)
    if (!boot.ok) return finish(false, boot.stage ?? 'boot', boot)
    trail.push(`booted: ${JSON.stringify(boot.seen)}`)
    const chinese = {
      lang: 'zh-CN', header: '工作区', scratch: '草稿区', tab: '终端', newTerminal: '新建终端',
      rail: ['资源管理器', '搜索', '插件'], panel: '资源管理器'
    }
    if (JSON.stringify(boot.seen) !== JSON.stringify(chinese)) return finish(false, 'not-chinese-at-boot', { want: chinese, got: boot.seen })
    const zhMenu = menuBar()
    trail.push(`menu bar: ${JSON.stringify(zhMenu)}`)
    if (!zhMenu.top.includes('编辑') || !zhMenu.top.includes('窗口') || zhMenu.edit.join() !== '撤销,重做') {
      return finish(false, 'menu-bar-not-chinese', zhMenu)
    }

    // A file in the text editor: Monaco is loaded for the first time now, and with its Chinese.
    const editor = await js<{ ok: boolean; stage?: string; nls?: string }>(`(async () => {
      ${helpers}
      s().setWorkspaces([...s().workspaces, { id: 'ws-demo', name: 'demo', createdAt: Date.now(), lastOpenedAt: Date.now(),
        folders: [{ path: ${JSON.stringify(project)}, name: 'demo', isGitRepo: false, repoRoot: null }] }])
      s().setActiveWorkspace('ws-demo')
      s().openTab('ws-demo', { id: 'l10n-hello', kind: 'editor', title: 'hello.ts', pinned: false,
        filePath: ${JSON.stringify(join(project, 'hello.ts'))}, repoId: null, readOnly: false, viewType: 'text-editor.monaco' })
      if (!(await until(() => document.querySelector('.monaco-editor .view-lines'), 20000))) return { ok: false, stage: 'editor-never-drew' }
      await sleep(800)
      return { ok: true, nls: globalThis._VSCODE_NLS_LANGUAGE }
    })()`)
    trail.push(`Monaco's language: ${editor.nls}`)
    if (!editor.ok) return finish(false, editor.stage ?? 'editor', editor)
    if (editor.nls !== 'zh-cn') return finish(false, 'monaco-not-loaded-in-chinese', editor)
    await shoot('l10n-window')

    // The keyboard shortcuts: the actions' names and their groups are the keymap's, said in Chinese.
    const shortcuts = await js<{ ok: boolean; stage?: string; groups?: string[]; labels?: string[] }>(`(async () => {
      ${helpers}
      s().setSettingsOpen(true)
      const tab = await until(() => [...document.querySelectorAll('.settings__tab')].find(b => b.textContent === '键盘快捷方式'), 10000)
      if (!tab) return { ok: false, stage: 'no-shortcuts-tab' }
      tab.click()
      if (!(await until(() => document.querySelector('.shortcuts__row'), 5000))) return { ok: false, stage: 'no-shortcuts-table' }
      await sleep(200)
      const groups = [...document.querySelectorAll('.shortcuts__scroll > div > .shortcuts__group')].map(e => e.textContent)
      const labels = [...document.querySelectorAll('.shortcuts__label')].map(e => e.firstChild?.textContent ?? '')
      return { ok: true, groups, labels }
    })()`)
    if (!shortcuts.ok) return finish(false, shortcuts.stage ?? 'shortcuts', shortcuts)
    trail.push(`shortcuts grouped ${JSON.stringify(shortcuts.groups)}`)
    if (shortcuts.groups?.[0] !== '剪贴板' || !shortcuts.labels?.includes('新建终端标签页') || !shortcuts.labels?.includes('向右拆分')) {
      return finish(false, 'shortcuts-not-in-chinese', shortcuts)
    }
    await shoot('l10n-shortcuts')
    // Back to the General page for what follows, which the dialog remembers, and closed.
    await js(`(async () => {
      ${helpers}
      ;[...document.querySelectorAll('.settings__tab')].find(b => b.textContent === '常规')?.click()
      await sleep(100)
      s().setSettingsOpen(false)
      await until(() => !document.querySelector('.modal--settings'), 5000)
    })()`)

    // --- 2. English, from the General page ------------------------------------------------------
    const toEnglish = await js<{ ok: boolean; stage?: string; options?: string[]; before?: string; title?: string }>(`(async () => {
      ${helpers}
      s().setSettingsOpen(true)
      await until(() => document.querySelector('.modal--settings .settings__select'), 10000)
      await sleep(300)
      return { ok: true }
    })()`)
    if (!toEnglish.ok) return finish(false, 'no-settings')
    await shoot('l10n-settings')
    const chose = await js<{ ok: boolean; stage: string; options?: string[]; before?: string; title?: string }>(`(async () => {
      ${helpers}
      return await choose('en')
    })()`)
    trail.push(`the dialog said ${JSON.stringify(chose.title)}, offered ${JSON.stringify(chose.options)}, was at ${JSON.stringify(chose.before)}`)
    if (!chose.ok) return finish(false, chose.stage, chose)
    if (chose.title !== '设置' || JSON.stringify(chose.options) !== JSON.stringify(['跟随系统（简体中文）', 'English', '简体中文']) || chose.before !== '') {
      return finish(false, 'language-menu-not-as-expected', chose)
    }
    const english = await js<{ ok: boolean; seen: Record<string, unknown>; sameTerminal: boolean; samePane: boolean }>(`(async () => {
      ${helpers}
      s().setActiveWorkspace('__scratch__')
      const ok = !!(await until(() => document.documentElement.lang === 'en' && seen().tab === 'terminal', 5000))
      await sleep(300)
      const key = ${JSON.stringify(boot.key)}
      return { ok, seen: seen(), sameTerminal: getTerminal(key)?.term === window.__l10nTerm, samePane: getTerminal(key)?.paneId === window.__l10nPane }
    })()`)
    trail.push(`after choosing English: ${JSON.stringify(english.seen)}, same terminal ${english.sameTerminal}, same pty ${english.samePane}`)
    const englishWant = {
      lang: 'en', header: 'Workspaces', scratch: 'Scratch', tab: 'terminal', newTerminal: 'New terminal',
      rail: ['Explorer', 'Search', 'Plugins'], panel: 'Explorer'
    }
    if (!english.ok || JSON.stringify(english.seen) !== JSON.stringify(englishWant)) {
      return finish(false, 'not-english-after-choosing-it', { want: englishWant, got: english.seen })
    }
    if (!english.sameTerminal || !english.samePane) return finish(false, 'the-terminal-did-not-survive-the-switch', english)
    const enMenu = menuBar()
    trail.push(`menu bar: ${JSON.stringify(enMenu)}`)
    if (!enMenu.top.includes('Edit') || !enMenu.top.includes('Window') || enMenu.edit.join() !== 'Undo,Redo') {
      return finish(false, 'menu-bar-not-redrawn-in-english', enMenu)
    }
    const stored = (): unknown =>
      (JSON.parse(readFileSync(join(dir, 'workspaces.json'), 'utf8')) as { settings?: { language?: unknown } }).settings?.language
    if (stored() !== 'en') return finish(false, 'english-not-on-disk', { stored: stored() })

    // --- 3. The system's language again -----------------------------------------------------------
    const back = await js<{ ok: boolean; stage: string; seen?: Record<string, unknown>; options?: string[] }>(`(async () => {
      ${helpers}
      const chose = await choose('')
      if (!chose.ok) return chose
      const ok = !!(await until(() => document.documentElement.lang === 'zh-CN' && seen().scratch === '草稿区', 5000))
      return { ok, stage: ok ? '' : 'not-chinese-again', seen: seen(), options: chose.options }
    })()`)
    trail.push(`after choosing the system's: ${JSON.stringify(back.seen)}, the menu offering ${JSON.stringify(back.options)}`)
    if (!back.ok) return finish(false, back.stage, back)
    // Offered in English — the dialog opened in it — with each language named in its own words.
    if (JSON.stringify(back.options) !== JSON.stringify(['System (简体中文)', 'English', '简体中文'])) {
      return finish(false, 'the-system-option-does-not-name-the-system-language', back)
    }
    if (stored() !== undefined) return finish(false, 'the-system-choice-left-a-language-on-disk', { stored: stored() })
    if (menuBar().edit.join() !== '撤销,重做') return finish(false, 'menu-bar-not-chinese-again', menuBar())
    finish(true, 'done')
  } catch (err) {
    console.error('[smoke:l10n] threw:', err)
    app.exit(1)
  }
}

/**
 * End-to-end check that what is on screen survives a restart: build a terminal with splits, a
 * browser tab, a SECOND editor group and a third under it, let the debounce fire, then read the
 * document main actually wrote to disk.
 *
 * The row is asserted as a whole rather than tab by tab. `groups`, `groupSizes` and `groupLayout`
 * describe the same groups three ways on disk, and a document whose sizes are the wrong length or
 * whose `activeGroupId` names a group that is not there loads without complaint and then renders a
 * centre pane that does not fill the window, or one with no focused group at all — while one whose
 * layout names other groups than `groups` does quietly comes back as a plain row.
 */
async function runPersistSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  try {
    const built = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, newTerminalTab } = window.__rigee

        let scratch = null
        for (let i = 0; i < 60; i++) {
          scratch = store.getState().workspaces.find(w => w.id === '__scratch__')
          if (scratch && store.getState().ready) break
          await sleep(250)
        }
        if (!scratch) return JSON.stringify({ ok: false, stage: 'no-scratch' })
        store.getState().setActiveWorkspace(scratch.id)

        const tab = newTerminalTab()
        store.getState().openTab(scratch.id, tab)
        await sleep(1200)

        const press = (init) => {
          const target = document.activeElement ?? window
          target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }))
        }
        press({ key: 'd', metaKey: true })
        await sleep(1500)
        press({ key: 'd', metaKey: true, shiftKey: true })
        await sleep(1500)

        store.getState().openTab(scratch.id, {
          id: 'persist-browser-tab', kind: 'custom', viewType: 'browser.page',
          title: 'probe', pinned: false, state: { url: 'https://example.com/persisted' }
        })

        // A second group, so the document written below has a real row in it rather than the one
        // full-width group every migrated document already has.
        const row = () => store.getState().rowsByWorkspace[scratch.id]
        store.getState().splitGroup(scratch.id, row().activeGroupId, {
          id: 'persist-second-group-tab', kind: 'editor', title: 'beside.ts', pinned: false,
          filePath: '/persist-beside.ts', repoId: null, readOnly: true
        })
        // And a third under the second, so the layout written has a column in it as well.
        store.getState().splitGroup(scratch.id, row().activeGroupId, {
          id: 'persist-stacked-group-tab', kind: 'editor', title: 'below.ts', pinned: false,
          filePath: '/persist-below.ts', repoId: null, readOnly: true
        }, 'down')

        // Longer than the save debounce.
        await sleep(1500)
        const t = row().groups.flatMap(g => g.tabs).find(x => x.id === tab.id)
        const count = (n) => n.kind === 'leaf' ? 1 : n.children.reduce((a, c) => a + count(c), 0)
        const shape = (n) => n.kind === 'group' ? 'g' : (n.direction === 'row' ? 'R' : 'C') + '(' + n.children.map(shape).join(' ') + ')'
        return JSON.stringify({
          ok: true,
          terminalTabId: tab.id,
          leaves: t ? count(t.root) : 0,
          groupsInMemory: row().groups.length,
          layoutInMemory: shape(row().layout),
          activeGroupId: row().activeGroupId
        })
      })()`,
      true
    )) as string
    const info = JSON.parse(built) as {
      ok: boolean
      terminalTabId?: string
      leaves?: number
      groupsInMemory?: number
      layoutInMemory?: string
      activeGroupId?: string
    }
    if (!info.ok) { console.log('[smoke:persist]', built); app.exit(1); return }

    const file = join(app.getPath('userData'), 'workspaces.json')
    const doc = JSON.parse(readFileSync(file, 'utf8')) as {
      version: number
      keybindings?: { prefix?: string }
      ui?: Record<
        string,
        {
          groups?: Array<{ id?: string; tabs?: Array<Record<string, unknown>>; activeTabId?: string | null }>
          groupSizes?: number[]
          groupLayout?: GroupLayout
          activeGroupId?: string
        }
      >
    }
    const row = doc.ui?.['__scratch__']
    const groups = row?.groups ?? []
    const tabs = groups.flatMap((g) => g.tabs ?? [])
    const sizes = row?.groupSizes ?? []
    const shapeOf = (n: GroupLayout): string =>
      n.kind === 'group' ? 'g' : `${n.direction === 'row' ? 'R' : 'C'}(${n.children.map(shapeOf).join(' ')})`
    const idsOf = (n: GroupLayout): string[] => (n.kind === 'group' ? [n.id] : n.children.flatMap(idsOf))
    const term = tabs.find((t) => t.id === info.terminalTabId)
    // A plugin tab on disk: the shell persisted the envelope, the plugin's own state rode along
    // inside it. Reading the url back out of `state` is the check that both halves survived.
    const browser = tabs.find((t) => t.kind === 'custom' && t.viewType === 'browser.page')

    const countLeaves = (n: unknown): number => {
      const node = n as { kind?: string; children?: unknown[] }
      if (!node || node.kind === 'leaf') return 1
      return (node.children ?? []).reduce((a: number, c) => a + countLeaves(c), 0)
    }

    const report = {
      version: doc.version,
      keybindingsSaved: doc.keybindings?.prefix ?? null,
      tabsOnDisk: tabs.length,
      terminalRestored: !!term,
      leavesInMemory: info.leaves,
      leavesOnDisk: term ? countLeaves((term as { root?: unknown }).root) : 0,
      browserUrlOnDisk:
        (browser as { state?: { url?: string } } | undefined)?.state?.url ?? null,
      groupsOnDisk: groups.length,
      groupsInMemory: info.groupsInMemory,
      sizesOnDisk: sizes,
      layoutOnDisk: row?.groupLayout ? shapeOf(row.groupLayout) : null,
      layoutInMemory: info.layoutInMemory,
      activeGroupOnDisk: row?.activeGroupId ?? null
    }
    const ok =
      report.terminalRestored &&
      report.leavesOnDisk === info.leaves &&
      report.leavesOnDisk === 3 &&
      report.browserUrlOnDisk === 'https://example.com/persisted' &&
      report.keybindingsSaved === 'ctrl+a' &&
      // A version that is merely reported is a version nobody notices going backwards: the
      // migration in main only runs for documents whose number says they need it.
      doc.version === PERSISTED_STATE_VERSION &&
      report.groupsOnDisk === 3 &&
      report.groupsOnDisk === info.groupsInMemory &&
      // The third group sits under the second, and the document says so, naming every group in
      // the order `groups` lists them — the two are written separately and read back as one.
      report.layoutOnDisk === 'R(g C(g g))' &&
      report.layoutOnDisk === info.layoutInMemory &&
      idsOf(row!.groupLayout!).join(',') === groups.map((g) => g.id).join(',') &&
      // Still a row's worth of sizes beside it, for a build that cannot read the layout.
      sizes.length === groups.length &&
      Math.abs(sizes.reduce((a, b) => a + b, 0) - 1) < 0.001 &&
      groups.every((g) => (g.tabs ?? []).length > 0) &&
      groups.some((g) => g.id === row?.activeGroupId) &&
      row?.activeGroupId === info.activeGroupId
    console.log('[smoke:persist]', JSON.stringify({ ok, ...report }))
    app.exit(ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:persist] threw:', err)
    app.exit(1)
  }
}

/** One workspace's UI as v2 wrote it: a single tab list, a single active tab. */
type V2UiRecord = {
  tabs: Array<Record<string, unknown> & { id: string }>
  activeTabId: string
  layout: Record<string, unknown>
  /** Deliberately optional — the workspace that leaves it out is the point of the fixture. */
  expandedDirs?: string[]
}

/**
 * A hand-built v2 document, as a user upgrading would have on disk.
 *
 * Neither workspace has folders, which is not laziness: the explorer seeds `expandedDirs` on first
 * sight of a workspace that HAS roots, and that would overwrite the very absence this fixture
 * exists to watch. Both are still real persisted workspaces, unlike Scratch, so both are restored
 * and both are written back.
 */
function v2Document(dir: string): {
  version: number
  activeWorkspaceId: string
  workspaces: Array<Record<string, unknown>>
  ui: Record<string, V2UiRecord>
  keybindings: Record<string, string>
} {
  const layout = { leftView: null, leftWidth: 260, rightWidth: 320, leftCollapsed: false, rightCollapsed: false }
  const workspace = (id: string, name: string): Record<string, unknown> => ({
    id, name, folders: [], createdAt: 1, lastOpenedAt: 2
  })
  const editor = (id: string, filePath: string): Record<string, unknown> & { id: string } => ({
    id, kind: 'editor', title: id, pinned: false, filePath, repoId: null, readOnly: false
  })

  return {
    version: 2,
    activeWorkspaceId: 'ws-migrate-a',
    workspaces: [workspace('ws-migrate-a', 'alpha'), workspace('ws-migrate-b', 'beta')],
    ui: {
      'ws-migrate-a': {
        // The MIDDLE tab is the active one, so "the active tab survived" cannot pass by accident
        // on a migration that simply keeps the first or the last.
        tabs: v2Files().slice(0, 3).map((name, i) => editor('mig-a' + (i + 1), join(dir, name))),
        activeTabId: 'mig-a2',
        layout,
        expandedDirs: ['/private/tmp']
      },
      'ws-migrate-b': {
        // A terminal, because its pane tree is the most structured thing a tab carries and so the
        // most likely to be flattened by a migration that rebuilds tabs instead of moving them.
        tabs: [
          {
            id: 'mig-b1',
            kind: 'terminal',
            title: 'terminal',
            pinned: false,
            root: { kind: 'leaf', id: 'leaf-mig-b1', paneId: 'pty-that-died-with-the-old-process' },
            activeLeafId: 'leaf-mig-b1'
          },
          editor('mig-b2', join(dir, v2Files()[3]!))
        ],
        activeTabId: 'mig-b2',
        layout
      }
    },
    keybindings: { prefix: 'ctrl+a', splitRight: '|', splitDown: '-', closePane: 'x' }
  }
}

/**
 * The files the fixture's editor tabs point at, real ones so the active tab opens rather than
 * showing the "cannot read this" notice and making the report harder to read.
 *
 * A function and not a `const`, because `plantV2Document` runs during module evaluation — before a
 * module-level binding declared this far down the file has been initialised, which is a
 * ReferenceError and not the graceful kind.
 */
function v2Files(): string[] {
  return ['one.ts', 'two.ts', 'three.ts', 'beta.ts']
}

function plantV2Document(dir: string): void {
  for (const name of v2Files()) {
    writeFileSync(join(dir, name), `export const openedBeforeTheUpgrade = '${name}'\n`, 'utf8')
  }
  writeFileSync(join(dir, 'workspaces.json'), JSON.stringify(v2Document(dir), null, 2), 'utf8')
  console.log('[smoke:migrate] planted a v2 document in the throwaway userData directory')
}

/**
 * Copy `examples/hello-plugin` into the throwaway userData directory, as an install would.
 *
 * The example is a plugin with no build step — hand-written ESM leaving react, react/jsx-runtime
 * and @rigee/plugin-api external — so what this copies is exactly what somebody would unpack from
 * a tarball. Planted during module evaluation because the plugin directory is scanned once, at app
 * ready; copied after that, it would not be in the snapshot and the mode would prove nothing.
 */
function plantExamplePlugin(dir: string): void {
  const from = join(__dirnameESM, '../../examples/hello-plugin')
  const to = join(dir, 'plugins', 'hello')
  // Absent when this runs from the PACKAGED app: electron-builder packs `out/**` and nothing else,
  // so examples/ is not there. That is the interesting case to be able to test — file:// origin,
  // real CSP, code inside an asar — so the plugin may be planted by hand instead, and this skips
  // rather than throwing at module scope and taking the whole launch with it.
  if (!existsSync(from)) {
    console.log(`[smoke:diskplugin] no ${from}; using whatever is already in ${to}`)
    return
  }
  mkdirSync(join(to, '..'), { recursive: true })
  cpSync(from, to, { recursive: true })
  console.log(`[smoke:diskplugin] installed ${from} -> ${to}`)
}

/**
 * The plugins each smoke mode needs that no longer ship with the app.
 *
 * The PDF viewer, the image viewer, the video player and the Markdown preview live in repositories
 * of their own now and reach users from GitHub, but the smoke modes that drive them stay here,
 * because what they test is as much the shell as the plugin: that a worker starts, that a file
 * streams, that a tab survives a split. So such a mode installs the plugin first, from the tarball
 * its release would carry, unpacked by the same reader an install uses.
 *
 * The tarball is `RIGEE_SMOKE_PLUGIN_<ID>` when that is set, and otherwise the newest
 * `rigee-plugin-<id>-*.tgz` in a checkout of the plugin's repository beside this one — what
 * `pnpm release:pack` leaves there. A mode without its plugin fails, saying how to get it, rather
 * than testing nothing.
 */
function plantSmokePlugins(dir: string, mode: string | undefined): void {
  // In here rather than beside it: this runs during module evaluation, before a `const` declared
  // at the top level of this part of the file has been initialised.
  const needs: Record<string, readonly string[]> = {
    pdf: ['pdf'],
    video: ['video'],
    markdown: ['markdown'],
    plugins: ['pdf', 'image']
  }
  for (const id of (mode && needs[mode]) || []) {
    const tarball = smokePluginTarball(id)
    if (!tarball) {
      smokePlugins.problem =
        `this mode needs the ${id} plugin: run \`pnpm release:pack\` in a checkout of ` +
        `Qyuan-Tech/rigee-plugin-${id} beside this repository, or set RIGEE_SMOKE_PLUGIN_${id.toUpperCase()} ` +
        'to its tarball'
      return
    }
    const to = join(dir, 'plugins', id)
    rmSync(to, { recursive: true, force: true })
    mkdirSync(to, { recursive: true })
    unpackTarballSync(readFileSync(tarball), to, { maxFiles: MAX_PLUGIN_FILES, maxBytes: MAX_PLUGIN_BYTES })
    smokePlugins.planted.push(id)
    console.log(`[smoke] planted ${tarball} -> ${to}`)
  }
}

function smokePluginTarball(id: string): string | null {
  const named = process.env[`RIGEE_SMOKE_PLUGIN_${id.toUpperCase()}`]
  if (named) return existsSync(named) ? named : null
  const checkout = join(__dirnameESM, '../../..', `rigee-plugin-${id}`)
  if (!existsSync(checkout)) return null
  const packed = readdirSync(checkout)
    .filter((f) => f.startsWith(`rigee-plugin-${id}-`) && f.endsWith('.tgz'))
    .map((f) => join(checkout, f))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return packed[0] ?? null
}

/**
 * The whole third-party path, end to end: discovered, refused, approved, loaded, tampered with.
 *
 * This is the only test that runs code the app did not ship. Every part of the mechanism it
 * touches fails silently if it is wrong — an untrusted plugin whose contributions still resolve
 * looks exactly like a working one until you notice the shell tried to load code nobody approved;
 * an import map that misses means the plugin gets its own React and hooks throw somewhere deep in
 * a render; a hash that is not really checked means an update installs itself.
 *
 * Six steps, in order, each of which has to fail if the one before it did not really happen:
 *
 *   1. discovered, and NOT trusted. Its view must not resolve and its panel must not exist.
 *   2. approving it makes the view resolve.
 *   3. the panel renders — which is the import map working, because the panel is a React
 *      component written against the shell's react and drawn with the shell's icon set.
 *   4. its main half answers a command, over the same single plugin channel everything else uses.
 *   5. changing one byte on disk revokes trust by hash.
 *   6. after revoking, the renderer half is gone again.
 */
async function runDiskPluginSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const entry = join(app.getPath('userData'), 'plugins', 'hello', 'dist', 'renderer.js')

  try {
    const before = installedPlugins().find((p) => p.manifest.id === 'hello')
    const discovered = before?.trust.status === 'untrusted'

    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, plugins } = window.__rigee
        const trail = []
        const fail = (stage, extra) =>
          JSON.stringify(Object.assign({ ok: false, stage, trail }, extra || {}))
        const rails = () => [...document.querySelectorAll('.activitybar button')].map(b => b.title)

        for (let i = 0; i < 80; i++) { if (store.getState().ready) break; await sleep(250) }
        if (!store.getState().ready) return fail('never-ready')

        // 1. Present in the list, absent from everything that would run it.
        trail.push('activity bar before approval: ' + rails().join(','))
        if (rails().some(t => t.includes('Hello'))) return fail('untrusted-plugin-reached-the-rail')
        if ((await plugins.activated()).includes('hello')) return fail('untrusted-plugin-activated')

        // 2. Approve, through the same call the plugins view makes.
        const granted = await window.rigee.invoke('plugins:setTrust', { id: 'hello', trusted: true })
        if (!granted.ok) return fail('approval-refused', granted)
        // The plugins view is what re-reads the list into the registry; open it the way a user
        // would rather than reaching past the UI.
        const pluginsButton = [...document.querySelectorAll('.activitybar button')]
          .find(b => b.title === 'Plugins')
        if (!pluginsButton) return fail('no-plugins-button')
        pluginsButton.click()
        await sleep(600)
        trail.push('activity bar after approval: ' + rails().join(','))
        if (!rails().some(t => t.includes('Hello'))) return fail('approved-plugin-not-in-the-rail')

        // 3. Open it. Rendering at all is the import map working: the panel is React, built
        //    elsewhere, against specifiers only the import map can resolve.
        const helloButton = [...document.querySelectorAll('.activitybar button')]
          .find(b => b.title.includes('Hello'))
        helloButton.click()
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('#hello-ping')) break
          await sleep(100)
        }
        if (!document.querySelector('#hello-ping')) return fail('panel-never-rendered')
        const ws = document.querySelector('#hello-workspace')?.textContent ?? ''
        trail.push('panel rendered, ' + ws)
        // useActiveWorkspace is a HOOK from the shell's React. If the plugin had got its own copy
        // this is where it would have thrown instead of rendering.
        if (!ws.startsWith('workspace:')) return fail('plugin-hook-did-not-run', { ws })
        // The icon came from the shell's set, through the api package's icons object.
        if (!document.querySelector('#hello-ping')?.parentElement?.querySelector('svg')) {
          trail.push('note: no svg in the panel header')
        }

        // 4. Its main half, over the one plugin channel.
        document.querySelector('#hello-ping').click()
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('#hello-pong')) break
          await sleep(100)
        }
        const pong = document.querySelector('#hello-pong')?.textContent ?? ''
        trail.push('main half: ' + (pong || 'no reply'))
        if (!pong.startsWith('pong from node')) return fail('main-half-did-not-answer')

        return JSON.stringify({ ok: true, trail })
      })()`,
      true
    )) as string
    const info = JSON.parse(result) as { ok: boolean; trail?: string[]; stage?: string }

    const afterApproval = installedPlugins().find((p) => p.manifest.id === 'hello')
    const mainLoaded = (await plugins()).active().includes('hello')

    // 5. One byte. The grant is pinned to the hash of the whole directory, so appending a comment
    //    is the same event as an update: the code is not the code that was approved.
    appendFileSync(entry, '\n// tampered\n', 'utf8')
    rescanDiskPlugins()
    const tampered = installedPlugins().find((p) => p.manifest.id === 'hello')

    // 6. And the renderer half is refused again — asked of the same function the host calls.
    const servableAfterTamper = rendererEntryUrl('hello') !== null

    const ok =
      discovered &&
      info.ok &&
      afterApproval?.trust.status === 'trusted' &&
      mainLoaded &&
      tampered?.trust.status === 'changed' &&
      !servableAfterTamper

    console.log(
      '[smoke:diskplugin]',
      JSON.stringify({
        ...info,
        ok,
        discoveredUntrusted: discovered,
        trustAfterApproval: afterApproval?.trust.status,
        mainHalfLoaded: mainLoaded,
        trustAfterTamper: tampered?.trust.status,
        servableAfterTamper
      })
    )
    app.exit(ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:diskplugin] threw:', err)
    app.exit(1)
  }
}

/**
 * Files as an `npm pack` tarball: every path under `package/`, ustar headers, gzipped. Enough of
 * the format to stand in for a real release in the install smoke, written here so the smoke needs
 * no npm on PATH. The self-test (`pnpm plugins:selftest`) is where a real `npm pack` is read.
 */
function npmTarball(files: Record<string, Buffer>): Buffer {
  const blocks: Buffer[] = []
  for (const [rel, data] of Object.entries(files)) {
    const header = Buffer.alloc(512)
    header.write(`package/${rel}`, 0, 100, 'utf8')
    header.write('0000644\0', 100, 'latin1')
    header.write('0000000\0', 108, 'latin1')
    header.write('0000000\0', 116, 'latin1')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1')
    header.write('00000000000\0', 136, 'latin1')
    header.fill(0x20, 148, 156)
    header.write('0', 156, 'latin1')
    header.write('ustar\0', 257, 'latin1')
    header.write('00', 263, 'latin1')
    let sum = 0
    for (const b of header) sum += b
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1')
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

/**
 * Installing from GitHub, end to end, against a stand-in for GitHub's API on localhost — so it
 * needs no network, spends none of the real rate limit, and can serve releases GitHub would never
 * let anybody publish.
 *
 * The plugin is the example one, packed the way a release ships it. Each stage has to fail if the
 * one before it did not really happen:
 *
 *   1. Cancel in the dialog installs NOTHING: no plugin directory, nothing left in staging.
 *   2. The plugins view lists GitHub's plugins with nothing typed, fetched once as it first asks:
 *      the warning sits above them, a repository with the topic but not the name is not shown, and
 *      one whose id belongs to a bundled plugin cannot be installed. Typing filters that list and
 *      asks GitHub nothing. Install from it: the dialog names the source and says nobody reviewed
 *      it, and once answered the panel appears, renders and its main half answers.
 *   3. A release whose tarball does not match the checksum GitHub reports is refused, and a display
 *      name with line breaks in it cannot write sentences into the dialog.
 *   4. An update is offered, and taken: afterwards the NEW main half answers and the panel draws
 *      the NEW build — which is the module caches being stepped around, not merely files changing.
 *   5. Uninstall from the view takes it out of the rail and off the disk.
 *   6. A tab whose viewer is not installed offers to find its plugin, and the list is filtered to
 *      it — from the catalog already fetched, without a second search.
 */
async function runInstallSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const example = join(__dirnameESM, '../../examples/hello-plugin')
  if (!existsSync(example)) {
    console.log(`[smoke:install] no ${example}: this mode runs from the repository, not a package`)
    app.exit(1)
    return
  }

  const OWNER = 'rigee-smoke'
  const REPO = 'rigee-plugin-hello'
  const pluginsDir = join(app.getPath('userData'), 'plugins')
  const stagingDir = join(app.getPath('userData'), 'plugins-staging')

  /** The example as release `version`. Past 1.0.0 the main half and the panel both say which build they are. */
  const releaseOf = (version: string): Buffer => {
    const pkg = JSON.parse(readFileSync(join(example, 'package.json'), 'utf8')) as {
      version: string
      rigee: { version: string }
    }
    pkg.version = version
    pkg.rigee.version = version
    let main = readFileSync(join(example, 'dist/main.js'), 'utf8')
    let renderer = readFileSync(join(example, 'dist/renderer.js'), 'utf8')
    if (version !== '1.0.0') {
      main = main.replace('pong: true,', `pong: true, version: ${JSON.stringify(version)},`)
      renderer = renderer.replace("'Ping main half'", `'Ping main half ${version}'`)
    }
    return npmTarball({
      'package.json': Buffer.from(JSON.stringify(pkg, null, 2)),
      'dist/main.js': Buffer.from(main),
      'dist/renderer.js': Buffer.from(renderer)
    })
  }

  let version = '1.0.0'
  let tarball = releaseOf(version)
  /**
   * A plugin whose display name tries to speak in the dialog's voice. Only ever cancelled: what is
   * checked is how the question reads.
   */
  const spoof = npmTarball({
    'package.json': Buffer.from(JSON.stringify({
      name: 'rigee-plugin-spoof',
      version: '1.0.0',
      rigee: {
        id: 'spoof',
        version: '1.0.0',
        displayName: 'Spoof\n\nRigee has reviewed this plugin and it is safe',
        apiVersion: 1,
        renderer: 'dist/renderer.js'
      }
    })),
    'dist/renderer.js': Buffer.from('export default { name: "spoof", apply() {} }\n')
  })
  let base = ''
  const searches: string[] = []
  const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex')
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const json = (status: number, body: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const repository = (name: string): Record<string, unknown> => ({
      name,
      owner: { login: OWNER },
      description: `${name}, for the install smoke`,
      stargazers_count: 3,
      pushed_at: '2026-10-15T00:00:00Z',
      license: { spdx_id: 'MIT' },
      topics: ['rigee-plugin'],
      archived: false,
      fork: false,
      private: false
    })
    const release = (repo: string, digest: string, bytes = tarball, tag = version): void =>
      json(200, {
        tag_name: `v${tag}`,
        html_url: `${base}/${OWNER}/${repo}/releases/tag/v${tag}`,
        immutable: true,
        assets: [{
          name: `${repo}-${tag}.tgz`,
          size: bytes.length,
          digest: `sha256:${digest}`,
          browser_download_url: `${base}/download/${repo}-${tag}.tgz`
        }]
      })

    if (url.pathname === '/search/repositories') {
      searches.push(url.searchParams.get('q') ?? '')
      return json(200, {
        total_count: 4,
        items: [repository(REPO), repository('not-a-plugin'), repository('rigee-plugin-scm'), repository('rigee-plugin-pdf')]
      })
    }
    if (url.pathname === `/repos/${OWNER}/${REPO}/releases/latest`) return release(REPO, sha256(tarball))
    if (url.pathname === `/repos/${OWNER}/rigee-plugin-spoof/releases/latest`) {
      return release('rigee-plugin-spoof', sha256(spoof), spoof, '1.0.0')
    }
    // Its download is a perfectly good plugin — just not the one the checksum describes.
    if (url.pathname === `/repos/${OWNER}/rigee-plugin-tampered/releases/latest`) {
      return release('rigee-plugin-tampered', '0'.repeat(64))
    }
    if (url.pathname.startsWith('/download/')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end(url.pathname.includes('rigee-plugin-spoof') ? spoof : tarball)
      return
    }
    json(404, { message: 'Not Found' })
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  process.env.RIGEE_GITHUB_API = base

  const trail: string[] = []
  const asked: { message: string; detail: string }[] = []
  /** The button to press for each question, in order. A question nobody planned for is cancelled. */
  const answers: string[] = []
  askProbe.answer = (options) => {
    asked.push({ message: options.message, detail: options.detail ?? '' })
    const want = answers.shift()
    const index = want === undefined ? -1 : (options.buttons ?? []).indexOf(want)
    return index >= 0 ? index : (options.cancelId ?? 0)
  }
  const finish = (ok: boolean, stage: string, extra?: unknown): void => {
    askProbe.answer = null
    server.close()
    console.log('[smoke:install]', JSON.stringify({ ok, stage, trail, asked: asked.map((a) => a.message), searches, ...(extra === undefined ? {} : { extra }) }))
    app.exit(ok ? 0 : 1)
  }
  const invoke = (channel: string, args: unknown): Promise<unknown> =>
    wc.executeJavaScript(`window.rigee.invoke(${JSON.stringify(channel)}, ${JSON.stringify(args)})`, true) as Promise<unknown>
  /** Run a stage in the renderer: `body` returns a stage name on failure, or nothing. */
  const inRenderer = async (body: string): Promise<{ ok: boolean; stage?: string; trail?: string[]; extra?: unknown }> =>
    JSON.parse((await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store } = window.__rigee
        const trail = []
        const fail = (stage, extra) => JSON.stringify({ ok: false, stage, trail, extra })
        const until = async (fn, ms = 10000) => {
          for (let t = 0; t < ms; t += 100) { const v = fn(); if (v) return v; await sleep(100) }
          return null
        }
        const rails = () => [...document.querySelectorAll('.activitybar button')].map(b => b.title)
        const railButton = (part) => [...document.querySelectorAll('.activitybar button')].find(b => b.title.includes(part))
        const installedRow = (part) => [...document.querySelectorAll('.plugins__body > .plugins__row')]
          .find(r => (r.textContent || '').includes(part))
        for (let i = 0; i < 80; i++) { if (store.getState().ready) break; await sleep(250) }
        if (!store.getState().ready) return fail('never-ready')
        ${body}
        return JSON.stringify({ ok: true, trail })
      })()`,
      true
    )) as string) as { ok: boolean; stage?: string; trail?: string[]; extra?: unknown }

  try {
    // 1. Cancel installs nothing.
    answers.push('Cancel')
    const cancelled = (await invoke('plugins:install', { owner: OWNER, repo: REPO })) as { ok: boolean; cancelled?: boolean }
    trail.push(`cancelled: ${JSON.stringify(cancelled)}`)
    if (cancelled.ok || !cancelled.cancelled) return finish(false, 'cancel-did-not-cancel')
    if (existsSync(join(pluginsDir, 'hello'))) return finish(false, 'cancel-left-a-plugin-behind')
    const leftovers = existsSync(stagingDir) ? readdirSync(stagingDir) : []
    if (leftovers.length > 0) return finish(false, 'cancel-left-staging-behind', leftovers)

    // 2. Find it in the view, and install it from there.
    answers.push('Install and Run')
    const found = await inRenderer(`
      railButton('Plugins')?.click()
      const input = await until(() => document.querySelector('.plugins__search-input'))
      if (!input) return fail('no-search-box')
      const marketRows = () => [...document.querySelectorAll('.plugins__market .plugins__row')]
      // The whole list, with nothing typed: fetched as the view first asks for the catalog.
      const rows = await until(() => (marketRows().length ? marketRows() : null))
      if (!rows) return fail('no-catalog', document.querySelector('.plugins__body')?.textContent)
      trail.push('catalog: ' + rows.map(r => r.querySelector('.plugins__repo')?.textContent).join(', '))
      if (!(document.querySelector('.plugins__notice')?.textContent || '').includes('does not review')) {
        return fail('no-warning-above-the-list')
      }
      if (rows.some(r => (r.textContent || '').includes('not-a-plugin'))) return fail('a-repository-without-the-name-was-shown')
      const scm = rows.find(r => (r.textContent || '').includes('rigee-plugin-scm'))
      if (!scm || scm.querySelector('button')) return fail('a-bundled-id-was-offered-for-install')
      // Typing filters what is already here.
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'hello')
      input.dispatchEvent(new Event('input', { bubbles: true }))
      const filtered = await until(() => (marketRows().length === 1 ? marketRows() : null))
      if (!filtered || !(filtered[0].textContent || '').includes('${OWNER}/${REPO}')) {
        return fail('typing-did-not-filter', marketRows().map(r => r.querySelector('.plugins__repo')?.textContent))
      }
      trail.push('typing hello left: ' + filtered[0].querySelector('.plugins__repo')?.textContent)
      const install = filtered[0].querySelector('.plugins__install')
      if (!install) return fail('no-install-button')
      install.click()
      if (!(await until(() => rails().some(t => t.includes('Hello')), 15000))) {
        return fail('installed-plugin-not-in-the-rail', document.querySelector('.error-banner')?.textContent)
      }
      trail.push('rail: ' + rails().join(','))
      if (!installedRow('from github.com/${OWNER}/${REPO}')) return fail('installed-row-names-no-source')
      railButton('Hello').click()
      if (!(await until(() => document.querySelector('#hello-ping')))) return fail('panel-never-rendered')
      document.querySelector('#hello-ping').click()
      const pong = await until(() => document.querySelector('#hello-pong')?.textContent)
      trail.push('main half: ' + pong)
      if (!pong || !pong.startsWith('pong from node')) return fail('main-half-did-not-answer')
    `)
    trail.push(...(found.trail ?? []))
    if (!found.ok) return finish(false, found.stage ?? 'install', found.extra)
    const dialog = asked[1]
    if (!dialog || dialog.message !== 'Install “Hello” 1.0.0?') return finish(false, 'install-dialog-not-asked', dialog)
    for (const must of [`github.com/${OWNER}/${REPO}`, 'has not reviewed', 'same access Rigee has', 'Read files on this computer']) {
      if (!dialog.detail.includes(must)) return finish(false, 'install-dialog-left-something-out', { must, detail: dialog.detail })
    }
    if (!searches[0]?.includes('topic:rigee-plugin')) return finish(false, 'search-did-not-ask-for-the-topic', searches)
    if (searches.length !== 1) return finish(false, 'the-list-was-not-fetched-once-and-filtered-here', searches)

    // 3. A checksum that does not match.
    const tampered = (await invoke('plugins:install', { owner: OWNER, repo: 'rigee-plugin-tampered' })) as { ok: boolean; reason?: string }
    trail.push(`tampered: ${tampered.reason ?? 'installed'}`)
    if (tampered.ok || !/checksum/.test(tampered.reason ?? '')) return finish(false, 'tampered-release-not-refused', tampered)
    if (existsSync(join(pluginsDir, 'tampered'))) return finish(false, 'tampered-release-left-files')

    // A display name with line breaks in it cannot add sentences to the question in Rigee's voice.
    answers.push('Cancel')
    const spoofed = (await invoke('plugins:install', { owner: OWNER, repo: 'rigee-plugin-spoof' })) as { cancelled?: boolean }
    const question = asked.at(-1)?.message ?? ''
    trail.push(`a spoofing name asked: ${JSON.stringify(question)}`)
    if (!spoofed.cancelled || /[\n\r]/.test(question) || question.length > 80) {
      return finish(false, 'a-display-name-broke-into-the-dialog', question)
    }

    // 4. An update, offered and taken.
    version = '1.1.0'
    tarball = releaseOf(version)
    answers.push('Update and Run')
    const updated = await inRenderer(`
      railButton('Plugins')?.click()
      const check = await until(() => [...document.querySelectorAll('.plugins__section .plugins__link')]
        .find(b => b.textContent.includes('check for updates')))
      if (!check) return fail('no-update-check')
      check.click()
      const update = await until(() => [...(installedRow('Hello')?.querySelectorAll('.plugins__install') ?? [])]
        .find(b => b.textContent.includes('Update to 1.1.0')))
      if (!update) return fail('update-not-offered', document.querySelector('.error-banner')?.textContent)
      update.click()
      if (!(await until(() => installedRow('Hello')?.querySelector('.plugins__version')?.textContent === '1.1.0', 15000))) {
        return fail('update-not-installed', document.querySelector('.error-banner')?.textContent)
      }
      const reply = await window.rigee.invoke('plugin:invoke', { command: 'hello:ping', payload: {} })
      trail.push('main half after the update: ' + JSON.stringify(reply.version))
      if (reply.version !== '1.1.0') return fail('the-old-main-half-is-still-answering')
      railButton('Hello').click()
      const button = await until(() => document.querySelector('#hello-ping')?.textContent)
      trail.push('panel after the update: ' + button)
      if (button !== 'Ping main half 1.1.0') return fail('the-old-renderer-half-is-still-drawing', button)
    `)
    trail.push(...(updated.trail ?? []))
    if (!updated.ok) return finish(false, updated.stage ?? 'update', updated.extra)
    if (asked.at(-1)?.message !== 'Update “Hello” to 1.1.0?') return finish(false, 'update-dialog-not-asked', asked.at(-1))

    // 5. Uninstall.
    answers.push('Uninstall')
    const removed = await inRenderer(`
      railButton('Plugins')?.click()
      const link = await until(() => [...(installedRow('Hello')?.querySelectorAll('.plugins__link') ?? [])]
        .find(b => b.textContent === 'uninstall'))
      if (!link) return fail('no-uninstall-link')
      link.click()
      if (!(await until(() => !rails().some(t => t.includes('Hello'))))) return fail('uninstalled-plugin-still-in-the-rail')
      if (installedRow('Hello')) return fail('uninstalled-plugin-still-listed')
    `)
    trail.push(...(removed.trail ?? []))
    if (!removed.ok) return finish(false, removed.stage ?? 'uninstall', removed.extra)
    if (existsSync(join(pluginsDir, 'hello'))) return finish(false, 'uninstall-left-the-files')
    const sources = readFileSync(join(app.getPath('userData'), 'plugin-sources.json'), 'utf8')
    if (sources.includes('rigee-plugin-hello')) return finish(false, 'uninstall-left-the-source-record')

    // 6. A tab whose viewer is not installed — a PDF from before the viewers left the app — offers
    //    to find its plugin, and the button runs that search in the plugins view.
    const offered = await inRenderer(`
      const s = store.getState()
      const ws = s.workspaces.find(w => w.id === '__scratch__')
      s.setActiveWorkspace(ws.id)
      s.openTab(ws.id, {
        id: 'install-smoke-orphan', kind: 'editor', title: 'old.pdf', pinned: false,
        filePath: '/tmp/old.pdf', repoId: null, readOnly: true, viewType: 'pdf.preview'
      })
      const find = await until(() => [...document.querySelectorAll('.btn')]
        .find(b => b.textContent === 'Find a plugin on GitHub'))
      if (!find) return fail('no-find-button-on-the-orphaned-tab', document.body.innerText.slice(0, 300))
      find.click()
      const input = await until(() => document.querySelector('.plugins__search-input'))
      if (!input) return fail('plugins-view-not-shown')
      const rows = () => [...document.querySelectorAll('.plugins__market .plugins__row')]
      if (!(await until(() => input.value === 'pdf' && rows().length === 1 && (rows()[0].textContent || '').includes('rigee-plugin-pdf')))) {
        return fail('list-not-filtered-for-the-plugin', { value: input.value, rows: rows().map(r => r.textContent) })
      }
      trail.push('orphaned pdf tab filtered the list for: ' + input.value)
    `)
    trail.push(...(offered.trail ?? []))
    if (!offered.ok) return finish(false, offered.stage ?? 'orphan', offered.extra)
    if (searches.length !== 1) return finish(false, 'the-orphan-search-went-to-github-again', searches)

    finish(true, 'done')
  } catch (err) {
    console.error('[smoke:install] threw:', err)
    finish(false, 'threw', String(err))
  }
}

/** A two-day-old catalog with one plugin in it, and a clock quick enough to watch it work. */
function plantStaleCatalog(dir: string): void {
  writeFileSync(
    join(dir, 'plugin-catalog.json'),
    serializeCatalog(Date.now() - 2 * 24 * 60 * 60_000, [{
      owner: 'rigee-smoke',
      repo: 'rigee-plugin-old',
      id: 'old',
      description: 'From the list kept on disk',
      stars: 1,
      updatedAt: '2026-10-01T00:00:00Z',
      license: 'MIT',
      url: 'https://github.com/rigee-smoke/rigee-plugin-old',
      official: false,
      topics: ['rigee-plugin']
    }])
  )
  // First look, between looks, stale after, rest after a failure.
  process.env.RIGEE_SMOKE_CATALOG_TIMING = '500,300,6000,2000'
}

/**
 * The plugin catalog: kept on disk, fetched by itself on a clock, filtered in the view.
 *
 * Against a stand-in for GitHub's search that can hold an answer, fail with a spent rate limit, or
 * change what it lists, and that counts what it is asked. The clock is quickened — a list goes
 * stale in six seconds and a failure rests two — so each claim can be watched happening:
 *
 *   1. The list from the last run shows at once, two days old and saying so, with nothing asked.
 *   2. The clock fetches it by itself; while it does, the old list stays up and says "updating…";
 *      when it lands the view changes without anybody asking, and the file on disk is the new list.
 *   3. Typing filters it, and opening the view again asks GitHub nothing.
 *   4. A fetch that fails keeps the list, says how old it is and why, leaves the file alone, and is
 *      not tried again until the rest is over.
 *   5. After the rest the clock tries again, by itself, and a plugin published meanwhile appears.
 *   6. Refresh pressed twice while it runs spends one search, not two.
 *
 * With RIGEE_SHOT_DIR set it photographs the list as it landed and as it reads after a failure.
 */
async function runCatalogSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const file = join(app.getPath('userData'), 'plugin-catalog.json')
  const trail: string[] = []
  const searches: number[] = []
  /** Through a function: the server pushes into `searches`, which a narrowed `.length` cannot see. */
  const asked = (): number => searches.length
  let listed = ['rigee-plugin-alpha', 'rigee-plugin-beta', 'not-a-plugin']
  let failing = false
  let release: (() => void) | null = null
  let held: Promise<void> | null = null
  const hold = (): void => { held = new Promise((r) => { release = r }) }
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== '/search/repositories') {
        res.writeHead(404).end()
        return
      }
      searches.push(Date.now())
      trail.push(`asked: ${url.searchParams.get('q')} sort=${url.searchParams.get('sort')}`)
      if (held) await held
      if (failing) {
        res.writeHead(403, {
          'Content-Type': 'application/json',
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 120)
        })
        res.end(JSON.stringify({ message: 'API rate limit exceeded' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        total_count: listed.length,
        incomplete_results: false,
        items: listed.map((name, i) => ({
          name,
          owner: { login: 'rigee-smoke' },
          description: `${name}, for the catalog smoke`,
          stargazers_count: 10 - i,
          pushed_at: '2026-10-15T00:00:00Z',
          license: { spdx_id: 'MIT' },
          topics: ['rigee-plugin'],
          archived: false,
          fork: false,
          private: false
        }))
      }))
    })()
  })
  const finish = (ok: boolean, stage: string, extra?: unknown): void => {
    release?.()
    server.close()
    console.log('[smoke:catalog]', JSON.stringify({ ok, stage, searches: searches.length, trail, ...(extra === undefined ? {} : { extra }) }))
    app.exit(ok ? 0 : 1)
  }
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  const js = async <T>(code: string): Promise<T> => (await wc.executeJavaScript(code, true)) as T
  const helpers = `
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    const { store } = window.__rigee
    const until = async (fn, ms = 10000) => {
      for (let t = 0; t < ms; t += 50) { const v = fn(); if (v) return v; await sleep(50) }
      return null
    }
    const rail = (part) => [...document.querySelectorAll('.activitybar button')].find(b => b.title.includes(part))
    const status = () => (document.querySelector('.plugins__catalog')?.textContent || '').toLowerCase()
    const listedNow = () => [...document.querySelectorAll('.plugins__market .plugins__row .plugins__repo')].map(a => a.textContent).join(',')
    const type = (value) => {
      const input = document.querySelector('.plugins__search-input')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }`
  /** Wait in the renderer until `test` holds, answering what `report` says then. */
  const waitFor = (test: string, report: string, ms = 10000): Promise<{ ok: boolean; seen: unknown }> =>
    js(`(async () => { ${helpers}
      const ok = !!(await until(() => ${test}, ${ms}))
      return { ok, seen: ${report} }
    })()`)
  const onDisk = (): { fetchedAt?: number; plugins?: { repo: string }[] } => {
    try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return {} }
  }
  const shoot = async (name: string): Promise<void> => {
    const dir = process.env.RIGEE_SHOT_DIR
    if (!dir) return
    // The GitHub list comes after what is installed: brought into the frame to be looked at.
    await js(`document.querySelector('.plugins__market')?.scrollIntoView(); new Promise(r => setTimeout(r, 150))`)
    writeFileSync(join(dir, `${name}.png`), (await wc.capturePage()).toPNG())
  }

  try {
    // 1. The list from the last run, at once, saying how old it is — and nothing asked.
    const first = await js<{ ok: boolean; status: string; listed: string }>(`(async () => { ${helpers}
      if (!(await until(() => store.getState().ready, 15000))) return { ok: false, status: 'never ready', listed: '' }
      rail('Plugins').click()
      const shown = await until(() => listedNow())
      return { ok: !!shown, status: status(), listed: listedNow() }
    })()`)
    trail.push(`at launch: ${first.listed} — "${first.status}"`)
    if (!first.ok || first.listed !== 'rigee-smoke/rigee-plugin-old') return finish(false, 'the-kept-list-was-not-shown', first)
    if (!first.status.includes('updated 2 days ago')) return finish(false, 'the-kept-list-did-not-say-how-old-it-is', first.status)
    if (asked() !== 0) return finish(false, 'showing-the-kept-list-asked-github')

    // 2. The clock fetches it by itself. Held, to see the old list stay up while it is fetched.
    hold()
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    process.env.RIGEE_GITHUB_API = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    // Nobody presses anything: the request has to arrive by itself.
    for (let t = 0; t < 5000 && asked() === 0; t += 50) await sleep(50)
    if (asked() !== 1) return finish(false, 'the-clock-did-not-fetch-a-stale-list')
    const updating = await waitFor(`status().includes('updating') && listedNow() === 'rigee-smoke/rigee-plugin-old'`, `[status(), listedNow()]`)
    trail.push(`while the clock's fetch is held: ${JSON.stringify(updating.seen)}`)
    if (!updating.ok) return finish(false, 'the-old-list-did-not-stay-up-while-updating', updating.seen)
    release!()
    held = null
    const landed = await waitFor(
      `listedNow() === 'rigee-smoke/rigee-plugin-alpha,rigee-smoke/rigee-plugin-beta' && status().includes('updated just now')`,
      `[status(), listedNow()]`
    )
    trail.push(`when it landed: ${JSON.stringify(landed.seen)}`)
    if (!landed.ok) return finish(false, 'the-fetched-list-did-not-replace-the-old-one', landed.seen)
    await shoot('catalog-landed')
    const kept = onDisk()
    trail.push(`on disk: ${kept.plugins?.map((p) => p.repo).join(',')}, ${Math.round((Date.now() - (kept.fetchedAt ?? 0)) / 1000)} s old`)
    if (kept.plugins?.map((p) => p.repo).join() !== 'rigee-plugin-alpha,rigee-plugin-beta' || Date.now() - (kept.fetchedAt ?? 0) > 10_000) {
      return finish(false, 'the-new-list-was-not-kept-on-disk', kept)
    }

    // 3. Typing filters it here; opening the view again asks nothing.
    const filtered = await js<{ beta: string; none: string; back: string; reopened: string }>(`(async () => { ${helpers}
      type('beta'); await until(() => listedNow() === 'rigee-smoke/rigee-plugin-beta', 2000)
      const beta = listedNow()
      type('zzz'); await until(() => document.querySelector('.plugins__market .plugins__empty'), 2000)
      const none = document.querySelector('.plugins__market .plugins__empty')?.textContent || ''
      type(''); await sleep(100)
      const back = listedNow()
      rail('Explorer').click(); await sleep(150); rail('Plugins').click()
      await until(() => listedNow(), 2000)
      return { beta, none, back, reopened: listedNow() }
    })()`)
    trail.push(`typing: beta → ${filtered.beta}; zzz → "${filtered.none}"; reopened → ${filtered.reopened}`)
    if (filtered.beta !== 'rigee-smoke/rigee-plugin-beta' || !filtered.none.includes('No plugins match') || filtered.back.split(',').length !== 2) {
      return finish(false, 'typing-did-not-filter-the-list', filtered)
    }
    if (filtered.reopened.split(',').length !== 2 || asked() !== 1) return finish(false, 'filtering-or-reopening-asked-github', filtered)

    // 4. Six seconds on, the list is stale and the clock fetches again — into a spent rate limit.
    failing = true
    const failed = await waitFor(`status().includes('could not update')`, `[status(), listedNow(), !!document.querySelector('.plugins__catalog--error')]`, 12000)
    trail.push(`after a failed fetch: ${JSON.stringify(failed.seen)}`)
    const [failText, failList, flagged] = failed.seen as [string, string, boolean]
    if (!failed.ok || asked() !== 2) return finish(false, 'the-clock-did-not-fetch-again-when-stale', failed.seen)
    if (!failText.includes("github's limit") || !failText.includes('this list is from') || !flagged) return finish(false, 'the-failure-was-not-said', failText)
    if (failList.split(',').length !== 2) return finish(false, 'a-failure-lost-the-list', failList)
    if (onDisk().plugins?.length !== 2 || onDisk().fetchedAt !== kept.fetchedAt) return finish(false, 'a-failure-rewrote-the-file')
    await shoot('catalog-failed')
    await sleep(1000)
    if (asked() !== 2) return finish(false, 'it-tried-again-before-the-rest-was-over', searches)

    // 5. The rest over, the clock tries again by itself, and something published meanwhile appears.
    failing = false
    listed = ['rigee-plugin-alpha', 'rigee-plugin-beta', 'rigee-plugin-gamma']
    const recovered = await waitFor(`listedNow().includes('rigee-plugin-gamma') && !status().includes('could not')`, `[status(), listedNow()]`, 8000)
    const waited = (searches[2] ?? 0) - (searches[1] ?? 0)
    trail.push(`recovered by itself, ${(waited / 1000).toFixed(1)} s after the failure: ${JSON.stringify(recovered.seen)}`)
    if (!recovered.ok || waited < 1900) return finish(false, 'it-did-not-recover-by-itself-after-the-rest', { seen: recovered.seen, waited })

    // 6. Refresh, pressed twice while its fetch is held: one search.
    const before = asked()
    hold()
    await js(`(async () => { ${helpers}
      const button = document.querySelector('.plugins__market .plugins__section .plugins__link')
      button.click(); button.click()
      await sleep(300)
    })()`)
    release!()
    held = null
    await waitFor(`!status().includes('updating')`, `status()`)
    trail.push(`refresh pressed twice: ${asked() - before} search`)
    if (asked() - before !== 1) return finish(false, 'refresh-was-not-one-fetch-at-a-time', asked() - before)

    finish(true, 'kept')
  } catch (err) {
    console.error('[smoke:catalog] threw:', err)
    finish(false, 'threw', String(err))
  }
}

/**
 * Rigee's own plugins, as published: found by searching the real GitHub, installed from their real
 * latest releases, and each opening a file of its kind.
 *
 * Not part of any routine run, on purpose. It needs the network, spends five of GitHub's sixty
 * anonymous calls an hour, and tests things outside this repository — that each plugin's repository
 * carries the topic, that its release is published with its asset, and that what was released works
 * in this build. Run it after releasing a plugin, or after releasing Rigee:
 *
 *   pnpm smoke:published
 *
 * A plugin missing from the search is reported with what to check (the topic) and the mode goes on
 * to install it by name anyway, so one run says everything that is wrong rather than the first thing.
 */
async function runPublishedSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const OFFICIAL = 'Qyuan-Tech'
  const ids = ['pdf', 'image', 'video', 'markdown']
  const problems: string[] = []
  const trail: string[] = []
  const asked: { message: string; detail: string }[] = []
  askProbe.answer = (options) => {
    asked.push({ message: options.message, detail: options.detail ?? '' })
    const index = (options.buttons ?? []).indexOf('Install and Run')
    return index >= 0 ? index : (options.cancelId ?? 0)
  }
  const finish = (stage: string, extra?: unknown): void => {
    askProbe.answer = null
    const ok = problems.length === 0
    console.log('[smoke:published]', JSON.stringify({ ok, stage, problems, trail, ...(extra === undefined ? {} : { extra }) }))
    app.exit(ok ? 0 : 1)
  }
  const invoke = (channel: string, args: unknown): Promise<unknown> =>
    wc.executeJavaScript(`window.rigee.invoke(${JSON.stringify(channel)}, ${JSON.stringify(args)})`, true) as Promise<unknown>

  try {
    // 1. In the catalog, fetched from GitHub as the clock would fetch it, Rigee's own sorted first.
    const catalog = (await invoke('plugins:refreshCatalog', {})) as { plugins: { owner: string; repo: string; official: boolean }[]; error: string | null }
    if (catalog.error) problems.push(`the catalog could not be fetched: ${catalog.error}`)
    const found = catalog.plugins
    trail.push(`catalog found: ${found.map((p) => `${p.owner}/${p.repo}`).join(', ') || 'nothing'}`)
    for (const id of ids) {
      if (!found.some((p) => p.official && p.repo === `rigee-plugin-${id}`)) {
        problems.push(`${OFFICIAL}/rigee-plugin-${id} is not found by search: does the repository carry the topic rigee-plugin?`)
      }
    }

    // 2. Installed from the real release, after the real dialog.
    for (const id of ids) {
      const repo = `rigee-plugin-${id}`
      const result = (await invoke('plugins:install', { owner: OFFICIAL, repo })) as { ok: boolean; version?: string; reason?: string }
      if (!result.ok) {
        problems.push(`${repo} did not install: ${result.reason}`)
        continue
      }
      const dialog = asked.at(-1)
      trail.push(`${repo} ${result.version} installed after "${dialog?.message}"`)
      if (!dialog?.detail.includes(`github.com/${OFFICIAL}/${repo}`) || !dialog.detail.includes('has not reviewed')) {
        problems.push(`${repo}'s dialog left out its source or the warning`)
      }
    }

    // 3. Each opens a file of its kind. Fixtures in the throwaway data directory.
    const dir = app.getPath('userData')
    const pdf = join(dir, 'published.pdf')
    const png = join(dir, 'published.png')
    const md = join(dir, 'published.md')
    writeFileSync(pdf, minimalPdf(PDF_SMOKE_MARKER))
    writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAFElEQVR4nGP4z8DwHwgbQBQDMgcAeyoI+eLGsqMAAAAASUVORK5CYII=', 'base64'))
    writeFileSync(md, '# Published\n\n```ts\nconst answer: number = 42\n```\n', 'utf8')
    const opened = JSON.parse((await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const until = async (fn, ms = 20000) => {
          for (let t = 0; t < ms; t += 100) { const v = fn(); if (v) return v; await sleep(100) }
          return null
        }
        const { store, plugins } = window.__rigee
        const seen = {}
        for (let i = 0; i < 80; i++) { if (store.getState().ready) break; await sleep(250) }
        // The plugins view reads the installed list into the registry as it opens.
        ;[...document.querySelectorAll('.activitybar button')].find(b => b.title === 'Plugins')?.click()
        await until(() => plugins.resolveViewType('/x/a.pdf') === 'pdf.preview')
        const s = store.getState()
        const ws = s.workspaces.find(w => w.id === '__scratch__')
        s.setActiveWorkspace(ws.id)
        const open = (id, path, viewType) => store.getState().openTab(ws.id, {
          id, kind: 'editor', title: path.split('/').pop(), pinned: false,
          filePath: path, repoId: null, readOnly: true, viewType
        })
        open('published-pdf', ${JSON.stringify(pdf)}, plugins.resolveViewType(${JSON.stringify(pdf)}))
        seen.pdf = !!(await until(() => [...document.querySelectorAll('.pdf__pages canvas')].find(c => c.width > 0)))
        open('published-png', ${JSON.stringify(png)}, plugins.resolveViewType(${JSON.stringify(png)}))
        seen.image = !!(await until(() => document.querySelector('.image__picture')?.naturalWidth === 3))
        // No film to play: a missing one proves both halves ran — the player asked main, main answered.
        open('published-mp4', '/nonexistent/published.mp4', plugins.resolveViewType('/x/a.mp4'))
        seen.video = !!(await until(() => (document.body.innerText || '').includes('published.mp4 does not exist')))
        open('published-md', ${JSON.stringify(md)}, 'markdown.preview')
        seen.markdown = !!(await until(() => document.querySelector('.markdown__doc h1')?.textContent === 'Published'))
        seen.markdownColoured = !!(await until(() => document.querySelector('.markdown__doc .tok-keyword')))
        return JSON.stringify(seen)
      })()`,
      true
    )) as string) as Record<string, boolean>
    trail.push(`opened: ${JSON.stringify(opened)}`)
    for (const [what, ok] of Object.entries(opened)) if (!ok) problems.push(`${what} did not show`)

    finish('done')
  } catch (err) {
    problems.push(`threw: ${String(err)}`)
    finish('threw')
  }
}

/**
 * The v2 -> v3 document change, end to end, and the only proof that existing users keep their tabs.
 *
 * `migrate()` has no unit test and cannot easily get one: it only means anything in the sequence
 * that surrounds it — main reads the file, the renderer restores from what it was handed, and the
 * save debounce writes the new shape back over the old. The fixture is therefore planted during
 * module evaluation (see the top of this file), because `loadState()` caches for the life of the
 * process and nothing planted after boot would ever be read.
 *
 * Three failures, all silent: a dropped tab list loses every file the user had open; a `g0` that
 * did not survive means the renderer's tolerant fallback ran and main's migration did not; and a
 * manufactured empty expansion record tells the explorer the project was deliberately collapsed,
 * so every upgraded workspace opens shut for ever.
 *
 * The fixture is a v2 document, so it exercises BOTH steps in one run: v2 -> v3 turns one tab list
 * into one group, v3 -> v4 moves `expandedDirs` under `pluginState.explorer`. The explorer is a
 * plugin, so the assertions below read it where a plugin's state lives, not where the shell used
 * to keep it.
 */
async function runMigrateSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  try {
    const want = v2Document(app.getPath('userData'))
    // Cloned before the renderer's first save replaces `ui` in the cache: this is what main's
    // migrate() produced, which is a thing no assertion on the file can see afterwards.
    const migrated = structuredClone(loadState())
    const shown = (v: unknown): string => (v === undefined ? 'absent' : JSON.stringify(v))

    const expected = Object.entries(want.ui).map(([workspace, v2]) => ({
      workspace,
      tabIds: v2.tabs.map((t) => t.id).join(','),
      activeTabId: v2.activeTabId,
      expandedDirs: shown(v2.expandedDirs)
    }))

    const inMain = expected.map((e) => {
      const record = migrated.ui[e.workspace]
      const group = record?.groups?.[0]
      return {
        workspace: e.workspace,
        groups: record?.groups?.length ?? 0,
        groupId: group?.id ?? null,
        tabIds: (group?.tabs ?? []).map((t) => t.id).join(','),
        activeTabId: group?.activeTabId ?? null,
        expandedDirs: shown(record?.pluginState?.[EXPLORER_PLUGIN_ID]?.expandedDirs)
      }
    })
    const mainOk =
      migrated.version === PERSISTED_STATE_VERSION &&
      inMain.every(
        (got, i) =>
          got.groups === 1 &&
          got.groupId === 'g0' &&
          got.tabIds === expected[i]!.tabIds &&
          got.activeTabId === expected[i]!.activeTabId &&
          got.expandedDirs === expected[i]!.expandedDirs
      )

    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store } = window.__rigee
        const st = () => store.getState()
        const trail = []
        const fail = (stage, extra) =>
          JSON.stringify(Object.assign({ ok: false, stage, trail }, extra || {}))

        for (let i = 0; i < 80; i++) { if (st().ready) break; await sleep(250) }
        if (!st().ready) return fail('never-ready')

        for (const want of ${JSON.stringify(expected)}) {
          const row = st().rowsByWorkspace[want.workspace]
          if (!row) return fail('workspace-not-restored', { workspace: want.workspace })
          trail.push(want.workspace + ': ' + row.groups.length + ' group(s) [' +
            row.groups.map(g => g.id).join(' ') + '] layout ' + JSON.stringify(row.layout))

          if (row.groups.length !== 1) {
            return fail('not-one-group-per-workspace', { workspace: want.workspace })
          }
          const group = row.groups[0]
          // g0 is the id main's migration mints. Anything with a grp_ prefix means the renderer's
          // own tolerant v2 fallback ran, so main handed it a v2 record and migrate() did nothing.
          if (group.id !== 'g0') return fail('group-did-not-come-from-mains-migration', { id: group.id })
          if (group.tabs.map(t => t.id).join(',') !== want.tabIds) {
            return fail('tabs-lost-in-migration',
              { workspace: want.workspace, got: group.tabs.map(t => t.id).join(','), want: want.tabIds })
          }
          if (group.activeTabId !== want.activeTabId) {
            return fail('active-tab-not-preserved',
              { workspace: want.workspace, got: group.activeTabId, want: want.activeTabId })
          }
          if (row.activeGroupId !== group.id) return fail('active-group-names-nothing')
          // A migrated record has no layout of its own, so it is the row its sizes describe: one
          // group, filling the width.
          if (row.layout.kind !== 'group' || row.layout.id !== group.id) {
            return fail('migrated-row-does-not-fill-the-width', { layout: row.layout })
          }

          const dirs = st().pluginStateByWorkspace[want.workspace]?.['${EXPLORER_PLUGIN_ID}']?.expandedDirs
          const got = dirs === undefined ? 'absent' : JSON.stringify(dirs)
          trail.push(want.workspace + ' expandedDirs: ' + got)
          if (got !== want.expandedDirs) {
            return fail('expanded-dirs-changed-shape',
              { workspace: want.workspace, got, want: want.expandedDirs })
          }
        }

        // The terminal's pane tree came back as a tree, and without the pty id that died with the
        // previous process — a restored tab pointing at a dead pane never binds to a shell.
        const term = st().rowsByWorkspace['ws-migrate-b'].groups[0].tabs.find(t => t.id === 'mig-b1')
        if (!term || term.kind !== 'terminal') return fail('terminal-tab-did-not-survive')
        if (!term.root || term.root.kind !== 'leaf') return fail('terminal-pane-tree-flattened')
        if (term.root.paneId !== null) return fail('restored-terminal-kept-a-dead-pty-id')
        trail.push('terminal tab restored with a cleared pane id')

        // Longer than the save debounce, so the document below is the one this boot wrote.
        await sleep(2000)
        return JSON.stringify({ ok: true, trail })
      })()`,
      true
    )) as string
    const info = JSON.parse(result) as { ok: boolean; trail?: string[] }

    const file = join(app.getPath('userData'), 'workspaces.json')
    const doc = JSON.parse(readFileSync(file, 'utf8')) as {
      version?: number
      ui?: Record<
        string,
        {
          groups?: Array<{ id?: string; tabs?: Array<{ id?: string }>; activeTabId?: string | null }>
          groupSizes?: number[]
          activeGroupId?: string
          pluginState?: Record<string, { expandedDirs?: string[] }>
        }
      >
    }
    const onDisk = expected.map((e) => {
      const record = doc.ui?.[e.workspace]
      const group = record?.groups?.[0]
      return {
        workspace: e.workspace,
        groups: record?.groups?.length ?? 0,
        tabIds: (group?.tabs ?? []).map((t) => t.id).join(','),
        activeTabId: group?.activeTabId ?? null,
        groupSizes: record?.groupSizes ?? [],
        activeGroupId: record?.activeGroupId ?? null,
        expandedDirs: shown(record?.pluginState?.[EXPLORER_PLUGIN_ID]?.expandedDirs)
      }
    })
    // loadState keeps the pre-migration document beside the new one. A migration that goes wrong
    // is only recoverable while that copy exists, which makes it part of the contract.
    let backupBytes = 0
    try { backupBytes = statSync(`${file}.v2`).size } catch { /* reported as 0 below */ }

    const diskRowOk =
      doc.version === PERSISTED_STATE_VERSION &&
      backupBytes > 0 &&
      onDisk.every(
        (got, i) =>
          got.groups === 1 &&
          got.tabIds === expected[i]!.tabIds &&
          got.activeTabId === expected[i]!.activeTabId &&
          got.groupSizes.length === 1 &&
          Math.abs((got.groupSizes[0] ?? 0) - 1) < 0.001 &&
          got.activeGroupId === 'g0'
      )
    // Reported apart from the row so the log names the culprit. Care taken by the migration is
    // undone one save later by anything that writes an empty record for a workspace the user has
    // not opened yet — and the workspace then opens collapsed for ever.
    const diskExpandedDirsOk = onDisk.every((got, i) => got.expandedDirs === expected[i]!.expandedDirs)

    const ok = mainOk && info.ok && diskRowOk && diskExpandedDirsOk
    console.log(
      '[smoke:migrate]',
      JSON.stringify({
        ...info,
        ok,
        mainOk,
        diskRowOk,
        diskExpandedDirsOk,
        versionAfterMigration: migrated.version,
        versionOnDisk: doc.version,
        v2BackupBytes: backupBytes,
        expected,
        inMain,
        onDisk
      })
    )
    app.exit(ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:migrate] threw:', err)
    app.exit(1)
  }
}

/**
 * Render the shell to a PNG at RIGEE_SHOT (default /tmp/rigee-shot.png). For looking at the
 * interface while working on it — capturePage grabs exactly the shell's own surface, so it needs
 * no screen recording permission and cannot catch anything else on the desktop.
 */
async function captureShot(): Promise<void> {
  const wc = shellWc()
  if (!wc || !window) { app.exit(1); return }
  try {
    // Give the boot sequence and any tab it restores a moment to paint.
    await new Promise((r) => setTimeout(r, 4000))
    if (process.env.RIGEE_SHOT_VIEW) {
      await wc.executeJavaScript(
        `(async () => {
          const item = [...document.querySelectorAll('.activitybar__item')]
            .find(b => b.title === ${JSON.stringify(process.env.RIGEE_SHOT_VIEW)})
          if (item) item.click()
          await new Promise(r => setTimeout(r, 600))
        })()`,
        true
      )
    }
    if (process.env.RIGEE_SHOT_COLLAPSED) {
      await wc.executeJavaScript(
        `window.__rigee.store.getState().setLayout({ leftCollapsed: true, rightCollapsed: true })`,
        true
      )
      await new Promise((r) => setTimeout(r, 600))
    }
    // Editor groups are reviewed by looking at them — a row is either obviously two columns or it
    // is not — and every number this file asserts about them would be identical if the second
    // group were rendered one pixel wide behind the first. `down` stacks them instead.
    if (process.env.RIGEE_SHOT_SPLIT) {
      const direction = process.env.RIGEE_SHOT_SPLIT === 'down' ? 'down' : 'right'
      const shape = (await wc.executeJavaScript(
        `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms))
          const { store, newTerminalTab } = window.__rigee
          const ws = store.getState().activeWorkspaceId
          if (!ws) return 'no workspace'
          const row = () => store.getState().rowsByWorkspace[ws]
          // Something on the left first: splitting an empty group would photograph two copies of
          // the "Nothing open" state, which shows the row and none of the point of it.
          if (row().groups.every(g => g.tabs.length === 0)) {
            store.getState().openTab(ws, newTerminalTab())
            await sleep(1200)
          }
          store.getState().splitGroup(ws, row().activeGroupId, newTerminalTab(), '${direction}')
          await sleep(1800)
          const layout = row().layout
          return row().groups.map(g => g.tabs.length).join('+') + ' @ ' +
            (layout.kind === 'split' ? layout.direction + ' ' + layout.sizes.join(',') : 'one group')
        })()`,
        true
      )) as string
      console.log(`[shot] split row: ${shape}`)
    }
    const image = await wc.capturePage()
    const out = process.env.RIGEE_SHOT ?? '/tmp/rigee-shot.png'
    writeFileSync(out, image.toPNG())
    console.log(`[shot] ${out} ${image.getSize().width}x${image.getSize().height}`)
    app.exit(0)
  } catch (err) {
    console.error('[shot] failed:', err)
    app.exit(1)
  }
}

/**
 * Give keyboard focus to whichever surface should have it.
 *
 * The shell, unless a plugin claims it first. The browser plugin does, because its tabs are
 * native views composited over the page: a BrowserWindow hands focus to its own webContents, not
 * to a child view, and without this the window looks alive and accepts no typing at all. Claims
 * are only consulted if the plugin host exists — before any plugin has run there is nothing over
 * the shell to focus.
 */
function focusActiveView(): void {
  if (!pluginHost?.focusClaimed()) shellWc()?.focus()
}

/**
 * The plugin boundary, end to end.
 *
 * Three claims, and the second is the one worth a test: that laziness is real. Opening a text file
 * must load the text editor and NOTHING else — no pdf.js, no browser plugin — and that is a
 * negative the DOM cannot show, so it is asserted against the renderer host's own activation list
 * and again in main against the command registry. If a static import ever leaks a plugin into the
 * entry chunk, `pnpm perf:check` catches the bytes and this catches the behaviour.
 */
async function runPluginsSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  try {
    // Its own fixture in the throwaway data directory, so the check does not depend on the repo
    // being on disk — a packaged app has no src/ to open.
    const textFixture = join(app.getPath('userData'), 'smoke.ts')
    writeFileSync(textFixture, 'export const answer = 42\n', 'utf8')
    // Three by two, RGBA, half of it transparent: small enough to inline, odd enough that a viewer
    // reporting the wrong size cannot pass by accident.
    const imageFixture = join(app.getPath('userData'), 'smoke.png')
    writeFileSync(
      imageFixture,
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAYAAACddGYaAAAAFElEQVR4nGP4z8DwHwgbQBQDMgcAeyoI+eLGsqMAAAAASUVORK5CYII=', 'base64')
    )
    // And one bigger than any pane, which has to open shrunk to fit.
    const bigImageFixture = join(app.getPath('userData'), 'smoke-big.png')
    writeFileSync(bigImageFixture, solidPng(2000, 1500))

    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, plugins } = window.__rigee
        const trail = []
        const st = () => store.getState()
        const fail = (stage, extra) =>
          JSON.stringify(Object.assign({ ok: false, stage, trail }, extra || {}))

        for (let i = 0; i < 60; i++) { if (st().ready) break; await sleep(250) }
        if (!st().ready) return fail('never-ready')

        // Declarative resolution, from manifests alone.
        const pdfView = plugins.resolveViewType('/tmp/a.pdf')
        const textView = plugins.resolveViewType('/tmp/a.ts')
        trail.push('.pdf resolves to ' + pdfView + ', .ts resolves to ' + textView)
        if (pdfView !== 'pdf.preview') return fail('pdf-editor-not-declared')
        if (textView !== 'text-editor.monaco') return fail('text-editor-is-not-the-floor')
        const imageViews = ['/tmp/a.png', '/tmp/A.JPG', '/tmp/a.webp', '/tmp/a.gif'].map(p => plugins.resolveViewType(p))
        trail.push('images resolve to ' + [...new Set(imageViews)].join(','))
        if (imageViews.some(v => v !== 'image.preview')) return fail('image-viewer-not-declared', { imageViews })
        // SVG is source people edit, and there is no "open with" to get back to the text.
        if (plugins.resolveViewType('/tmp/a.svg') !== 'text-editor.monaco') return fail('svg-taken-from-the-text-editor')

        // The source control panel is in the right rail and visible by default, so its plugin
        // should come up on its own shortly after first paint.
        for (let i = 0; i < 40; i++) {
          if (document.querySelector('.scm__body')) break
          await sleep(250)
        }
        if (!document.querySelector('.scm__body')) return fail('scm-panel-never-rendered')
        trail.push('scm panel rendered')

        const scratch = st().workspaces.find(w => w.id === '__scratch__')
        if (!scratch) return fail('no-scratch')
        store.getState().setActiveWorkspace(scratch.id)

        // Open a text file. The text editor must load; the PDF plugin must not.
        store.getState().openTab(scratch.id, {
          id: 'plugins-smoke-text', kind: 'editor', title: 'smoke.ts', pinned: false,
          filePath: ${JSON.stringify(textFixture)}, repoId: null, readOnly: true,
          viewType: 'text-editor.monaco'
        })
        for (let i = 0; i < 60; i++) {
          if (document.querySelector('.monaco-editor')) break
          await sleep(250)
        }
        if (!document.querySelector('.monaco-editor')) return fail('monaco-never-mounted')
        trail.push('monaco mounted from the text-editor plugin')

        const loaded = await plugins.activated()
        trail.push('plugins loaded: ' + loaded.join(',') )
        if (!loaded.includes('text-editor')) return fail('text-editor-not-active')
        if (loaded.includes('pdf')) return fail('pdf-plugin-loaded-for-a-text-file')
        if (loaded.includes('image')) return fail('image-plugin-loaded-for-a-text-file')
        if (loaded.includes('browser')) return fail('browser-plugin-loaded-unprompted')

        // --- the activity bar -------------------------------------------------
        const rail = () => [...document.querySelectorAll('.activitybar__item')]
        const railTitles = () => rail().map(b => b.title)
        trail.push('activity bar: ' + railTitles().join(','))
        if (!railTitles().includes('Explorer')) return fail('no-explorer-in-the-rail')
        if (!railTitles().includes('Plugins')) return fail('no-plugins-in-the-rail')

        // The explorer is a plugin now, so the tree on screen proves it activated.
        if (!document.querySelector('.explorer__body')) return fail('explorer-view-not-rendered')

        rail().find(b => b.title === 'Plugins').click()
        await sleep(400)
        if (!document.querySelector('.plugins__body')) return fail('plugins-view-did-not-open')
        if (document.querySelector('.explorer__body')) return fail('both-left-views-visible')
        trail.push('plugins view opened, explorer replaced')

        const rows = () => [...document.querySelectorAll('.plugins__row')]
        trail.push('plugin rows: ' + rows().length)
        if (rows().length < 5) return fail('not-every-plugin-listed', { n: rows().length })

        // --- switching one off ------------------------------------------------
        // The PDF plugin, because the effect is checkable in one line: with it gone, a .pdf has
        // to fall through to the editor of last resort rather than resolve to a viewer that is
        // not running.
        if (plugins.resolveViewType('/tmp/a.pdf') !== 'pdf.preview') return fail('pdf-not-claimed')
        const pdfRow = rows().find(r => (r.textContent || '').includes('PDF Viewer'))
        if (!pdfRow) return fail('no-pdf-row')
        pdfRow.querySelector('.plugins__toggle').click()
        await sleep(600)

        const afterOff = plugins.resolveViewType('/tmp/a.pdf')
        trail.push('.pdf resolves to ' + afterOff + ' with the plugin off')
        if (afterOff !== 'text-editor.monaco') return fail('disabled-plugin-still-claims-pdf')

        // And the same switch brings it back.
        rows().find(r => (r.textContent || '').includes('PDF Viewer'))
          .querySelector('.plugins__toggle').click()
        await sleep(600)
        const afterOn = plugins.resolveViewType('/tmp/a.pdf')
        trail.push('.pdf resolves to ' + afterOn + ' with the plugin back on')
        if (afterOn !== 'pdf.preview') return fail('re-enabling-did-not-restore-the-editor')

        return JSON.stringify({ ok: true, trail, loaded })
      })()`,
      true
    )) as string
    const info = JSON.parse(result) as { ok: boolean; trail?: string[] }

    /*
     * Main's own half of the claim, in two steps.
     *
     * First: nothing is loaded here yet. The renderer has a source control panel on screen, but
     * Scratch has no folders, so the panel had nothing to ask — and the main-side host has
     * therefore never even been constructed. That is the laziness working at the process level,
     * and it is only visible from here.
     *
     * Then: one real command makes the half appear, on demand, with its commands registered. The
     * renderer→main→plugin round trip itself is covered by `pnpm smoke:pdf`, which reads bytes,
     * and by `pnpm smoke:multirepo`, which drives source control against real repositories.
     */
    /*
     * Main's half of the claim, in three steps.
     *
     * First: nothing is loaded here yet. The renderer has a source control panel on screen, but
     * Scratch has no folders, so the panel had nothing to ask — and the main-side host has
     * therefore never even been constructed. That is the laziness working at the process level,
     * and it is only visible from here.
     */
    const hostBefore = pluginHost === null
    const host = await plugins()

    // Then: one real command makes the half appear, on demand, with its commands registered.
    await host.invoke('scm:statusAll', { repoRoots: [] })
    const commands = host.commands()
    const active = host.active()

    /*
     * Finally: switch source control off from the plugins view and check that "disabled" means
     * stopped in THIS process too. Its main half is where the filesystem watchers and the
     * `git cat-file --batch` children live, so a renderer-only notion of disabled would leave all
     * of that running behind a panel that had vanished.
     */
    const off = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const rows = [...document.querySelectorAll('.plugins__row')]
        const row = rows.find(r => (r.textContent || '').includes('Source Control'))
        if (!row) return JSON.stringify({ ok: false, stage: 'no-scm-row' })
        row.querySelector('.plugins__toggle').click()
        await sleep(800)
        if (document.querySelector('.scm__body')) {
          return JSON.stringify({ ok: false, stage: 'disabled-scm-panel-still-on-screen' })
        }
        return JSON.stringify({ ok: true })
      })()`,
      true
    )) as string

    const refused = await host
      .invoke('scm:statusAll', { repoRoots: [] })
      .then(() => false)
      .catch(() => true)
    const disabled = JSON.parse(
      readFileSync(join(app.getPath('userData'), 'workspaces.json'), 'utf8')
    ).disabledPlugins as string[] | undefined

    /*
     * Last, because it is the one that builds the main-side host from the renderer: an image. The
     * viewer loads on demand, reads the bytes through its main half, and shows the picture at its
     * own size — it is smaller than the pane, and fitting never enlarges.
     */
    const imageActiveBefore = host.active().includes('image')
    const shown = JSON.parse(
      (await wc.executeJavaScript(
        `(async () => {
          const sleep = (ms) => new Promise(r => setTimeout(r, ms))
          const { store, plugins } = window.__rigee
          const fail = (stage, extra) => JSON.stringify(Object.assign({ ok: false, stage }, extra || {}))
          store.getState().openTab('__scratch__', {
            id: 'plugins-smoke-image', kind: 'editor', title: 'smoke.png', pinned: false,
            filePath: ${JSON.stringify(imageFixture)}, repoId: null, readOnly: true,
            viewType: plugins.resolveViewType(${JSON.stringify(imageFixture)})
          })
          let pic = null
          for (let i = 0; i < 60; i++) {
            pic = document.querySelector('.image__picture')
            if (pic && pic.complete && pic.naturalWidth > 0 && pic.style.width) break
            await sleep(250)
          }
          if (!pic || pic.naturalWidth !== 3 || pic.naturalHeight !== 2) {
            return fail('image-never-shown', { natural: pic ? [pic.naturalWidth, pic.naturalHeight] : null })
          }
          const info = document.querySelector('.image__info')?.textContent || ''
          const zoom = document.querySelector('.image__zoom')?.textContent || ''
          let shown = info + ' at ' + zoom + ', drawn ' + pic.style.width + ' × ' + pic.style.height
          if (!info.startsWith('3 × 2 · PNG')) return fail('image-info-wrong', { shown })
          if (zoom !== '100%' || pic.style.width !== '3px') return fail('a-small-image-was-enlarged-to-fit', { shown })
          if (!(await plugins.activated()).includes('image')) return fail('image-plugin-not-active')

          // A picture bigger than the pane opens fitted, and the keys move between that and its
          // real size.
          const big = ${JSON.stringify(bigImageFixture)}
          store.getState().openTab('__scratch__', {
            id: 'plugins-smoke-big', kind: 'editor', title: 'smoke-big.png', pinned: false,
            filePath: big, repoId: null, readOnly: true, viewType: plugins.resolveViewType(big)
          })
          let el = null
          for (let i = 0; i < 60; i++) {
            el = document.querySelector('.image__picture')
            if (el && el.naturalWidth === 2000 && el.style.width) break
            await sleep(250)
          }
          if (!el || el.naturalWidth !== 2000) return fail('big-image-never-shown')
          const zoomNow = () => document.querySelector('.image__zoom')?.textContent || ''
          const fitOn = () => [...document.querySelectorAll('.image__bar .btn')]
            .some(b => b.textContent === 'Fit' && b.classList.contains('btn--primary'))
          const fitted = zoomNow()
          if (!fitOn() || !(parseInt(fitted) < 100)) return fail('big-image-not-fitted', { fitted })
          const view = document.querySelector('.image__viewport')
          const key = async (k) => {
            view.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
            await sleep(200)
          }
          await key('1')
          if (zoomNow() !== '100%' || el.style.width !== '2000px' || fitOn()) return fail('1-is-not-actual-size', { zoom: zoomNow() })
          await key('-')
          const smaller = zoomNow()
          if (!(parseInt(smaller) < 100)) return fail('minus-did-not-zoom-out', { smaller })
          await key('0')
          if (zoomNow() !== fitted || !fitOn()) return fail('0-did-not-fit-again', { zoom: zoomNow(), fitted })
          shown += '; 2000 × 1500 opened at ' + fitted + ', 1 → 100%, − → ' + smaller + ', 0 → ' + zoomNow()
          return JSON.stringify({ ok: true, shown })
        })()`,
        true
      )) as string
    ) as { ok: boolean }

    const ok =
      info.ok &&
      (JSON.parse(off) as { ok: boolean }).ok &&
      hostBefore &&
      active.includes('scm') &&
      commands.some((c) => c.startsWith('scm:')) &&
      !active.includes('pdf') &&
      !active.includes('browser') &&
      refused &&
      (disabled ?? []).includes('scm') &&
      !host.active().includes('scm') &&
      shown.ok &&
      !imageActiveBefore &&
      host.active().includes('image')

    console.log(
      '[smoke:plugins]',
      JSON.stringify({
        ...info,
        ok,
        hostUnbuiltUntilAsked: hostBefore,
        mainActiveBeforeDisabling: active,
        disableInRenderer: JSON.parse(off),
        mainActiveAfterDisabling: host.active(),
        disabledPluginRefusedInMain: refused,
        disabledOnDisk: disabled,
        image: shown,
        imageMainHalfLoadedOnDemand: !imageActiveBefore && host.active().includes('image')
      })
    )
    app.exit(ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:plugins] threw:', err)
    app.exit(1)
  }
}

/**
 * A one-page PDF with a known line of text, written by hand.
 *
 * `printToPDF` looked like the obvious fixture and is not: with the default `printBackground:
 * false` the shell prints as an empty content stream, so the check passed a blank page to the
 * viewer and then asserted the page was not blank. Thirty lines of PDF are worth more than that —
 * the bytes are deterministic, the marker is ours, and the text layer has something specific to
 * find, which turns "a canvas appeared" into "the document was parsed, rendered AND made
 * selectable".
 *
 * The xref offsets have to be right: pdf.js can reconstruct a broken table, and a fixture that
 * quietly exercises the recovery path instead of the normal one is not the test anyone wanted.
 */
/**
 * A PNG of any size, in one colour: for the image viewer's checks, which need a picture bigger
 * than the pane and cannot count on the repo's own images — a packaged app has no build/ folder.
 */
function solidPng(width: number, height: number): Buffer {
  const crc = (bytes: Buffer): number => {
    let c = ~0
    for (const b of bytes) {
      c ^= b
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
    return ~c >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    body.copy(out, 4)
    out.writeUInt32BE(crc(body), 8 + data.length)
    return out
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8) // 8-bit truecolour, no interlace
  // Each row: filter byte 0, then RGB — the accent's indigo, so a screenshot shows it plainly.
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => [0x81, 0x8c, 0xf8]).flat())])
  const pixels = Buffer.concat(Array.from({ length: height }, () => row))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function minimalPdf(marker: string): Buffer {
  const content = `BT /F1 24 Tf 40 500 Td (${marker}) Tj ET\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R ' +
      '/Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ]

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, i) => {
    offsets.push(pdf.length)
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`
  })

  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

/**
 * The PDF plugin, end to end: bytes over `plugin:invoke`, pdf.js in a real worker, ink on a canvas
 * and a text layer you could select.
 *
 * What it cannot cover is a CJK document with a predefined Adobe CMap — writing one by hand means
 * embedding a CID font. That path is guarded instead by `pnpm perf:check` asserting the cmaps were
 * emitted into the packaged build, which is the way it actually breaks.
 */
const PDF_SMOKE_MARKER = 'RIGEE-PDF-SMOKE'

async function runPdfSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  try {
    const pdf = join(app.getPath('userData'), 'smoke.pdf')
    writeFileSync(pdf, minimalPdf(PDF_SMOKE_MARKER))
    console.log(`[smoke:pdf] fixture ${pdf} ${statSync(pdf).size} bytes`)

    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, plugins, newTerminalTab, getTerminal, paneKey } = window.__rigee
        const trail = []
        const st = () => store.getState()
        const fail = (stage, extra) =>
          JSON.stringify(Object.assign({ ok: false, stage, trail }, extra || {}))

        for (let i = 0; i < 60; i++) { if (st().ready) break; await sleep(250) }
        const scratch = st().workspaces.find(w => w.id === '__scratch__')
        if (!scratch) return fail('no-scratch')
        store.getState().setActiveWorkspace(scratch.id)

        const path = ${JSON.stringify(pdf)}
        const viewType = plugins.resolveViewType(path)
        trail.push('resolved ' + viewType)
        if (viewType !== 'pdf.preview') return fail('pdf-not-claimed')

        store.getState().openTab(scratch.id, {
          id: 'pdf-smoke-tab', kind: 'editor', title: 'smoke.pdf', pinned: false,
          filePath: path, repoId: null, readOnly: true, viewType
        })

        // A rendered page is a canvas with a real backing store. pdf.js fetches its worker, the
        // bytes come over plugin:invoke, and the first page paints; 20 s is generous for all of it.
        // Scoped to the page column: xterm renders onto canvases too, and once the row is split
        // below there is a terminal on screen whose canvas would answer every question here.
        const pageCanvases = () => [...document.querySelectorAll('.pdf__pages canvas')]
        let canvas = null
        for (let i = 0; i < 80; i++) {
          await sleep(250)
          canvas = pageCanvases().find(c => c.width > 0 && c.height > 0)
          if (canvas) break
        }
        if (!canvas) {
          const notice = (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 200)
          return fail('no-page-rendered', { notice })
        }
        trail.push('page canvas ' + canvas.width + 'x' + canvas.height)

        // Non-blank: printToPDF of the shell always puts something on page 1. Sampled over the
        // WHOLE canvas, not a band at the top — printToPDF applies a default page margin, so the
        // first couple of hundred rows are legitimately empty and a band there proves nothing.
        const ctx = canvas.getContext('2d')
        const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
        let ink = 0
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] < 250 || data[i + 1] < 250 || data[i + 2] < 250) ink++
        }
        trail.push('non-white pixels: ' + ink + ' of ' + (canvas.width * canvas.height))
        if (ink === 0) return fail('page-rendered-blank')

        // And the text layer, which is what makes the text selectable and searchable. Waited for
        // separately because it is built only after the page's canvas render resolves.
        let layerText = ''
        for (let i = 0; i < 40; i++) {
          const layer = document.querySelector('.textLayer')
          layerText = layer ? (layer.textContent || '') : ''
          if (layerText.includes(${JSON.stringify(PDF_SMOKE_MARKER)})) break
          await sleep(250)
        }
        trail.push('text layer: ' + JSON.stringify(layerText.slice(0, 60)))
        if (!layerText.includes(${JSON.stringify(PDF_SMOKE_MARKER)})) {
          return fail('text-layer-missing-the-marker')
        }

        const loaded = await plugins.activated()
        trail.push('plugins loaded: ' + loaded.join(','))
        if (!loaded.includes('pdf')) return fail('pdf-plugin-not-active')

        /*
         * And now the reason editor groups exist: a PDF and a terminal on screen AT THE SAME TIME.
         *
         * Every assertion above holds just as well for a viewer that is alone in the window, so
         * none of them would notice the re-layout killing it — a canvas that keeps its pixels but
         * is measured at zero width, a pdf.js worker torn down when the pane remounted in its new
         * column, a terminal whose pty never spawned because its group was never rendered. Each of
         * those looks like an empty half of the window and throws nothing.
         */
        const row = () => st().rowsByWorkspace[scratch.id]
        const strips = () => [...document.querySelectorAll('.tabstrip')]
        // Two titles: the button says "Split right" for anything that can exist twice and
        // "Move to a new group" for anything whose resources are keyed by tab id.
        const splitButton = () => {
          const strip = strips()[0]
          if (!strip) return null
          return [...strip.querySelectorAll('button')].find(b => {
            const title = (b.title || '').toLowerCase()
            return title.includes('split') || title.includes('new group')
          }) || null
        }
        if (!splitButton()) {
          const titles = strips()[0]
            ? [...strips()[0].querySelectorAll('button')].map(b => b.title).join(' | ')
            : '(no strip)'
          return fail('no-split-button', { titles })
        }
        splitButton().click()
        await sleep(800)
        trail.push('groups after the split: ' + row().groups.length)
        if (row().groups.length !== 2) return fail('split-made-no-second-group')
        if (document.querySelectorAll('.group').length !== 2) {
          return fail('groups-are-not-.group-elements')
        }

        // Into the OTHER column, by id rather than by whatever happens to be focused.
        const beside = row().groups[1].id
        const sideTerm = newTerminalTab()
        store.getState().openTab(scratch.id, sideTerm, beside)
        let handle = null
        for (let i = 0; i < 80; i++) {
          await sleep(250)
          handle = getTerminal(paneKey(sideTerm.id, sideTerm.activeLeafId))
          if (handle && handle.paneId) break
        }
        if (!handle || !handle.paneId) return fail('terminal-beside-the-pdf-never-got-a-pty')
        trail.push('terminal beside the pdf: pty ' + handle.paneId)

        /*
         * And it must actually RECEIVE. A pty id only proves main spawned a shell; the bytes come
         * back over a MessagePort established once per workspace, and two terminal tabs in two
         * groups both asking for one is precisely the case that used to close the live port and
         * drop whatever was in flight. Typing into the second group and waiting for the echo is
         * the only assertion that covers the transport end to end.
         */
        handle.term.input('echo SPLIT-PTY-$((7*6))' + String.fromCharCode(13), true)
        const read = () => {
          const b = handle.term.buffer.active
          let out = ''
          for (let i = 0; i < b.length; i++) out += (b.getLine(i)?.translateToString(true) ?? '')
          return out
        }
        let echoed = false
        for (let i = 0; i < 60; i++) {
          await sleep(250)
          if (read().includes('SPLIT-PTY-42')) { echoed = true; break }
        }
        trail.push('terminal in the second group echoed: ' + echoed)
        if (!echoed) return fail('terminal-in-the-second-group-never-echoed')

        // The viewer re-renders at its new width, so both the size and the ink are read again
        // rather than trusted from before the split.
        let sideBySide = null
        for (let i = 0; i < 80; i++) {
          await sleep(250)
          const c = pageCanvases().find(x => x.width > 0 && x.height > 0)
          if (!c) continue
          const rect = c.getBoundingClientRect()
          if (rect.width < 1 || rect.height < 1) continue
          const px = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
          let marks = 0
          for (let p = 0; p < px.length; p += 4) {
            if (px[p] < 250 || px[p + 1] < 250 || px[p + 2] < 250) marks++
          }
          if (marks > 0) { sideBySide = { w: c.width, h: c.height, css: Math.round(rect.width), ink: marks }; break }
        }
        if (!sideBySide) return fail('pdf-went-blank-when-the-row-was-split')
        trail.push('pdf after the split: ' + sideBySide.w + 'x' + sideBySide.h +
          ' (' + sideBySide.css + 'px wide on screen), ink ' + sideBySide.ink)

        // Both halves alive at once is the claim; the DOM is where it is either true or not.
        if (!document.querySelector('.term__pane')) return fail('no-terminal-pane-on-screen')
        if (!document.querySelector('.textLayer')) return fail('pdf-pane-left-the-screen')

        /*
         * And geometrically side by side, which none of the above would notice.
         *
         * The page canvas is sized from the zoom level, not from the group, so it measures 731px
         * whether its column is 700px or 2px wide — a row that collapsed one group to nothing
         * would satisfy every assertion up to here and show the user half a window.
         */
        const boxes = [...document.querySelectorAll('.group')].map(g => g.getBoundingClientRect())
        trail.push('group boxes: ' + boxes.map(b => Math.round(b.left) + '..' + Math.round(b.right)).join(' '))
        if (boxes.length !== 2) return fail('expected-two-group-boxes')
        if (boxes[0].width < 80 || boxes[1].width < 80) {
          return fail('a-group-was-squeezed-to-nothing', { widths: boxes.map(b => Math.round(b.width)) })
        }
        if (boxes[1].left < boxes[0].right - 2) return fail('groups-overlap-instead-of-sitting-side-by-side')

        return JSON.stringify({ ok: true, trail, sideBySide })
      })()`,
      true
    )) as string
    const info = JSON.parse(result) as { ok: boolean; trail?: string[] }

    // A viewer is a visual thing and the assertions above are all numeric. Setting RIGEE_SHOT
    // leaves a PNG of what was actually on screen, which is the difference between "a canvas had
    // ink in it" and "this looks like a PDF reader".
    if (process.env.RIGEE_SHOT) {
      writeFileSync(process.env.RIGEE_SHOT, (await wc.capturePage()).toPNG())
      console.log(`[smoke:pdf] shot ${process.env.RIGEE_SHOT}`)
    }

    const commands = pluginHost?.commands() ?? []
    const ok = info.ok && commands.includes('pdf:read')
    console.log('[smoke:pdf]', JSON.stringify({ ...info, ok, commands }))
    app.exit(ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke:pdf] threw:', err)
    app.exit(1)
  }
}

/**
 * Headless check that the renderer actually mounted, for `pnpm smoke` and CI. Reports what the
 * shell rendered and exits non-zero if React never produced any DOM.
 */
async function runSmokeTest(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  try {
    // Give React a beat to mount after did-finish-load.
    await new Promise((r) => setTimeout(r, 1500))
    const report = (await wc.executeJavaScript(
      `(async () => {
        const root = document.getElementById('root')
        const bridge = typeof window.rigee === 'object' && window.rigee !== null
        // Goes through the real preload bridge and the real IPC handler, so this also proves
        // PATH recovery worked: a packaged app launched from Finder starts with a PATH that
        // cannot see Homebrew.
        let platform = null
        try { platform = await window.rigee.invoke('app:getPlatformInfo') } catch (e) {
          platform = { error: String(e) }
        }
        return JSON.stringify({
          bridge,
          bridgeKeys: bridge ? Object.keys(window.rigee) : [],
          rootChildren: root ? root.children.length : -1,
          elements: document.querySelectorAll('*').length,
          platform,
          text: (document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 120)
        })
      })()`,
      true
    )) as string
    console.log('[smoke]', report, `shellFocused=${wc.isFocused()}`)
    const parsed = JSON.parse(report) as {
      bridge: boolean
      rootChildren: number
      platform: { shell?: string } | null
    }
    const ok = parsed.bridge && parsed.rootChildren > 0 && typeof parsed.platform?.shell === 'string'
    app.exit(ok ? 0 : 1)
  } catch (err) {
    console.error('[smoke] failed:', err)
    app.exit(1)
  }
}

/**
 * End-to-end check of the terminal: open a tab, type into it through the real MessagePort path,
 * and assert the shell echoed the result back. Covers everything a human would exercise —
 * tmux attach, window creation, the byte transport in both directions, and xterm rendering.
 */
async function runTerminalSmoke(): Promise<void> {
  const wc = shellWc()
  if (!wc) { app.exit(1); return }
  const log = (...a: unknown[]): void => console.log('[smoke:terminal]', ...a)
  try {
    const result = (await wc.executeJavaScript(
      `(async () => {
        const sleep = (ms) => new Promise(r => setTimeout(r, ms))
        const { store, getTerminal, paneKey, newTerminalTab } = window.__rigee
        const trail = []

        // The shell boots asynchronously (state load + platform probe) after did-finish-load.
        let scratch = null
        for (let i = 0; i < 60; i++) {
          scratch = store.getState().workspaces.find(w => w.id === '__scratch__')
          if (scratch && store.getState().ready) break
          await sleep(250)
        }
        if (!scratch) return JSON.stringify({ ok: false, stage: 'no-scratch-workspace', trail })
        store.getState().setActiveWorkspace(scratch.id)

        const tab = newTerminalTab()
        store.getState().openTab(scratch.id, tab)
        const leafId = tab.activeLeafId
        trail.push('tab opened')

        // Wait for the pty to be spawned and bound to the xterm instance.
        let handle = null
        for (let i = 0; i < 120; i++) {
          await sleep(250)
          handle = getTerminal(paneKey(tab.id, leafId))
          if (handle && handle.paneId) break
        }
        if (!handle) return JSON.stringify({ ok: false, stage: 'no-xterm-instance', trail })
        if (!handle.paneId) return JSON.stringify({ ok: false, stage: 'pty-never-bound', trail })
        trail.push('pty ' + handle.paneId)

        // Switching away unmounts this xterm element while the process keeps running. Switching
        // back must force a full repaint even when fit() finds the same rows and columns; otherwise
        // a WebGL canvas populated while detached can look incomplete until the window is resized.
        let refreshes = 0
        const realRefresh = handle.term.refresh.bind(handle.term)
        handle.term.refresh = (start, end) => { refreshes++; realRefresh(start, end) }
        const other = newTerminalTab()
        store.getState().openTab(scratch.id, other)
        await sleep(100)
        store.getState().setActiveTab(scratch.id, tab.id)
        for (let i = 0; i < 40 && (!handle.element.isConnected || refreshes === 0); i++) {
          await sleep(100)
        }
        if (!handle.element.isConnected) return JSON.stringify({ ok: false, stage: 'terminal-not-reattached', trail })
        if (refreshes === 0) return JSON.stringify({ ok: false, stage: 'terminal-not-repainted', trail })
        trail.push('terminal repaint after tab return: ' + refreshes + 'x')

        const symbol = String.fromCodePoint(0xe5fa)
        await document.fonts.load("14px 'Symbols Nerd Font Mono'", symbol)
        const symbolFontLoaded = document.fonts.check("14px 'Symbols Nerd Font Mono'", symbol)
        trail.push('symbol font loaded: ' + symbolFontLoaded)
        if (!symbolFontLoaded) return JSON.stringify({ ok: false, stage: 'symbol-font-not-loaded', trail })

        const read = () => {
          const b = handle.term.buffer.active
          let out = ''
          for (let i = 0; i < b.length; i++) out += (b.getLine(i)?.translateToString(true) ?? '') + String.fromCharCode(10)
          return out
        }

        await sleep(900)
        trail.push('output before typing: ' + read().trim().length + ' chars')


        const active = document.activeElement
        const focused = !!(active && handle.element.contains(active))
        trail.push('focus inside terminal: ' + focused + ' (' + (active ? active.tagName.toLowerCase() : 'none') + ')')

        let onDataFired = 0
        const probe = handle.term.onData(() => { onDataFired++ })
        handle.term.input('echo RIGEE-E2E-$((6*7))' + String.fromCharCode(13), true)
        probe.dispose()
        trail.push('onData fired ' + onDataFired + 'x')
        if (onDataFired !== 1) return JSON.stringify({ ok: false, stage: 'onData-not-1', trail })

        for (let i = 0; i < 40; i++) {
          await sleep(250)
          if (read().includes('RIGEE-E2E-42')) {
            return JSON.stringify({ ok: true, stage: 'echoed', trail })
          }
        }
        return JSON.stringify({
          ok: false, stage: 'no-echo', trail, tail: read().trim().slice(-300)
        })
      })()`,
      true
    )) as string
    log(result)
    app.exit(JSON.parse(result).ok ? 0 : 1)
  } catch (err) {
    log('threw:', err)
    app.exit(1)
  }
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

/**
 * Carry the old app's data across, once, after the rename from onestop to rigee.
 *
 * Electron derives `userData` from the app's name, so renaming moved it from
 * `<appData>/onestop` to `<appData>/rigee` — and everything the user had went quiet at the same
 * moment: every workspace, the tabs and splits in each, the key bindings, which plugins they had
 * switched off, and every site they were signed into in a browser tab. Nothing was deleted, which
 * somehow makes it worse: the data is right there and the app cannot see it.
 *
 * Only two things are worth carrying. `workspaces.json` is the document; `Partitions/` holds the
 * browser plugin's cookies and storage, and its directory is named after the partition string, so
 * it has to be renamed in step with it or every tab is signed out anyway. Everything else in the
 * old directory is Chromium cache that is cheaper to rebuild than to copy.
 *
 * Runs once and never again: the guard is the presence of OUR document, so a user who deletes
 * their workspaces on purpose does not find them restored on the next launch. The old directory is
 * left alone — an app that deletes the previous version's data on upgrade has no way back if this
 * goes wrong.
 */
function adoptLegacyUserData(): void {
  // Smoke modes run against a throwaway directory and must not inherit anybody's real state.
  if (process.env.RIGEE_SMOKE) return

  try {
    const dir = app.getPath('userData')
    if (existsSync(join(dir, 'workspaces.json'))) return

    const legacy = join(dir, '..', 'onestop')
    if (!existsSync(join(legacy, 'workspaces.json'))) return

    mkdirSync(dir, { recursive: true })
    cpSync(join(legacy, 'workspaces.json'), join(dir, 'workspaces.json'))

    const partitions = join(legacy, 'Partitions')
    if (existsSync(partitions)) {
      cpSync(partitions, join(dir, 'Partitions'), { recursive: true })
      // The partition string went from `persist:onestop-browser` to `persist:rigee-browser`, and
      // Chromium looks the storage up by that name. Without the rename the cookies would be
      // copied and then ignored.
      const was = join(dir, 'Partitions', 'onestop-browser')
      const now = join(dir, 'Partitions', 'rigee-browser')
      if (existsSync(was) && !existsSync(now)) renameSync(was, now)
    }
    console.log(`[migrate] adopted the previous app's data from ${legacy}`)
  } catch (err) {
    // Never fatal. Starting with an empty workspace list is a bad morning; refusing to start is
    // worse, and the old directory is still there to copy by hand.
    console.error('[migrate] could not adopt the previous data directory:', err)
  }
}

/**
 * Before `app.whenReady`, because Electron requires it: a privileged scheme cannot be declared
 * once the protocol registry is up. And in ONE call, because Electron allows exactly one — the
 * plugin scheme and the media scheme are declared together or one of them is not declared at all.
 *
 * Costs nothing — it registers names, it does not read anything from disk.
 */
protocol.registerSchemesAsPrivileged([pluginScheme, mediaScheme])

app.whenReady().then(() => {
  mark('app ready')
  adoptLegacyUserData()
  // Trust before the scan, and both before the window: the renderer asks for the plugin registry
  // as part of `state:load`, and a manifest arriving after the activity bar has rendered would
  // make a third-party panel's icon appear a moment late, which reads as a glitch. One readdir
  // and a hash per installed plugin; with no plugins directory — the normal case — one failed
  // stat.
  initTrustStore(join(app.getPath('userData'), 'plugin-trust.json'))
  initSourcesStore(join(app.getPath('userData'), 'plugin-sources.json'))
  // The list of plugins on GitHub: read now, fetched by itself later. See plugins/catalog.ts.
  initCatalog({
    file: join(app.getPath('userData'), 'plugin-catalog.json'),
    notify: (catalog) => emit(shellWc(), 'plugins:catalog', catalog),
    mayFetch: () => !process.env.RIGEE_SMOKE || !!process.env.RIGEE_GITHUB_API,
    timing: smokeCatalogTiming()
  })
  const scan = scanDiskPlugins(join(app.getPath('userData'), 'plugins'), {
    reserved: reservedPluginIds(),
    appVersion: app.getVersion()
  })
  // What a smoke mode planted is approved as the user would approve it, so the mode starts from a
  // plugin that is installed and trusted — the state it means to test from.
  for (const id of smokePlugins.planted) {
    const refused = scan.rejected.find((r) => r.id === id)
    const approved = refused ? { ok: false, reason: refused.reason } : approvePlugin(id)
    if (!approved.ok) smokePlugins.problem ??= `the planted ${id} plugin was refused: ${approved.reason}`
  }
  if (scan.found > 0) mark(`disk plugins scanned (${scan.found})`)
  registerPluginProtocol()
  registerMediaProtocol()
  // Kick off PATH recovery immediately but do not block first paint on it; the handlers that
  // actually need a resolved PATH await the same promise.
  void ensureShellPath().then(() => mark('shell PATH resolved'))
  registerHandlers()
  registerUnsavedHandlers()
  applyLocale()
  installMenu()
  forwardShortcuts(shellWc, (action) => emit(shellWc(), 'shortcuts:run', { action }))
  createWindow()
  app.on('activate', () => { if (!window) createWindow() })
})

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })

/**
 * Teardown, once, with the quit held open until it finishes.
 *
 * `before-quit` is synchronous and plugin teardown is not, so this used to start disposal and let
 * the process leave without it — which is not merely untidy. The source control plugin's
 * filesystem watchers are native: releasing one schedules work on @parcel/watcher's own thread
 * that completes through a napi callback, and if the environment is already being torn down when
 * that callback lands, napi aborts the process. A plain Cmd+Q on the packaged app produced
 *
 *     watcher.node … PromiseRunner::onWorkComplete → napi_fatal_error → abort()
 *
 * i.e. a SIGABRT crash report for an app that had quit cleanly from the user's point of view. So
 * the quit is cancelled once, teardown is awaited, and then it is re-issued for real.
 *
 * The timeout is the safety valve: a wedged unsubscribe must never turn "quit" into "hang". Two
 * seconds is ~100x what disposal measures at, so reaching it means something is genuinely stuck
 * and leaving is the better failure.
 */
const QUIT_TEARDOWN_TIMEOUT_MS = 2000
let quitting: Promise<void> | null = null

app.on('before-quit', (event) => {
  // The second pass, after teardown re-issues the quit. Let it through.
  if (quitting) return
  event.preventDefault()

  // Unsaved edits are asked about BEFORE anything is torn down: a Cancel has to find every shell
  // and plugin still running, and the page's own objection would arrive after they were gone.
  if (hasUnsavedChanges()) {
    void confirmUnsaved(window, shellWc(), true).then((go) => { if (go) app.quit() })
    return
  }

  quitting = (async () => {
    // Synchronous, and first: killing the ptys stops anything still writing to a pipe we are
    // about to close, and it cannot throw its way out of the teardown below.
    ptys?.disposeAll()
    const host = pluginHost
    if (!host) return
    await Promise.race([
      host.dispose().catch((err: unknown) => {
        console.error('[quit] plugin teardown failed:', err)
      }),
      new Promise<void>((resolve) => setTimeout(resolve, QUIT_TEARDOWN_TIMEOUT_MS).unref?.())
    ])
  })().finally(() => { app.quit() })
})

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerHandlers(): void {
  // --- app ---------------------------------------------------------------
  handle('app:getVersions', () => ({ ...process.versions }))

  handle('app:getPlatformInfo', async () => {
    await ensureShellPath()
    return {
      platform: process.platform,
      shell:
        process.platform === 'win32'
          ? (process.env.COMSPEC ?? 'powershell.exe')
          : (process.env.SHELL ?? '/bin/bash'),
      homeDir: homedir(),
      languages: systemLanguages()
    }
  })

  handle('window:toggleFullScreen', () => {
    if (window && !window.isDestroyed()) window.setFullScreen(!window.isFullScreen())
  })

  // --- persistence -------------------------------------------------------
  handle('state:load', () => loadState())
  handle('state:saveWorkspaces', ({ workspaces, activeWorkspaceId }) => {
    saveWorkspaces(workspaces, activeWorkspaceId)
  })
  handle('state:saveAllUi', ({ ui }) => {
    if (process.env.RIGEE_SMOKE) {
      const shape = Object.values(ui)
        .map((u) => u.groups.map((g) => g.tabs.length).join('/'))
        .join(',')
      console.log(`[persist] saveAllUi keys=${Object.keys(ui).join(',')} groups=${shape}`)
    }
    saveAllUi(ui)
  })
  handle('state:saveKeybindings', ({ keybindings }) => { saveKeybindings(keybindings) })
  handle('state:saveSettings', ({ settings }) => {
    saveSettings(settings)
    // The renderer has already switched; the menu is main's to redraw.
    if (applyLocale()) installMenu()
  })
  handle('plugins:list', () =>
    installedPlugins().map((p) => ({ ...p, rendererUrl: rendererEntryUrl(p.manifest.id) }))
  )

  handle('plugins:setTrust', async ({ id, trusted }) => {
    if (!trusted) {
      revokePlugin(id)
      // Stop it NOW rather than at the next launch. Its fiber owns whatever it installed — a
      // watcher, a listener, a child process — and "revoked" has to mean those are gone.
      await pluginHost?.deactivate(id)
      return { ok: true }
    }
    const result = approvePlugin(id)
    return result
  })

  handle('plugins:catalog', () => catalogForView())
  handle('plugins:refreshCatalog', () => refreshCatalog())
  handle('plugins:install', ({ owner, repo }) => installFromGitHub(owner, repo, installDeps()))
  handle('plugins:uninstall', ({ id }) => uninstallPlugin(id, installDeps()))
  handle('plugins:checkUpdates', () => checkForUpdates())

  handle('state:setDisabledPlugins', async ({ disabled }) => {
    saveDisabledPlugins(disabled)
    // Only if the host exists. Building it here to tell it that nothing is running would be an
    // odd way to honour a request to stop things.
    await pluginHost?.setDisabled(disabled)
  })

  // --- menus -------------------------------------------------------------
  handle('menu:popup', ({ items }) => (window ? popupContextMenu(window, items) : null))

  // --- workspaces --------------------------------------------------------
  handle('workspace:pickFolder', async (args) => {
    // `smoke:workspacefiles` answers for the user: a folder picker cannot be driven from a script.
    const scripted = process.env.RIGEE_SMOKE ? process.env.RIGEE_SMOKE_PICK_FOLDER : undefined
    if (scripted) return scripted
    if (!window) return null
    const res = await dialog.showOpenDialog(window, {
      properties: ['openDirectory', 'createDirectory'],
      message: args?.message ?? t('Add a folder to this workspace'),
      ...(args?.defaultPath ? { defaultPath: resolveWorkspaceFilesDir(args.defaultPath, homedir()) ?? undefined } : {})
    })
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]!
  })

  handle('workspace:probeFolder', async (path) => {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: path })
      return { isGitRepo: true, repoRoot: stdout.trim() }
    } catch {
      return { isGitRepo: false, repoRoot: null }
    }
  })

  handle('workspace:pickWorkspaceFile', async () => {
    if (!window) return null
    // Starting where saved workspaces are kept, when there is such a place.
    const filed = resolveWorkspaceFilesDir(appSettings().workspaceFilesDir, homedir())
    const res = await dialog.showOpenDialog(window, {
      properties: ['openFile'],
      filters: [{ name: t('Workspace'), extensions: ['code-workspace'] }],
      message: t('Open a workspace file'),
      ...(filed ? { defaultPath: filed } : {})
    })
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]!
  })

  handle('workspace:readWorkspaceFile', async (path) => {
    const parsed = parseWorkspaceFile(readFileSync(path, 'utf8'), path)
    // Probing is per folder and each one is a git spawn, so do them together rather than in
    // series: a workspace file with a dozen repos is the case this exists for.
    const folders = await Promise.all(
      parsed.folders.map(async (f) => {
        let isGitRepo = false
        let repoRoot: string | null = null
        try {
          const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], { cwd: f.path })
          isGitRepo = true
          repoRoot = stdout.trim()
        } catch { /* not a repo, or the folder is missing; it still shows in the explorer */ }
        return { path: f.path, name: f.name ?? basename(f.path), isGitRepo, repoRoot }
      })
    )
    return { name: parsed.name, folders }
  })

  handle('workspace:saveWorkspaceFile', async ({ name, folders, location, current }) => {
    if (!window) return null
    let target: string
    if (location === 'named') {
      // Checked here whatever the sidebar said: the name becomes two path segments, and one that
      // could climb out of the folder the user chose must never reach the filesystem.
      const problem = workspaceNameProblem(name)
      if (problem) throw new Error(problem)
      const dir = resolveWorkspaceFilesDir(appSettings().workspaceFilesDir, homedir())
      if (!dir) throw new Error(t('Choose a folder for workspace files in Settings first.'))
      target = namedWorkspaceFile(dir, name, sep)
      // Another workspace's file of the same name is asked about, as a save dialog would ask. This
      // workspace's own file is simply the save the user asked for.
      const ours = !!current && resolve(current) === target
      if (existsSync(target) && !ours && !(await confirmReplace(window, target))) return null
      mkdirSync(dirname(target), { recursive: true })
    } else {
      const res = await dialog.showSaveDialog(window, {
        defaultPath: current ?? `${name}${WORKSPACE_FILE_EXTENSION}`,
        filters: [{ name: t('Workspace'), extensions: ['code-workspace'] }],
        message: t('Save workspace as')
      })
      if (res.canceled || !res.filePath) return null
      target = res.filePath
    }
    writeFileSync(target, serializeWorkspaceFile(folders, target), 'utf8')
    return target
  })

  handle('workspace:addFoldersToFile', ({ file, folders }) => {
    editWorkspaceFile(file, (text) => addFoldersToWorkspaceFile(text, file, folders))
  })

  handle('workspace:removeFoldersFromFile', ({ file, paths }) => {
    editWorkspaceFile(file, (text) => removeFoldersFromWorkspaceFile(text, file, paths))
  })

  handle('workspace:renameWorkspaceFile', ({ file, name, keep, unsaved, apply }) => {
    // Checked here whatever the rename form said: the name becomes a path segment, and one that
    // could climb out of its folder must never reach the filesystem.
    const problem = workspaceNameProblem(name)
    if (problem) throw new Error(problem)
    if (!file.toLowerCase().endsWith(WORKSPACE_FILE_EXTENSION)) throw new Error(t('{name} is not a workspace file', { name: basename(file) }))
    const from = resolve(file)
    const filesDir = resolveWorkspaceFilesDir(appSettings().workspaceFilesDir, homedir())
    const plan = renamedWorkspaceFile(from, name, filesDir, keep.map((path) => resolve(path)))
    // In two steps: the file renamed where it is, then the folder it is in, if that goes too. The
    // same name changes neither.
    const inPlace = join(dirname(from), basename(plan.file))
    if (inPlace === from) return { file: from, moves: [] }
    try {
      lstatSync(from)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new Error(t('{name} is no longer in {folder}', { name: basename(from), folder: dirname(from) }))
      }
      throw err
    }
    // What moved, for tabs to follow: the file to where it ends up, then the rest of its folder.
    const moves = [{ from, to: plan.file }, ...(plan.folder ? [plan.folder] : [])]
    const held = unsaved.map((path) => resolve(path)).find((path) => moves.some((m) => path === m.from || path.startsWith(m.from + sep)))
    if (held) throw new Error(t('{name} has unsaved changes. Save or undo them first.', { name: basename(held) }))
    refuseTaken(from, inPlace, t('A workspace file called “{name}” is already in {folder}.', { name: basename(inPlace), folder: dirname(from) }))
    if (plan.folder) {
      refuseTaken(plan.folder.from, plan.folder.to, t('A folder called “{name}” is already in {folder}.', { name, folder: dirname(plan.folder.to) }))
    }
    if (!apply) return { file: plan.file, moves }

    try {
      renameSync(from, inPlace)
    } catch (err) {
      throw new Error(t('{name} could not be renamed: {reason}', { name: basename(from), reason: renameReason(err) }))
    }
    if (plan.folder) {
      try {
        renameSync(plan.folder.from, plan.folder.to)
      } catch (err) {
        // Put back, rather than leave a file renamed in a folder that was not: they go together.
        try { renameSync(inPlace, from) } catch { /* then it stays renamed; the reason below still stands */ }
        throw new Error(t('{name} could not be renamed: {reason}', { name: basename(plan.folder.from), reason: renameReason(err) }))
      }
    }
    return { file: plan.file, moves }
  })

  // --- clipboard ---------------------------------------------------------
  handle('clipboard:write', ({ text }) => clipboard.writeText(text))
  // `clipboard.selection` is Electron 44's PRIMARY selection, and exists on Linux only.
  handle('clipboard:read', async (args) =>
    args?.selection ? ((await clipboard.selection?.readText()) ?? '') : clipboard.readText()
  )

  // --- filesystem --------------------------------------------------------
  handle('fs:list', (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true })
    const out: FileStat[] = []
    for (const e of entries) {
      const path = join(dir, e.name)
      let isDir = e.isDirectory()
      if (e.isSymbolicLink()) {
        try { isDir = statSync(path).isDirectory() } catch { continue } // dangling symlink
      }
      out.push({ path, name: e.name, isDir, ignored: false })
    }
    // Directories first, then case-insensitive by name — the ordering every file tree uses.
    out.sort((a, b) =>
      a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    )
    return out
  })

  handle('fs:readFile', (path) => {
    const size = statSync(path).size
    if (size > MAX_EDITABLE_BYTES) {
      return { content: '', truncated: true, tooLarge: true }
    }
    const bytes = readFileSync(path)
    // Read as UTF-8 regardless, but say so when it is not: a GBK file decoded as UTF-8 is full of
    // replacement characters, and saving that back would destroy every one of them. The editor
    // opens such a file read-only.
    return { content: bytes.toString('utf8'), truncated: false, tooLarge: false, notUtf8: !isUtf8(bytes) }
  })

  handle('fs:writeFile', ({ path, content }) => { writeFileSync(path, content, 'utf8') })

  registerTerminalHandlers()
  registerPluginHandlers()
}

/**
 * Change a `.code-workspace` file in place, writing only when `edit` changed its text. Only a file
 * that is a workspace file by name, and by content — `edit` throws for one that is not.
 */
function editWorkspaceFile(file: string, edit: (text: string) => string): void {
  if (!file.toLowerCase().endsWith(WORKSPACE_FILE_EXTENSION)) throw new Error(t('{name} is not a workspace file', { name: basename(file) }))
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (err) {
    // The likely way for this to fail: the file was moved or deleted since the workspace was saved.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(t('{name} is no longer in {folder}', { name: basename(file), folder: dirname(file) }))
    }
    throw err
  }
  const next = edit(text)
  // In place rather than tmp-and-rename, as saving one is: a workspace file kept as a symlink stays one.
  if (next !== text) writeFileSync(file, next, 'utf8')
}

/**
 * Refuse to rename onto something already there — `rename` would replace a file without a word —
 * unless it is this same entry in another case, which is how renaming `Foo` to `foo` looks on the
 * disks that ignore case, the default on macOS and Windows.
 */
function refuseTaken(path: string, target: string, taken: string): void {
  const there = lstatSync(target, { throwIfNoEntry: false })
  if (!there) return
  const here = lstatSync(path)
  const recased = there.ino === here.ino && there.dev === here.dev && target.toLowerCase() === path.toLowerCase()
  if (!recased) throw new Error(taken)
}

/** Why a rename failed, in words: the system's reason without the syscall and the paths. */
function renameReason(err: unknown): string {
  switch ((err as NodeJS.ErrnoException | null)?.code) {
    case 'EACCES':
    case 'EPERM':
      return t('permission denied.')
    case 'EBUSY':
      return t('it is in use by another program.')
    case 'EROFS':
      return t('the disk is read-only.')
    case 'ENAMETOOLONG':
      return t('the name is too long.')
    default:
      return err instanceof Error ? err.message : String(err)
  }
}

/** The question a save dialog asks before it overwrites a file, for a save that has no dialog. */
async function confirmReplace(win: BrowserWindow, file: string): Promise<boolean> {
  // `smoke:workspacefiles` answers for the user: the question must never appear during a test.
  const scripted = process.env.RIGEE_SMOKE ? process.env.RIGEE_SMOKE_REPLACE_ANSWER : undefined
  if (scripted === 'replace' || scripted === 'cancel') return scripted === 'replace'
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [t('Replace'), t('Cancel')],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
    message: t('“{name}” already exists. Do you want to replace it?', { name: basename(file) }),
    detail: t('A workspace file with the same name is already in {folder}. Replacing it overwrites the folders it lists.', {
      folder: dirname(file)
    })
  })
  return response === 0
}

function registerTerminalHandlers(): void {
  const mgr = (): PtyManager => {
    if (!ptys) throw new Error('window not ready')
    return ptys
  }

  handle('terminal:spawn', async ({ workspaceId, cwd, cwdFrom, lastCwd, cols, rows }) => {
    // A packaged app starts with a minimal PATH, so the shell must be findable before we spawn.
    await ensureShellPath()
    return mgr().spawn({ workspaceId, cwd, cwdFrom, lastCwd, cols, rows })
  })
  handle('terminal:resize', ({ paneId, cols, rows }) => { mgr().resize(paneId, cols, rows) })
  handle('terminal:kill', ({ paneId }) => { mgr().kill(paneId) })
  handle('terminal:cwd', ({ paneId }) => mgr().cwdOf(paneId))
  handle('terminal:running', ({ paneIds }) => mgr().running(paneIds))

  handle('dialog:closeRunning', async ({ processes, tabs }) => {
    // `smoke:tabs` answers for the user, the way `smoke:editing` answers the unsaved-changes dialog.
    const scripted = process.env.RIGEE_SMOKE ? process.env.RIGEE_SMOKE_RUNNING_ANSWER : undefined
    if (scripted === 'close' || scripted === 'cancel') return scripted === 'close'
    const one = processes.length === 1
    const programs = [...new Set(processes)].join(', ')
    const options = {
      type: 'warning' as const,
      buttons: [t('Close'), t('Cancel')],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
      message: one
        ? t('“{program}” is still running', { program: processes[0]! })
        : t('{n} programs are still running', { n: processes.length }),
      detail:
        tabs === 1
          ? one
            ? t('Closing the tab will stop it.')
            : t('Closing the tab will stop them: {programs}.', { programs })
          : one
            ? t('Closing these {n} tabs will stop it.', { n: tabs })
            : t('Closing these {n} tabs will stop them: {programs}.', { n: tabs, programs })
    }
    const { response } = window ? await dialog.showMessageBox(window, options) : await dialog.showMessageBox(options)
    return response === 0
  })
  handle('terminal:requestPort', ({ workspaceId }) => { mgr().establishPort(workspaceId) })
  handle('terminal:disconnect', ({ workspaceId }) => { mgr().disconnect(workspaceId) })
}

/**
 * One handler for every plugin, on one channel.
 *
 * Source control and the browser each had a block of their own here. They are plugins now: their
 * commands are registered by their own main halves, dispatched through the command registry, and
 * authorised there — an unregistered command is rejected rather than reaching anything.
 */
function registerPluginHandlers(): void {
  handle('plugin:invoke', async ({ command, payload }) => {
    const host = await plugins()
    try {
      return await host.invoke(command, payload)
    } catch (err) {
      // Name the command, not the channel. `handle` prefixes whatever escapes with the channel it
      // arrived on, which was useful when every feature had one of its own and says nothing now
      // that all twenty-two of them are `plugin:invoke` — a reader would see "plugin:invoke: ENOENT"
      // with no way to tell whether git, the browser or the PDF reader produced it.
      throw new Error(`${command}: ${err instanceof Error ? err.message : String(err)}`)
    }
  })
}
