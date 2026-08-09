const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const { WebSocketServer } = require('ws');
const TDBridge = require('../bridge/td-bridge');

// node-pty is native; if the rebuild didn't take, the terminal degrades to a
// clear error instead of crashing the app.
let pty = null;
try { pty = require('node-pty'); } catch (e) { console.error('node-pty unavailable:', e.message); }

// The DSL runtime evaluates in the main process (Node) so the renderer never
// needs 'unsafe-eval' in its CSP.
let dsl = null;
try { dsl = require('../renderer/dsl.js'); } catch (e) { console.error('dsl load failed:', e.message); }

const PROJECT_ROOT = path.join(__dirname, '../..');
const MCP_SERVER = path.join(PROJECT_ROOT, 'tools', 'td-mcp-server.js');

// Find the claude CLI across the usual install locations.
function resolveClaude() {
  const home = process.env.HOME || '';
  const cands = [
    path.join(home, '.local/bin/claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(home, '.claude/local/claude'),
  ];
  for (const c of cands) { try { if (fs.existsSync(c)) return c; } catch (_) {} }
  return 'claude'; // fall back to PATH
}

// Write a project-local .mcp.json so `claude` auto-loads our live-patch tools.
function writeMcpConfig({ host, port, network }) {
  const cfg = {
    mcpServers: {
      'td-node-ide': {
        command: process.execPath,               // Electron binary…
        args: [MCP_SERVER],
        env: {
          ELECTRON_RUN_AS_NODE: '1',             // …run as plain Node
          TD_HOST: String(host || '127.0.0.1'),
          TD_PORT: String(port || 9980),
          TD_NETWORK: String(network || '/project1'),
          TD_NOTIFY_PORT: notifyPort ? String(notifyPort) : '',
        },
      },
    },
  };
  fs.writeFileSync(path.join(PROJECT_ROOT, '.mcp.json'), JSON.stringify(cfg, null, 2));
}

// The bridge is the seam between this custom editor and the TouchDesigner
// engine. Right now it is a stub that logs/echoes; swap its internals for a
// real transport (WebServer DAT, OSC, or the tdArtnet/TCP DATs) later.
const bridge = new TDBridge();

let mainWindow = null;

// Native application menu — File actions (New / Open / Save) live here, and the
// standard Edit menu keeps Monaco copy/paste/undo working.
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const send = (action) => () => { if (mainWindow) mainWindow.webContents.send('menu:action', action); };
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'New', accelerator: 'CmdOrCtrl+N', click: send('new') },
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: send('open') },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: send('save') },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
        { type: 'separator' },
        { label: 'Pull from TD', click: send('pull') },
        { label: 'Apply + Prune', accelerator: 'CmdOrCtrl+Shift+Return', click: send('prune') },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Fit to Graph', accelerator: 'CmdOrCtrl+0', click: send('fit') },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' },
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// Local notify channel: the Claude-spawned MCP server pings this after each
// mutating tool call, so the editor can auto-refresh from TD. Bound to
// localhost on an ephemeral port; the port is handed to the MCP server via env.
let notifyServer = null, notifyPort = null;
function startNotifyServer() {
  return new Promise((resolve) => {
    notifyServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    notifyServer.on('listening', () => { notifyPort = notifyServer.address().port; resolve(notifyPort); });
    notifyServer.on('connection', (sock) => {
      sock.on('message', (buf) => {
        let m; try { m = JSON.parse(buf.toString()); } catch { return; }
        if (mainWindow) mainWindow.webContents.send('td:event', { kind: 'external-change', source: 'claude', ...m });
      });
    });
    notifyServer.on('error', () => resolve(null));
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    backgroundColor: '#1b1b1f',
    titleBarStyle: 'hiddenInset',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));

  // Forward engine events (status, cook results) to the renderer.
  bridge.on('status', (status) => {
    if (mainWindow) mainWindow.webContents.send('td:status', status);
  });
  bridge.on('event', (evt) => {
    if (mainWindow) mainWindow.webContents.send('td:event', evt);
  });
}

// ---- IPC: renderer -> main -> TouchDesigner engine ----

// A command the editor wants the engine to run (create op, set par, connect...).
ipcMain.handle('td:command', async (_e, command) => {
  return bridge.send(command);
});

// Ask the bridge to (re)connect to a running TouchDesigner instance.
ipcMain.handle('td:connect', async (_e, opts) => {
  return bridge.connect(opts);
});

ipcMain.handle('td:disconnect', async () => {
  return bridge.disconnect();
});

ipcMain.handle('td:getState', async () => {
  return bridge.getState();
});

// Push the current webserver_callbacks.py into TD and restart the server, so the
// editor never needs a manual re-paste. Reads the file fresh from disk each time.
ipcMain.handle('td:reloadCallbacks', async () => {
  try {
    const p = path.join(PROJECT_ROOT, 'touchdesigner', 'webserver_callbacks.py');
    const code = fs.readFileSync(p, 'utf8');
    const res = await bridge.send({ op: 'reloadCallbacks', code });
    return { ...res, path: p, bytes: code.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ---- Embedded Claude Code terminal (node-pty) ----
let term = null;

ipcMain.handle('term:start', async (_e, opts = {}) => {
  if (!pty) return { ok: false, error: 'node-pty not built — run: npx @electron/rebuild -f -w node-pty' };
  if (term) return { ok: true, already: true };
  try {
    writeMcpConfig(opts);
    const claude = resolveClaude();
    const env = { ...process.env };
    // Ensure common CLI dirs are on PATH for the GUI-launched process.
    const extra = [`${process.env.HOME}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin'];
    env.PATH = [...extra, env.PATH || ''].join(':');
    env.TERM = 'xterm-256color';

    term = pty.spawn(claude, opts.args || [], {
      name: 'xterm-256color',
      cols: opts.cols || 100,
      rows: opts.rows || 30,
      cwd: PROJECT_ROOT,
      env,
    });
    term.onData((d) => { if (mainWindow) mainWindow.webContents.send('term:data', d); });
    term.onExit(({ exitCode }) => {
      if (mainWindow) mainWindow.webContents.send('term:exit', exitCode);
      term = null;
    });
    return { ok: true, claude, cwd: PROJECT_ROOT };
  } catch (e) {
    term = null;
    return { ok: false, error: e.message };
  }
});

// ---- DSL evaluation (runs in main; no CSP eval needed in the renderer) ----
ipcMain.handle('dsl:eval', async (_e, { source, catalog }) => {
  if (!dsl) return { ok: false, error: 'dsl module not loaded' };
  try { return { ok: true, graph: dsl.evaluate(source, { catalog }) }; }
  catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.on('term:input', (_e, data) => { if (term) term.write(data); });
ipcMain.on('term:resize', (_e, { cols, rows }) => { try { if (term) term.resize(cols, rows); } catch (_) {} });
ipcMain.handle('term:kill', async () => { if (term) { term.kill(); term = null; } return { ok: true }; });

app.whenReady().then(async () => {
  await startNotifyServer();
  createWindow();
  buildMenu();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (term) { try { term.kill(); } catch (_) {} term = null; }
  if (process.platform !== 'darwin') app.quit();
});
app.on('before-quit', () => { if (term) { try { term.kill(); } catch (_) {} term = null; } });
