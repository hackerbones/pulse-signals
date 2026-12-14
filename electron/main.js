// Windows desktop wrapper for Pulse Signals, with the optional Pocket Option price feed.
const { app, BrowserWindow, shell, ipcMain, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const POClient = require('./po-client');
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch (e) { /* updater not bundled */ }

let win = null;
let poWin = null;
const po = new POClient();
const sessionFile = () => path.join(app.getPath('userData'), 'po-session.bin');
const send = (ch, d) => { if (win && !win.isDestroyed()) win.webContents.send(ch, d); };
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const isPO = u => { try { const h = new URL(u).hostname; return h === 'pocketoption.com' || h.endsWith('.pocketoption.com'); } catch (e) { return false; } };

po.on('status', s => send('po:status', s));
po.on('ticks', d => send('po:ticks', d));
po.on('assets', d => send('po:assets', d));
po.on('history', d => send('po:history', d));
po.on('deals', d => send('po:deals', d));
po.on('balance', d => send('po:balance', d));

function readSaved() {
  try { return fs.existsSync(sessionFile()) ? safeStorage.decryptString(fs.readFileSync(sessionFile())) : null; } catch (e) { return null; }
}
function saveSession(raw) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encryption is not available, so the session was not saved.');
  fs.writeFileSync(sessionFile(), safeStorage.encryptString(raw.trim()));
}

// A session seen in the built-in Pocket Option window or sent by the Brave extension.
function captureSession(raw, source) {
  let info;
  try { info = POClient.parse(raw); } catch (e) { return { ok: false, error: e.message }; }
  const changed = readSaved() !== raw.trim();
  try { saveSession(raw); } catch (e) { return { ok: false, error: e.message }; }
  if (changed || !po.authed) po.start(raw);
  send('po:captured', { source, demo: info.demo, changed });
  return { ok: true, demo: info.demo };
}
function viewAsset(asset, source) {
  if (typeof asset === 'string' && /^[#A-Za-z0-9_.\-]{2,40}$/.test(asset)) send('po:viewAsset', { asset, source });
}

// The session is kept encrypted with Windows' own user-account encryption and only ever read here.
ipcMain.handle('po:hasSaved', () => fs.existsSync(sessionFile()));
ipcMain.handle('po:save', (_e, raw) => {
  const info = POClient.parse(raw);
  saveSession(raw);
  return { demo: info.demo };
});
ipcMain.handle('po:connect', () => {
  const s = readSaved();
  if (!s) throw new Error('No saved session yet.');
  return po.start(s);
});
ipcMain.handle('po:disconnect', () => { po.stop(); send('po:status', { state: 'stopped' }); });
ipcMain.handle('po:forget', () => {
  po.stop();
  fs.rmSync(sessionFile(), { force: true });
  send('po:status', { state: 'stopped' });
});
ipcMain.handle('po:asset', (_e, a) => {
  if (/^[#A-Za-z0-9_.\-]{2,40}$/.test(a)) po.setAsset(a);
});
ipcMain.handle('po:historyReq', (_e, a, s) => { if (typeof a === 'string' && /^[#A-Za-z0-9_.\-]{2,40}$/.test(a)) po.requestHistory(a, Number(s) || 7200); });
ipcMain.handle('po:watch', (_e, list) => { if (Array.isArray(list)) po.setWatch(list.map(String)); });

// ---- built-in Pocket Option window: log in there and the session is picked up by itself
ipcMain.handle('po:openLogin', async () => {
  if (poWin && !poWin.isDestroyed()) { poWin.show(); poWin.focus(); return; }
  poWin = new BrowserWindow({
    width: 1280, height: 860, title: 'Pocket Option', backgroundColor: '#1b2132', autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'www', 'icon-512.png'),
    webPreferences: { partition: 'persist:pocketoption', contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  const wc = poWin.webContents;
  wc.setUserAgent(CHROME_UA);
  // Read the page's own WebSocket messages through Chromium's debugging interface (only in this window).
  try {
    wc.debugger.attach('1.3');
    wc.debugger.on('message', (_e, method, params) => {
      if (method !== 'Network.webSocketFrameSent') return;
      const d = params && params.response && params.response.payloadData;
      if (typeof d !== 'string') return;
      if (d.startsWith('42["auth"')) captureSession(d, 'the app window');
      else if (d.startsWith('42["changeSymbol"')) { try { viewAsset(JSON.parse(d.slice(2))[1].asset, 'the app window'); } catch (e) {} }
    });
    await wc.debugger.sendCommand('Network.enable');
  } catch (e) { send('po:captured', { source: 'the app window', error: 'Could not watch the window: ' + e.message }); }
  wc.setWindowOpenHandler(({ url }) => {
    if (isPO(url)) { wc.loadURL(url); return { action: 'deny' }; }
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => { if (!isPO(url)) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
  poWin.on('closed', () => { poWin = null; });
  poWin.loadURL('https://pocketoption.com/en/cabinet/demo-quick-high-low/');
});

// ---- Telegram alerts: the user's own bot sends signals and results to their phone
const TG = process.env.TG_API_BASE || 'https://api.telegram.org';
const tgFile = () => path.join(app.getPath('userData'), 'telegram.bin');
let tg = null, tgQueue = Promise.resolve(), tgPending = 0;
function tgLoad() { try { tg = fs.existsSync(tgFile()) ? JSON.parse(safeStorage.decryptString(fs.readFileSync(tgFile()))) : null; } catch (e) { tg = null; } return tg; }
function tgSave() { if (tg) fs.writeFileSync(tgFile(), safeStorage.encryptString(JSON.stringify(tg))); }
async function tgApi(token, method, body) {
  const r = await fetch(TG + '/bot' + token + '/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.description || ('Telegram error ' + r.status));
  return j.result;
}
ipcMain.handle('tg:status', () => { tgLoad(); return tg ? { bot: tg.bot, linked: !!tg.chatId, name: tg.name || '' } : null; });
ipcMain.handle('tg:setToken', async (_e, token) => {
  token = String(token || '').trim();
  if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(token)) throw new Error("That doesn't look like a bot token. It looks like 123456789:ABC… — copy it from @BotFather.");
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encryption is not available, so the token was not saved.');
  const me = await tgApi(token, 'getMe');
  tg = { token, bot: me.username, chatId: null, name: '' }; tgSave();
  return { bot: me.username };
});
// Link to whoever pressed Start on the bot (it's the user's own new bot, so that's them).
ipcMain.handle('tg:link', async () => {
  if (!tgLoad()) throw new Error('Save a bot token first.');
  if (tg.chatId) return { linked: true, name: tg.name };
  const ups = await tgApi(tg.token, 'getUpdates', { timeout: 0, allowed_updates: ['message'] });
  const m = (ups || []).slice().reverse().find(u => u.message && u.message.chat && u.message.chat.type === 'private');
  if (!m) return { linked: false };
  tg.chatId = m.message.chat.id; tg.name = (m.message.from && m.message.from.first_name) || ''; tgSave();
  await tgApi(tg.token, 'sendMessage', { chat_id: tg.chatId, text: 'Pulse Signals is linked. Signals and results from your PC will arrive here.' });
  return { linked: true, name: tg.name };
});
ipcMain.handle('tg:send', (_e, text) => {
  if (!tg) tgLoad();
  if (!tg || !tg.chatId || tgPending > 20) return false;
  tgPending++;
  // one message at a time, spaced out to stay inside Telegram's limits
  tgQueue = tgQueue.then(() => tgApi(tg.token, 'sendMessage', { chat_id: tg.chatId, text: String(text).slice(0, 3500), disable_web_page_preview: true }))
    .catch(() => {}).then(() => new Promise(r => setTimeout(r, 1100))).finally(() => { tgPending--; });
  return true;
});
ipcMain.handle('tg:forget', () => { tg = null; fs.rmSync(tgFile(), { force: true }); });

// ---- automatic updates (installed version only; the portable .exe can't replace itself)
const isPortable = () => !!process.env.PORTABLE_EXECUTABLE_DIR;
const canAutoUpdate = () => !!autoUpdater && app.isPackaged && !isPortable();
let updState = { state: 'idle' };
function updSend(s) { updState = s; send('upd:status', s); }
function setupUpdates() {
  if (!canAutoUpdate()) return;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.disableDifferentialDownload = true;   // the download URL always points at the newest release
  autoUpdater.on('update-available', i => updSend({ state: 'downloading', version: i.version, percent: 0 }));
  autoUpdater.on('download-progress', p => updSend({ state: 'downloading', version: updState.version, percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', i => updSend({ state: 'ready', version: i.version }));
  autoUpdater.on('error', e => updSend({ state: 'error', error: String((e && e.message) || e).slice(0, 200) }));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 8000);
  setInterval(check, 4 * 3600e3);
}
ipcMain.handle('upd:info', () => ({ version: app.getVersion(), canAuto: canAutoUpdate(), portable: isPortable(), state: updState }));
ipcMain.handle('upd:install', () => { if (canAutoUpdate() && updState.state === 'ready') autoUpdater.quitAndInstall(false, true); });

// ---- window size: mini (small, on top), normal, maximised
ipcMain.handle('win:mode', (_e, mode) => {
  if (!win || win.isDestroyed()) return;
  if (mode === 'mini') {
    if (win.isMaximized()) win.unmaximize();
    win.setAlwaysOnTop(true, 'floating');
    win.setSize(380, 700);
  } else if (mode === 'max') {
    win.setAlwaysOnTop(false);
    win.maximize();
  } else {
    win.setAlwaysOnTop(false);
    if (win.isMaximized()) win.unmaximize();
    win.setSize(1150, 900);
    win.center();
  }
});

// ---- local link for the Brave extension: only extension pages on this PC are accepted
function startBridge() {
  const srv = http.createServer((req, res) => {
    const origin = String(req.headers.origin || '');
    const out = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.method !== 'POST' || !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) return out(403, { error: 'forbidden' });
    let body = '';
    req.on('data', d => { body += d; if (body.length > 20000) req.destroy(); });
    req.on('end', () => {
      let j; try { j = JSON.parse(body || '{}'); } catch (e) { return out(400, { error: 'bad json' }); }
      if (req.url === '/ping') return out(200, { app: 'pulse', live: !!po.authed });
      if (req.url === '/session' && typeof j.auth === 'string') { const r = captureSession(j.auth, 'Brave'); return out(r.ok ? 200 : 400, r); }
      if (req.url === '/asset' && typeof j.asset === 'string') { viewAsset(j.asset, 'Brave'); return out(200, {}); }
      out(404, { error: 'not found' });
    });
  });
  srv.on('error', () => {});
  srv.listen(47321, '127.0.0.1');
}

function createWindow() {
  win = new BrowserWindow({
    width: 1150,
    height: 900,
    minWidth: 360,
    minHeight: 420,
    backgroundColor: '#06222e',
    title: 'Pulse Signals',
    icon: path.join(__dirname, '..', 'www', 'icon-512.png'),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  win.loadFile(path.join(__dirname, '..', 'www', 'index.html'));

  // Open outside links in the normal browser, not inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', e => e.preventDefault());
}

app.setAppUserModelId('com.hackerbones.pulse');
app.whenReady().then(() => { createWindow(); startBridge(); setupUpdates(); });
app.on('window-all-closed', () => { po.stop(); app.quit(); });
