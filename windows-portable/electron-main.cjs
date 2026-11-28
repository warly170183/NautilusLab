const { app, BrowserWindow } = require('electron');
const path = require('path');

// Store IndexedDB & Chromium profile alongside the portable executable for USB portability across Windows PCs
if (app.isPackaged) {
  const exeDir = path.dirname(process.env.PORTABLE_EXECUTABLE_DIR || process.execPath);
  app.setPath('userData', path.join(exeDir, 'NautiLab-Datos-Locales'));
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1024,
    minHeight: 700,
    title: 'NautiLab — Backtesting Local Portable',
    autoHideMenuBar: true,
    backgroundColor: '#f8fafc',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const distIndex = path.join(__dirname, '..', 'dist', 'index.html');
  win.loadFile(distIndex);
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
