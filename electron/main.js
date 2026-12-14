// Windows desktop wrapper for Pulse Signals.
const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

function createWindow() {
  const win = new BrowserWindow({
    width: 1150,
    height: 900,
    minWidth: 380,
    backgroundColor: '#06222e',
    title: 'Pulse Signals',
    icon: path.join(__dirname, '..', 'www', 'icon-512.png'),
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false }
  });

  win.loadFile(path.join(__dirname, '..', 'www', 'index.html'));

  // Open outside links in the normal browser, not inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
