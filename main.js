// Janela desktop (Electron) para o frontend. Sobe o servidor interno numa porta livre.
//   npm install
//   npm run app      (desenvolvimento)
//   npm run dist     (gera o instalador .exe em dist/)

const { app, BrowserWindow, shell } = require('electron');
const path = require('node:path');

// No app empacotado: usa yt-dlp/ffmpeg embutidos e salva em Vídeos\Baixar Videos
// (a pasta do app é somente leitura). Precisa ser definido ANTES de carregar o servidor.
if (app.isPackaged) {
  process.env.PATH = path.join(process.resourcesPath, 'bin') + path.delimiter + process.env.PATH;
  process.env.DOWNLOADS_DIR ||= path.join(app.getPath('videos'), 'Baixar Videos');
  process.env.DATA_DIR ||= app.getPath('userData'); // onde fica o cookies.txt importado
}

const { start } = require('./server');

let httpServer = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.whenReady().then(async () => {
    const { server, port } = await start({ port: 0, host: '127.0.0.1' });
    httpServer = server;
    const origin = `http://127.0.0.1:${port}`;

    const win = new BrowserWindow({
      width: 900,
      height: 800,
      title: 'Baixar Vídeos',
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });

    // Links externos abrem no navegador padrão, nunca dentro do app
    win.webContents.setWindowOpenHandler(({ url }) => {
      shell.openExternal(url);
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
      if (!url.startsWith(origin)) {
        e.preventDefault();
        shell.openExternal(url);
      }
    });

    win.loadURL(origin);
  });

  app.on('second-instance', () => {
    const [win] = BrowserWindow.getAllWindows();
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.on('window-all-closed', () => {
    if (httpServer) httpServer.close();
    app.quit();
  });
}
