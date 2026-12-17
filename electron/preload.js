// Gives the page a small, fixed set of Pocket Option and window controls. The page can never read the session back.
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = ['po:status', 'po:ticks', 'po:assets', 'po:history', 'po:deals', 'po:captured', 'po:viewAsset', 'po:balance', 'upd:status', 'po:winStatus', 'po:panel'];

contextBridge.exposeInMainWorld('poBridge', {
  hasSaved: () => ipcRenderer.invoke('po:hasSaved'),
  save: ssid => ipcRenderer.invoke('po:save', String(ssid || '')),
  connect: () => ipcRenderer.invoke('po:connect'),
  disconnect: () => ipcRenderer.invoke('po:disconnect'),
  forget: () => ipcRenderer.invoke('po:forget'),
  setAsset: a => ipcRenderer.invoke('po:asset', String(a || '')),
  setWatch: list => ipcRenderer.invoke('po:watch', Array.isArray(list) ? list.map(String).slice(0, 24) : []),
  requestHistory: (a, s, b) => ipcRenderer.invoke('po:historyReq', String(a || ''), Number(s) || 7200, Number(b) || 0),
  openLogin: () => ipcRenderer.invoke('po:openLogin'),
  openExternal: () => ipcRenderer.invoke('po:openExternal'),
  panelReload: () => ipcRenderer.invoke('po:panelReload'),
  popout: b => ipcRenderer.invoke('po:popout', b && typeof b === 'object' ? { x: Number(b.x), y: Number(b.y), w: Number(b.w), h: Number(b.h) } : null),
  panel: true,
  winMode: m => ipcRenderer.invoke('win:mode', String(m || 'normal')),
  winPrefs: p => ipcRenderer.invoke('win:prefs', p && typeof p === 'object' ? { tray: p.tray, autostart: p.autostart } : null),
  showWin: () => ipcRenderer.invoke('win:show'),
  upd: { info: () => ipcRenderer.invoke('upd:info'), check: () => ipcRenderer.invoke('upd:check'), install: () => ipcRenderer.invoke('upd:install') },
  tg: {
    status: () => ipcRenderer.invoke('tg:status'),
    setToken: t => ipcRenderer.invoke('tg:setToken', String(t || '')),
    link: () => ipcRenderer.invoke('tg:link'),
    send: text => ipcRenderer.invoke('tg:send', String(text || '')),
    forget: () => ipcRenderer.invoke('tg:forget')
  },
  on: (ch, cb) => { if (CHANNELS.includes(ch)) ipcRenderer.on(ch, (_e, d) => cb(d)); }
});
