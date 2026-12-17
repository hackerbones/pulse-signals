// Windows desktop wrapper for Pulse Signals, with the optional Pocket Option price feed.
const { app, BrowserWindow, shell, ipcMain, safeStorage, net, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const POClient = require('./po-client');
let autoUpdater = null;
try { ({ autoUpdater } = require('electron-updater')); } catch (e) { /* updater not bundled */ }

let win = null;
const po = new POClient();
const sessionFile = () => path.join(app.getPath('userData'), 'po-session.bin');
const send = (ch, d) => { if (win && !win.isDestroyed()) win.webContents.send(ch, d); };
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
ipcMain.handle('po:historyReq', (_e, a, s, b) => { if (typeof a === 'string' && /^[#A-Za-z0-9_.\-]{2,40}$/.test(a)) po.requestHistory(a, Number(s) || 7200, Number(b) || 0); });
ipcMain.handle('po:watch', (_e, list) => { if (Array.isArray(list)) po.setWatch(list.map(String)); });

// ---- built-in Pocket Option panel: it opens INSIDE the Pulse window (a <webview> in the page), and the login
// you make there is picked up by itself. Only Pocket Option pages may load in it.
const PO_URL = 'https://pocketoption.com/en/cabinet/demo-quick-high-low/';
const PO_PART = 'persist:pocketoption';
let poWC = null;   // the panel's page
const poStatus = (state, msg) => send('po:winStatus', { state, msg: msg || '' });
// Messages from the panel's own small script (electron/po-window.js): its login line and the pair you open.
ipcMain.on('po:frame', (e, d) => {
  if (!poWC || poWC.isDestroyed() || e.sender !== poWC || typeof d !== 'string') return;
  if (d.startsWith('42["auth"')) captureSession(d, 'the Pocket Option panel');
  else if (d.startsWith('42["changeSymbol"')) { try { viewAsset(JSON.parse(d.slice(2))[1].asset, 'the Pocket Option panel'); } catch (err) {} }
});
ipcMain.handle('po:openExternal', () => shell.openExternal('https://pocketoption.com/en/cabinet/'));
// "Open Pocket Option": if it's popped out into its own window, bring that forward; otherwise open the panel inside Pulse.
let poWin = null;   // Pocket Option popped out of Pulse into its own window
const poWinAlive = () => poWin && !poWin.isDestroyed();
ipcMain.handle('po:openLogin', async () => {
  if (poWinAlive()) { if (poWin.isMinimized()) poWin.restore(); poWin.show(); poWin.focus(); return; }
  showWin(); send('po:panel', 'open');
});
// Pop the panel out of Pulse into a normal window you can move anywhere, resize and maximise. Same saved login.
ipcMain.handle('po:popout', async (_e, b) => {
  const num = (v, d) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);
  b = b && typeof b === 'object' ? b : {};
  const last = prefs.poBounds || {};
  const w = Math.max(480, Math.min(4000, num(b.w, last.width || 1180))), h = Math.max(360, Math.min(3000, num(b.h, last.height || 820)));
  const at = Number.isFinite(Number(b.x)) && Number.isFinite(Number(b.y)) ? { x: num(b.x, 0), y: num(b.y, 0) } : (last.x != null ? { x: last.x, y: last.y } : {});
  if (poWinAlive()) { poWin.focus(); return; }
  poWin = new BrowserWindow(Object.assign({
    width: w, height: h, minWidth: 480, minHeight: 360, title: 'Pocket Option — Pulse', backgroundColor: '#06222e', autoHideMenuBar: false,
    icon: path.join(__dirname, '..', 'www', 'icon-512.png'),
    webPreferences: { partition: PO_PART, preload: path.join(__dirname, 'po-window.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  }, at));
  const pw = poWin, wc = pw.webContents;
  try {
    pw.setMenu(Menu.buildFromTemplate([
      { label: '⇲ Put back in Pulse', click: () => dockBack() },
      { label: '⟳ Reload', accelerator: 'F5', click: () => { if (!wc.isDestroyed()) wc.reload(); } }
    ]));
  } catch (err) { /* menu is optional */ }
  pw.on('page-title-updated', ev => ev.preventDefault());
  let keepT = null;   // save where it is a moment after you stop moving it (not on every pixel)
  const keep = () => { clearTimeout(keepT); keepT = setTimeout(() => { if (!pw.isDestroyed() && !pw.isMinimized() && !pw.isMaximized()) { prefs.poBounds = pw.getBounds(); savePrefs(); } }, 400); };
  pw.on('resize', keep); pw.on('move', keep);
  pw.on('closed', () => { if (poWin === pw) poWin = null; });
  setupPanel(wc);
});
function dockBack() {
  if (poWinAlive()) { const pw = poWin; poWin = null; pw.close(); }
  showWin(); send('po:panel', 'open');
}
ipcMain.handle('po:dock', () => dockBack());

// The page asks to attach a panel: lock it down (Pocket Option only, its own saved login, no Node, our small script).
function guardWebview(e, wp, params) {
  const src = String(params.src || 'about:blank');
  if (params.partition !== PO_PART || !(src === 'about:blank' || isPO(src))) { e.preventDefault(); return; }
  delete wp.preloadURL;
  wp.preload = path.join(__dirname, 'po-window.js');
  wp.contextIsolation = true; wp.nodeIntegration = false; wp.nodeIntegrationInSubFrames = false; wp.sandbox = true; wp.webSecurity = true;
  params.allowpopups = false;
}
function setupPanel(wc) {
  if (poWC && !poWC.isDestroyed() && poWC !== wc) { try { poWC.close(); } catch (err) {} }
  poWC = wc;
  const alive = () => !wc.isDestroyed();
  // Look like the Chrome this really is (same version), just without the app's own name in it.
  wc.setUserAgent(wc.getUserAgent().replace(/\s(Electron|pulse-signals|Pulse Signals)\/[\d.]+/gi, ''));
  const showError = msg => {
    if (!alive()) return;
    poStatus('error', msg);
    const html = '<!DOCTYPE html><meta charset="utf-8"><body style="margin:0;background:#06222e;color:#e6f6fb;font:16px/1.5 system-ui,sans-serif;padding:32px">'
      + '<h2 style="margin-top:0">Pocket Option didn\'t load</h2><p>' + String(msg).replace(/[<>&]/g, '') + '</p>'
      + '<p>Press <b>F5</b> (or ⟳ on the panel) to try again. If it keeps failing, use <b>Open in my browser</b> in Pulse, or Brave with the Pulse extension — they do the same job.</p></body>';
    wc.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch(() => {});
  };
  poStatus('loading', 'Opening Pocket Option…');
  wc.on('did-start-loading', () => { if (alive() && !wc.getURL().startsWith('data:')) poStatus('loading', 'Loading Pocket Option…'); });
  wc.on('did-finish-load', () => { if (alive() && !wc.getURL().startsWith('data:')) poStatus('loaded', 'Pocket Option is open in the panel — log in there.'); });
  wc.on('did-fail-load', (_e, code, desc, url, isMain) => { if (isMain && code !== -3) showError(desc + ' (' + code + ') while opening ' + url); });
  wc.on('render-process-gone', (_e, d) => { if (d && d.reason !== 'clean-exit') showError('The page stopped working (' + d.reason + ').'); });
  wc.on('unresponsive', () => poStatus('loading', 'Pocket Option is slow to respond…'));
  // F5 reloads; Ctrl+Shift+I opens the developer tools for the panel (handy if something goes wrong).
  wc.on('before-input-event', (e, i) => {
    if (i.type !== 'keyDown' || !alive()) return;
    if (i.key === 'F5') { e.preventDefault(); if (wc.getURL().startsWith('data:') || wc.getURL() === 'about:blank') wc.loadURL(PO_URL).catch(() => {}); else wc.reload(); }
    else if (i.control && i.shift && String(i.key).toLowerCase() === 'i') { e.preventDefault(); wc.openDevTools({ mode: 'detach' }); }
  });
  // If the page is still blank after 40 s, say so instead of leaving an empty panel.
  const blankT = setTimeout(() => {
    if (!alive() || wc.getURL().startsWith('data:')) return;
    wc.executeJavaScript('document.body ? document.body.innerText.trim().length : 0', true).then(n => {
      if (!n) showError('The page stayed empty for 40 seconds. Your connection may be slow, or Pocket Option\'s security check may be refusing this panel.');
    }).catch(() => {});
  }, 40000);
  wc.setWindowOpenHandler(({ url }) => {
    if (isPO(url)) { if (alive()) wc.loadURL(url).catch(() => {}); return { action: 'deny' }; }
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => { if (!isPO(url) && !url.startsWith('data:')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
  wc.on('will-redirect', (e, url) => { if (!isPO(url) && !url.startsWith('data:')) { e.preventDefault(); if (/^https?:/.test(url)) shell.openExternal(url); } });
  // Closing the panel frees its memory; Pulse keeps running.
  wc.once('destroyed', () => { clearTimeout(blankT); if (poWC === wc) poWC = null; poStatus('closed', ''); });
  wc.loadURL(PO_URL).catch(() => {});
}
// the panel's reload button
ipcMain.handle('po:panelReload', () => { if (poWC && !poWC.isDestroyed()) { const u = poWC.getURL(); if (!u || u.startsWith('data:') || u === 'about:blank') poWC.loadURL(PO_URL).catch(() => {}); else poWC.reload(); } });

// ---- Telegram alerts: the user's own bot sends signals and results to their phone
const TG = process.env.TG_API_BASE || 'https://api.telegram.org';
const tgFile = () => path.join(app.getPath('userData'), 'telegram.bin');
let tg = null, tgQueue = Promise.resolve(), tgPending = 0;
function tgLoad() { try { tg = fs.existsSync(tgFile()) ? JSON.parse(safeStorage.decryptString(fs.readFileSync(tgFile()))) : null; } catch (e) { tg = null; } return tg; }
function tgSave() { if (tg) fs.writeFileSync(tgFile(), safeStorage.encryptString(JSON.stringify(tg))); }
// Plain-language reasons for network failures, so the user knows what to fix.
function netReason(e) {
  const code = String((e && e.cause && (e.cause.code || e.cause.message)) || (e && e.message) || e);
  if (/ENOTFOUND|NAME_NOT_RESOLVED|EAI_AGAIN/i.test(code)) return "Can't find Telegram's server — check this PC's internet connection.";
  if (/CERT|SSL|self.signed|issuer/i.test(code)) return 'A security program (antivirus web protection) is blocking the secure connection to Telegram. Allow api.telegram.org in it, then try again.';
  if (/TIMED?_?OUT|ETIMEDOUT|ECONNRESET|ECONNREFUSED|CONNECTION_(RESET|REFUSED|CLOSED)|BLOCKED|ADDRESS_UNREACHABLE/i.test(code)) return 'Telegram is not reachable from this PC — it may be blocked on this network. Turn on your VPN, or check that web.telegram.org opens in your browser, then try again.';
  return 'Could not reach Telegram (' + code.slice(0, 80) + ').';
}
async function tgApi(token, method, body) {
  // Chromium's network stack: uses Windows proxy/VPN settings and certificates, unlike Node's fetch.
  const doFetch = net && net.fetch ? net.fetch.bind(net) : fetch;
  let r;
  try { r = await doFetch(TG + '/bot' + token + '/' + method, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }); }
  catch (e) { throw new Error(netReason(e)); }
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
  setTimeout(updCheck, 8000);
  setInterval(updCheck, 10 * 60e3);   // every 10 minutes while Pulse runs, not just at start
}
// Check now (throttled to once a minute); also used when the window is opened or focused.
let lastUpdCheck = 0;
function updCheck() {
  if (!canAutoUpdate() || Date.now() - lastUpdCheck < 60e3) return;
  if (updState.state === 'downloading' || updState.state === 'ready') return;
  lastUpdCheck = Date.now();
  autoUpdater.checkForUpdates().catch(() => {});
}
ipcMain.handle('upd:check', () => { updCheck(); return updState; });
ipcMain.handle('upd:info', () => ({ version: app.getVersion(), canAuto: canAutoUpdate(), portable: isPortable(), state: updState }));
// Silent install, then Pulse reopens by itself.
ipcMain.handle('upd:install', () => { if (canAutoUpdate() && updState.state === 'ready') autoUpdater.quitAndInstall(true, true); });

// ---- tray and start-with-Windows: closing the window hides Pulse to the tray (near the clock) and it keeps running
const prefsFile = () => path.join(app.getPath('userData'), 'window-prefs.json');
const prefs = { tray: true, autostart: true, hinted: false };
function loadPrefs() {
  try { Object.assign(prefs, JSON.parse(fs.readFileSync(prefsFile(), 'utf8'))); } catch (e) { /* first run */ }
  // Always on: closing hides Pulse to the tray, and Pulse starts with Windows.
  prefs.tray = true; prefs.autostart = true; savePrefs();
}
function savePrefs() { try { fs.writeFileSync(prefsFile(), JSON.stringify(prefs)); } catch (e) { /* ignore */ } }
const startHidden = process.argv.includes('--hidden');
let tray = null;
let quitting = false;
function showWin() {
  updCheck();
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function quitPulse() { quitting = true; app.quit(); }
function makeTray() {
  if (tray) return;
  try {
    let img = nativeImage.createFromPath(path.join(__dirname, '..', 'www', 'icon-512.png'));
    if (!img.isEmpty()) img = img.resize({ width: 32, height: 32 });
    tray = new Tray(img);
    tray.setToolTip('Pulse Signals: running');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open Pulse', click: showWin },
      { type: 'separator' },
      { label: 'Quit Pulse', click: quitPulse }
    ]));
    tray.on('click', showWin);
    tray.on('double-click', showWin);
  } catch (e) { tray = null; }
}
function dropTray() { if (tray) { try { tray.destroy(); } catch (e) { /* ignore */ } tray = null; } }
const canAutostart = () => app.isPackaged && process.platform === 'win32';
function applyAutostart() {
  if (!canAutostart()) return;
  try {
    const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
    app.setLoginItemSettings({ openAtLogin: !!prefs.autostart, path: exe, args: ['--hidden'] });
  } catch (e) { /* ignore */ }
}
ipcMain.handle('win:prefs', (_e, p) => {
  if (p && typeof p === 'object') {
    prefs.tray = true; prefs.autostart = true;   // always on; the settings only show it
    savePrefs();
    applyAutostart();
    makeTray();
  }
  return { tray: prefs.tray, autostart: prefs.autostart, canAutostart: canAutostart(), portable: isPortable() };
});
ipcMain.handle('win:show', () => showWin());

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
    show: !(startHidden && prefs.tray),
    webPreferences: {
      backgroundThrottling: false,   // keep practising at full speed while hidden in the tray
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,              // the Pocket Option panel (locked down in guardWebview)
      preload: path.join(__dirname, 'preload.js')
    }
  });
  win.webContents.on('will-attach-webview', guardWebview);
  win.webContents.on('did-attach-webview', (_e, wc) => setupPanel(wc));

  win.loadFile(path.join(__dirname, '..', 'www', 'index.html'));

  // Open outside links in the normal browser, not inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', e => e.preventDefault());

  // Closing the window hides Pulse to the tray; it only quits from the tray menu (or when an update installs).
  win.on('close', e => {
    if (quitting || !prefs.tray) return;
    e.preventDefault();
    win.hide();
    makeTray();
    if (!prefs.hinted) {
      prefs.hinted = true;
      savePrefs();
      try { tray && tray.displayBalloon({ title: 'Pulse is still running', content: 'It keeps practising in the background. Click the Pulse icon near the clock to open it, or right-click it to quit.' }); } catch (x) { /* ignore */ }
    }
  });
}

app.setAppUserModelId('com.hackerbones.pulse');
// One Pulse at a time: opening it again (Start menu, desktop) just brings back the running one.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showWin());
  app.whenReady().then(() => {
    loadPrefs();
    applyAutostart();
    if (prefs.tray) makeTray();
    createWindow();
    startBridge();
    setupUpdates();
  });
}
app.on('before-quit', () => { quitting = true; });
// The app ends only when the main window really closes (quit from the tray, an update, or tray mode off).
app.on('window-all-closed', () => { po.stop(); app.quit(); });
process.on('uncaughtException', err => { try { console.error('Pulse:', err); } catch (e) {} });
