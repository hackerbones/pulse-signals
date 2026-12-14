// Windows desktop wrapper for Pulse Signals, with the optional Pocket Option price feed.
const { app, BrowserWindow, shell, ipcMain, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const POClient = require('./po-client');

let win = null;
const po = new POClient();
const sessionFile = () => path.join(app.getPath('userData'), 'po-session.bin');
const send = (ch, d) => { if (win && !win.isDestroyed()) win.webContents.send(ch, d); };

po.on('status', s => send('po:status', s));
po.on('ticks', d => send('po:ticks', d));
po.on('assets', d => send('po:assets', d));
po.on('history', d => send('po:history', d));
po.on('deals', d => send('po:deals', d));

// The session is kept encrypted with Windows' own user-account encryption and only ever read here.
ipcMain.handle('po:hasSaved', () => fs.existsSync(sessionFile()));
ipcMain.handle('po:save', (_e, raw) => {
  const info = POClient.parse(raw);
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows encryption is not available, so the session was not saved.');
  fs.writeFileSync(sessionFile(), safeStorage.encryptString(raw.trim()));
  return { demo: info.demo };
});
ipcMain.handle('po:connect', () => {
  if (!fs.existsSync(sessionFile())) throw new Error('No saved session yet.');
  return po.start(safeStorage.decryptString(fs.readFileSync(sessionFile())));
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

function createWindow() {
  win = new BrowserWindow({
    width: 1150,
    height: 900,
    minWidth: 380,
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

app.whenReady().then(createWindow);
app.on('window-all-closed', () => { po.stop(); app.quit(); });
