#!/usr/bin/env node
// Servidor local do frontend. Sem dependências externas.
//   node server.js            -> http://localhost:3000
//   PORT=4000 node server.js
// Variáveis: PORT, HOST (padrão 127.0.0.1), DOWNLOADS_DIR, HOST_DOWNLOADS_DIR (ver docker-compose.yml)

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const {
  downloadVideo, convertToMp4, checkBinary, checkDependencies, cookiesFile, DEFAULT_OUT, IMPORTED_COOKIES,
} = require('./video-dl');

const PORT = process.env.PORT !== undefined ? Number(process.env.PORT) : 3000;
const HOST = process.env.HOST || '127.0.0.1'; // padrão: somente acesso local

// Caminho exibido/copiado na interface. No Docker, o arquivo vive em /downloads dentro do
// container, mas o usuário quer o caminho no host (HOST_DOWNLOADS_DIR).
function displayPath(name) {
  const base = process.env.HOST_DOWNLOADS_DIR;
  if (!base) return path.join(DEFAULT_OUT, name);
  const sep = base.includes('\\') ? '\\' : '/';
  return base.replace(/[\\/]+$/, '') + sep + name;
}
const PUBLIC_DIR = path.join(__dirname, 'public');
const ALLOWED_BROWSERS = new Set(['chrome', 'firefox', 'edge', 'brave', 'opera', 'vivaldi', 'safari']);
const VIDEO_EXT = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4a', '.mp3']);
const CONVERTIBLE_EXT = new Set(['.webm', '.mkv', '.mov', '.mp4', '.m4v']); // aceitos por /api/convert

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
};

fs.mkdirSync(DEFAULT_OUT, { recursive: true });

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readBody(req, limit = 10_000) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > limit) {
        reject(new Error('Corpo muito grande'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function listFiles() {
  return fs
    .readdirSync(DEFAULT_OUT, { withFileTypes: true })
    .filter((d) => d.isFile() && VIDEO_EXT.has(path.extname(d.name).toLowerCase()))
    .map((d) => {
      const st = fs.statSync(path.join(DEFAULT_OUT, d.name));
      return { name: d.name, path: displayPath(d.name), size: st.size, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

// POST /api/download  { url, browser? }  -> resposta em NDJSON (um evento JSON por linha)
async function handleDownload(req, res) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: 'JSON inválido' });
  }

  let url;
  try {
    url = new URL(String(payload.url || '').trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error();
  } catch {
    return sendJson(res, 400, { error: 'URL inválida' });
  }

  const browser = payload.browser ? String(payload.browser).toLowerCase() : null;
  if (browser && !ALLOWED_BROWSERS.has(browser)) {
    return sendJson(res, 400, { error: 'Navegador não suportado' });
  }

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  });
  const send = (obj) => res.write(JSON.stringify(obj) + '\n');

  const problems = checkDependencies();
  if (problems.length) {
    send({ type: 'error', message: problems.join(' ') });
    return res.end();
  }

  const progressRe = /^\[download\]\s+([\d.]+)%(?:\s+of\s+~?\s*([\d.]+\S+))?(?:\s+at\s+(\S+))?(?:\s+ETA\s+(\S+))?/;
  let closed = false;
  res.on('close', () => (closed = true));

  let needsLogin = false;
  let cookieDbLocked = false;
  const { ok, file } = await downloadVideo(url.href, { out: DEFAULT_OUT, browser }, (line, isErr) => {
    if (/Could not copy .* cookie database|Failed to decrypt|could not find .* cookies/i.test(line)) cookieDbLocked = true;
    if (/Sign in to confirm|--cookies|HTTP Error 429|login required|rate-limit/i.test(line)) needsLogin = true;
    if (closed) return;
    const m = progressRe.exec(line);
    if (m) send({ type: 'progress', percent: parseFloat(m[1]), size: m[2] || null, speed: m[3] || null, eta: m[4] || null });
    else send({ type: 'log', line, error: isErr });
  });

  if (!closed) {
    if (ok) send({ type: 'done', name: file ? path.basename(file) : null });
    else if (cookieDbLocked) {
      send({
        type: 'error',
        message: `Não foi possível ler os cookies de ${browser || 'navegador'}. Feche o navegador por completo (inclusive o ícone na bandeja) e tente de novo, use o Firefox, ou importe um cookies.txt.`,
      });
    } else if (needsLogin) {
      send({
        type: 'error',
        message: browser
          ? 'O site exigiu login e os cookies de ' + browser + ' não resolveram. Confirme que você está logado nele (tente o Firefox) ou aguarde um tempo se houve limite de requisições.'
          : 'O site exigiu login (ou limitou as requisições). Selecione acima o navegador em que você está logado e tente de novo.',
      });
    } else send({ type: 'error', message: 'O download falhou. Veja o log para detalhes.' });
    res.end();
  }
}

// POST /api/convert?name=<arquivo.webm>              corpo = o próprio arquivo (upload do PC)
// POST /api/convert?name=<arquivo.webm>&library=1    converte um arquivo que já está na lista
// Responde em NDJSON, como /api/download. O original não é apagado.
async function handleConvert(req, res, url) {
  const name = path.basename(String(url.searchParams.get('name') || ''));
  const fromLibrary = url.searchParams.has('library');
  const reject = (status, error) => {
    req.resume(); // descarta o upload que não vamos usar
    sendJson(res, status, { error });
  };

  if (!CONVERTIBLE_EXT.has(path.extname(name).toLowerCase())) {
    return reject(400, 'Formato não suportado: envie um vídeo .mp4, .webm, .mkv, .mov ou .m4v.');
  }
  if (!checkBinary('ffmpeg') || !checkBinary('ffprobe')) {
    return reject(500, 'ffmpeg/ffprobe não encontrados no PATH. Instale com: winget install Gyan.FFmpeg');
  }

  let input;
  let upload = null;
  if (fromLibrary) {
    input = safeJoin(DEFAULT_OUT, name);
    if (!input || !fs.existsSync(input)) return reject(404, 'Arquivo não encontrado');
    req.resume();
  } else {
    // ".part" fica fora de VIDEO_EXT, então o upload em andamento não aparece na lista
    upload = path.join(DEFAULT_OUT, `.upload-${crypto.randomUUID()}.part`);
    try {
      await pipeline(req, fs.createWriteStream(upload));
    } catch {
      fs.rmSync(upload, { force: true });
      return; // cliente cancelou o envio
    }
    input = upload;
  }

  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache',
    'X-Accel-Buffering': 'no',
  });
  let closed = false;
  res.on('close', () => (closed = true));
  const send = (obj) => !closed && res.write(JSON.stringify(obj) + '\n');

  try {
    const r = await convertToMp4(input, {
      out: DEFAULT_OUT,
      name,
      onLog: (line) => send({ type: 'log', line, error: false }),
      onProgress: ({ percent, seconds }) => send({ type: 'progress', percent, seconds }),
    });
    if (r.ok) send({ type: 'done', name: path.basename(r.file) });
    else send({ type: 'error', message: r.error });
  } finally {
    if (upload) fs.rmSync(upload, { force: true });
    if (!closed) res.end();
  }
}

function serveFile(req, res, filePath) {
  let st;
  try {
    st = fs.statSync(filePath);
    if (!st.isFile()) throw new Error();
  } catch {
    res.writeHead(404);
    return res.end('Não encontrado');
  }

  const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range) {
    let start = range[1] ? parseInt(range[1], 10) : 0;
    let end = range[2] ? parseInt(range[2], 10) : st.size - 1;
    if (!range[1] && range[2]) {
      start = Math.max(0, st.size - parseInt(range[2], 10));
      end = st.size - 1;
    }
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    end = Math.min(end, st.size - 1);
    res.writeHead(206, {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${st.size}`,
      'Content-Length': end - start + 1,
    });
    return fs.createReadStream(filePath, { start, end }).pipe(res);
  }

  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
  fs.createReadStream(filePath).pipe(res);
}

// Resolve um nome de arquivo dentro de `dir`, bloqueando path traversal.
function safeJoin(dir, name) {
  dir = path.resolve(dir); // normaliza separadores (ex.: DOWNLOADS_DIR com "/" no Windows)
  const full = path.resolve(dir, name);
  return full.startsWith(dir + path.sep) ? full : null;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/api/files') {
      return sendJson(res, 200, listFiles());
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      return sendJson(res, 200, { problems: checkDependencies(), hasCookies: !!cookiesFile() });
    }
    // Importa um cookies.txt (formato Netscape). Fica só no disco local.
    if (req.method === 'POST' && url.pathname === '/api/cookies') {
      const text = await readBody(req, 2_000_000);
      const looksValid = /^# (Netscape )?HTTP Cookie File/m.test(text) || /^[^#\s][^\t\n]*\t(TRUE|FALSE)\t/m.test(text);
      if (!looksValid) return sendJson(res, 400, { error: 'Arquivo inválido: esperado um cookies.txt no formato Netscape.' });
      fs.writeFileSync(IMPORTED_COOKIES, text, { mode: 0o600 });
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'DELETE' && url.pathname === '/api/cookies') {
      fs.rmSync(IMPORTED_COOKIES, { force: true });
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/download') {
      return await handleDownload(req, res);
    }
    if (req.method === 'POST' && url.pathname === '/api/convert') {
      return await handleConvert(req, res, url);
    }
    if (req.method === 'DELETE' && url.pathname.startsWith('/api/files/')) {
      const target = safeJoin(DEFAULT_OUT, decodeURIComponent(url.pathname.slice('/api/files/'.length)));
      if (!target || !fs.existsSync(target)) return sendJson(res, 404, { error: 'Arquivo não encontrado' });
      fs.unlinkSync(target);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname.startsWith('/files/')) {
      const target = safeJoin(DEFAULT_OUT, decodeURIComponent(url.pathname.slice('/files/'.length)));
      if (!target) {
        res.writeHead(400);
        return res.end('Caminho inválido');
      }
      if (url.searchParams.has('download')) {
        // força o download em vez de reproduzir no navegador
        res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(target))}`);
      }
      return serveFile(req, res, target);
    }
    if (req.method === 'GET') {
      const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const target = safeJoin(PUBLIC_DIR, rel);
      if (!target) {
        res.writeHead(400);
        return res.end('Caminho inválido');
      }
      return serveFile(req, res, target);
    }

    res.writeHead(405);
    res.end();
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { error: err.message });
    else res.end();
  }
});

// Inicia o servidor. port 0 = porta livre qualquer (usado pelo Electron).
// Resolve com { server, port }.
function start({ port = PORT, host = HOST } = {}) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve({ server, port: server.address().port });
    });
  });
}

if (require.main === module) {
  start().then(({ port }) => {
    console.log(`Frontend em http://localhost:${port}`);
    console.log(`Vídeos salvos em ${DEFAULT_OUT}`);
  });
}

module.exports = { start };
