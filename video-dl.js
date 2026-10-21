#!/usr/bin/env node
// Baixa vídeos de Instagram, YouTube, X/Twitter, Facebook e outros sites suportados pelo yt-dlp.
//
// Uso (linha de comando):
//   node video-dl.js <url> [<url> ...] [--out pasta] [--cookies cookies.txt] [--browser chrome]
//
// Exemplos:
//   node video-dl.js https://www.instagram.com/reel/XXXXXXXXXXX/
//   node video-dl.js https://www.youtube.com/watch?v=XXXXXXXXXXX --out videos
//   node video-dl.js <url> --browser chrome        (usa a sessão logada do navegador)
//   node video-dl.js <url> --cookies cookies.txt   (arquivo de cookies no formato Netscape)
//
// Também pode ser usado como módulo (ver server.js): const { downloadVideo } = require('./video-dl');
//
// Requisitos: Node 18+, yt-dlp e ffmpeg no PATH.
//   winget install yt-dlp.yt-dlp
//   winget install Gyan.FFmpeg

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

// Pasta de destino: DOWNLOADS_DIR (Docker/Electron) ou ./downloads
const DEFAULT_OUT = process.env.DOWNLOADS_DIR || path.join(__dirname, 'downloads');

// cookies.txt (formato Netscape): COOKIES_FILE (ex.: Docker) ou DATA_DIR/cookies.txt (importado pela interface)
const DATA_DIR = process.env.DATA_DIR || __dirname;
const IMPORTED_COOKIES = path.join(DATA_DIR, 'cookies.txt');

// Retorna o caminho do cookies.txt a usar, ou null se não houver.
function cookiesFile() {
  const env = process.env.COOKIES_FILE;
  if (env && fs.existsSync(env) && fs.statSync(env).isFile()) return env;
  return fs.existsSync(IMPORTED_COOKIES) ? IMPORTED_COOKIES : null;
}

function parseArgs(argv) {
  const opts = { urls: [], out: DEFAULT_OUT, cookies: null, browser: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') opts.out = argv[++i];
    else if (a === '--cookies') opts.cookies = argv[++i];
    else if (a === '--browser') opts.browser = argv[++i];
    else if (a.startsWith('--')) throw new Error(`Opção desconhecida: ${a}`);
    else opts.urls.push(a);
  }
  return opts;
}

function checkBinary(name) {
  // ffmpeg/ffprobe usam "-version"; yt-dlp usa "--version"
  const arg = name === 'yt-dlp' ? '--version' : '-version';
  const r = spawnSync(name, [arg], { stdio: 'ignore', shell: process.platform === 'win32' });
  return r.status === 0;
}

// Garante compatibilidade com WhatsApp/celulares: H.264 (yuv420p) + AAC em MP4.
// Se o arquivo já está assim, não faz nada; senão reconverte com ffmpeg.
// Retorna true se reconverteu.
function ensureCompatible(file, log = () => {}) {
  const probe = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,pix_fmt', '-of', 'json', file],
    { encoding: 'utf8' },
  );
  if (probe.status !== 0) return false;
  const streams = JSON.parse(probe.stdout).streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  const videoOk = !v || (v.codec_name === 'h264' && v.pix_fmt === 'yuv420p');
  const audioOk = !a || a.codec_name === 'aac';
  if (videoOk && audioOk) return false;

  log(`[Compat] Reconvertendo para H.264/AAC (original: ${v ? v.codec_name : '-'}/${a ? a.codec_name : '-'})...`);
  const tmp = file.replace(/\.[^.]+$/, '') + '.compat.mp4';
  const args = ['-y', '-v', 'error', '-i', file];
  args.push(...(videoOk ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'fast', '-crf', '26', '-pix_fmt', 'yuv420p']));
  args.push(...(audioOk ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k']));
  args.push('-movflags', '+faststart', tmp);
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  if (r.status !== 0) {
    log(`[Compat] Falha na reconversão: ${(r.stderr || '').trim()}`);
    try { fs.unlinkSync(tmp); } catch {}
    return false;
  }
  const finalPath = file.replace(/\.[^.]+$/, '.mp4');
  fs.unlinkSync(file);
  fs.renameSync(tmp, finalPath);
  log('[Compat] Reconversão concluída.');
  return true;
}

// Baixa uma URL. A saída do yt-dlp é entregue linha a linha em `onLine` (padrão: terminal).
// O resultado é sempre H.264/AAC em MP4 (compatível com WhatsApp), reconvertendo se preciso.
// Resolve com { ok, file } onde `file` é o caminho final do arquivo (quando disponível).
function downloadVideo(url, opts = {}, onLine = (line, isErr) => (isErr ? console.error(line) : console.log(line))) {
  const out = opts.out || DEFAULT_OUT;
  return new Promise((resolve) => {
    const args = [
      '-o', path.join(out, '%(uploader)s - %(id)s.%(ext)s'),
      '-f', 'bv*+ba/b',
      '-S', 'vcodec:h264,acodec:aac', // prefere H.264/AAC quando o site oferece
      '--merge-output-format', 'mp4',
      '--no-playlist',
      '--newline',
      '--encoding', 'utf-8', // o yt-dlp.exe ignora PYTHONUTF8 e emitiria cp1252 (acentos/emoji quebrados)
      // --print ativa o modo silencioso do yt-dlp; sem estas flags não há log nem progresso
      '--no-quiet',
      '--progress',
      '--print', 'after_move:filepath',
    ];
    // Login: navegador escolhido tem prioridade; senão usa o cookies.txt (se existir)
    if (opts.browser) {
      args.push('--cookies-from-browser', opts.browser);
    } else {
      const cookies = opts.cookies || cookiesFile();
      if (cookies) args.push('--cookies', cookies);
    }
    args.push('--', url);

    const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
    const child = spawn('yt-dlp', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });

    let file = null;
    const handle = (stream, isErr) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        buf += chunk;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const line of lines) {
          if (!line) continue;
          // Com --print, a linha sem prefixo "[...]" é o caminho final do arquivo.
          if (!isErr && !line.startsWith('[') && !line.startsWith('Deleting')) file = line;
          else onLine(line, isErr);
        }
      });
    };
    handle(child.stdout, false);
    handle(child.stderr, true);

    child.on('error', (err) => {
      onLine(`Falha ao executar yt-dlp: ${err.message}`, true);
      resolve({ ok: false, file: null });
    });
    child.on('close', (code) => {
      if (code === 0 && file && checkBinary('ffprobe') && checkBinary('ffmpeg')) {
        try {
          // ensureCompatible pode trocar a extensão para .mp4
          if (ensureCompatible(file, (l) => onLine(l, false))) file = file.replace(/\.[^.]+$/, '.mp4');
        } catch (err) {
          onLine(`[Compat] Erro: ${err.message}`, true);
        }
      }
      resolve({ ok: code === 0, file });
    });
  });
}

// Retorna uma lista de problemas de dependências (vazia se está tudo certo).
function checkDependencies() {
  const problems = [];
  if (!checkBinary('yt-dlp')) problems.push('yt-dlp não encontrado no PATH. Instale com: winget install yt-dlp.yt-dlp');
  if (!checkBinary('ffmpeg')) problems.push('ffmpeg não encontrado no PATH. Instale com: winget install Gyan.FFmpeg');
  return problems;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }

  if (opts.urls.length === 0) {
    console.error('Uso: node video-dl.js <url> [<url> ...] [--out pasta] [--cookies arquivo] [--browser chrome]');
    process.exit(1);
  }
  if (!checkBinary('yt-dlp')) {
    console.error('yt-dlp não encontrado no PATH. Instale com: winget install yt-dlp.yt-dlp');
    process.exit(1);
  }
  if (!checkBinary('ffmpeg')) {
    console.warn('Aviso: ffmpeg não encontrado; alguns vídeos podem não ser mesclados corretamente.');
  }

  fs.mkdirSync(opts.out, { recursive: true });

  let failed = 0;
  for (const url of opts.urls) {
    console.log(`\n==> ${url}`);
    const { ok } = await downloadVideo(url, opts);
    if (!ok) {
      failed++;
      console.error(`Falhou: ${url}`);
    }
  }

  console.log(`\nConcluído: ${opts.urls.length - failed}/${opts.urls.length} baixado(s) em "${opts.out}".`);
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main();

module.exports = { downloadVideo, checkDependencies, ensureCompatible, cookiesFile, DEFAULT_OUT, IMPORTED_COOKIES };
