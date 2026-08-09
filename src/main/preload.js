const { contextBridge, ipcRenderer } = require('electron');

// The only surface the renderer sees. Everything the editor does to the
// TouchDesigner engine goes through `window.td`.
contextBridge.exposeInMainWorld('td', {
  // Send a single command to the engine. Returns the engine's ack/result.
  command: (command) => ipcRenderer.invoke('td:command', command),

  // Connect (or reconnect) to a running TouchDesigner instance.
  connect: (opts) => ipcRenderer.invoke('td:connect', opts),

  // Drop the connection and stop reconnecting.
  disconnect: () => ipcRenderer.invoke('td:disconnect'),

  // Fetch the engine-side view of the current graph.
  getState: () => ipcRenderer.invoke('td:getState'),

  // Push the current webserver_callbacks.py into TD and restart the server.
  reloadCallbacks: () => ipcRenderer.invoke('td:reloadCallbacks'),

  // Subscribe to connection status changes.
  onStatus: (cb) => {
    const handler = (_e, status) => cb(status);
    ipcRenderer.on('td:status', handler);
    return () => ipcRenderer.removeListener('td:status', handler);
  },

  // Subscribe to arbitrary engine events (cook done, errors, par changes).
  onEvent: (cb) => {
    const handler = (_e, evt) => cb(evt);
    ipcRenderer.on('td:event', handler);
    return () => ipcRenderer.removeListener('td:event', handler);
  },
});

// The graph DSL — evaluated in the main process.
contextBridge.exposeInMainWorld('dsl', {
  eval: (source, catalog) => ipcRenderer.invoke('dsl:eval', { source, catalog }),
});

// Native menu actions (File → New / Open / Save).
contextBridge.exposeInMainWorld('appMenu', {
  onAction: (cb) => {
    const h = (_e, action) => cb(action);
    ipcRenderer.on('menu:action', h);
    return () => ipcRenderer.removeListener('menu:action', h);
  },
});

// The embedded Claude Code terminal (node-pty in the main process).
contextBridge.exposeInMainWorld('term', {
  start: (opts) => ipcRenderer.invoke('term:start', opts),
  input: (data) => ipcRenderer.send('term:input', data),
  resize: (cols, rows) => ipcRenderer.send('term:resize', { cols, rows }),
  kill: () => ipcRenderer.invoke('term:kill'),
  onData: (cb) => { const h = (_e, d) => cb(d); ipcRenderer.on('term:data', h); return () => ipcRenderer.removeListener('term:data', h); },
  onExit: (cb) => { const h = (_e, c) => cb(c); ipcRenderer.on('term:exit', h); return () => ipcRenderer.removeListener('term:exit', h); },
});
