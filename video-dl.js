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
//   node video-dl.js --convert gravacao.webm       (converte arquivos locais para MP4 H.264/AAC)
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
  const opts = { urls: [], out: DEFAULT_OUT, outGiven: false, cookies: null, browser: null, convert: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') {
      opts.out = argv[++i];
      opts.outGiven = true;
    } else if (a === '--convert') opts.convert = true;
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

// Lê codecs e duração de um arquivo com ffprobe. Retorna null se não for um vídeo/áudio legível.
function probe(file) {
  const r = spawnSync(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,codec_name,pix_fmt,profile,level,width,height,avg_frame_rate:format=duration',
      '-of', 'json', file,
    ],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) return null;
  let info;
  try {
    info = JSON.parse(r.stdout);
  } catch {
    return null;
  }
  const streams = info.streams || [];
  const v = streams.find((s) => s.codec_type === 'video');
  const a = streams.find((s) => s.codec_type === 'audio');
  if (!v && !a) return null;
  const duration = parseFloat(info.format && info.format.duration);
  return {
    v,
    a,
    videoOk: !v || isPhoneFriendlyVideo(v),
    audioOk: !a || a.codec_name === 'aac',
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
  };
}

// "30000/1001" -> 29.97. Retorna null se o ffprobe não informar a taxa.
function frameRate(s) {
  const [n, d] = String(s || '').split('/').map(Number);
  return n > 0 && d > 0 ? n / d : null;
}

// H.264 que celulares tocam sem reconverter: 8 bits 4:2:0, perfil comum, até 1080p/60 fps.
// Fora disso (High 10, 4:4:4, 4K, nível alto) o WhatsApp tende a mandar como documento.
function isPhoneFriendlyVideo(v) {
  const fps = frameRate(v.avg_frame_rate);
  return (
    v.codec_name === 'h264' &&
    v.pix_fmt === 'yuv420p' &&
    ['Baseline', 'Constrained Baseline', 'Main', 'High'].includes(v.profile) &&
    (!v.level || v.level <= 42) &&
    Math.max(v.width || 0, v.height || 0) <= 1920 &&
    (!fps || fps <= 60)
  );
}

// Perfil "WhatsApp": sempre recodifica para um MP4 que o app reconhece como vídeo e
// mostra no chat (com prévia), e não como arquivo para baixar:
// - H.264 Main, nível 4.0, yuv420p (8 bits), lado maior até 1280 px, no máximo 30 fps;
// - bitrate limitado (~2,5 Mb/s, cerca de 19 MB por minuto) para não estourar o limite de mídia;
// - AAC-LC estéreo 44,1 kHz; só a primeira faixa de vídeo/áudio (legendas e trilhas extras saem);
// - moov no início (faststart), para começar a tocar antes de terminar de baixar.
const WHATSAPP_MAX_SIDE = 1280;
function whatsappArgs() {
  const s = WHATSAPP_MAX_SIDE;
  return [
    '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-maxrate', '2500k', '-bufsize', '5000k',
    '-profile:v', 'main', '-level:v', '4.0', '-pix_fmt', 'yuv420p', '-tag:v', 'avc1',
    // reduz o lado maior para até 1280 px (sem aumentar) e garante dimensões pares
    '-vf', `scale='if(gte(iw,ih),min(${s},iw),-2)':'if(gte(iw,ih),-2,min(${s},ih))',scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1`,
    '-fpsmax', '30',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-movflags', '+faststart',
  ];
}

// Argumentos de codec do ffmpeg para vídeos baixados: se o vídeo não é "de celular"
// (isPhoneFriendlyVideo), recodifica tudo no perfil WhatsApp; se só o áudio está fora,
// copia o vídeo e converte apenas o áudio para AAC.
function codecArgs(p) {
  if (!p.videoOk) return whatsappArgs();
  return [
    '-c:v', 'copy',
    ...(p.audioOk ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k']),
    '-movflags', '+faststart',
  ];
}

// Garante compatibilidade com WhatsApp/celulares: H.264 (yuv420p) + AAC em MP4.
// Se o arquivo já está assim, não faz nada; senão reconverte com ffmpeg.
// Retorna true se reconverteu.
function ensureCompatible(file, log = () => {}) {
  const p = probe(file);
  if (!p || (p.videoOk && p.audioOk)) return false;

  log(`[Compat] Reconvertendo para H.264/AAC (original: ${p.v ? p.v.codec_name : '-'}/${p.a ? p.a.codec_name : '-'})...`);
  const tmp = file.replace(/\.[^.]+$/, '') + '.compat.mp4';
  const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', file, ...codecArgs(p), tmp], { encoding: 'utf8' });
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

// Nome de arquivo seguro no Windows/Linux (sem pasta e sem caracteres proibidos).
function safeBaseName(name) {
  const base = path.parse(path.basename(String(name || ''))).name;
  const clean = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
  return clean || 'video';
}

// Caminho que não sobrescreve nada: "nome.mp4", "nome (1).mp4", ...
function uniquePath(dir, base, ext) {
  let candidate = path.join(dir, base + ext);
  for (let i = 1; fs.existsSync(candidate); i++) candidate = path.join(dir, `${base} (${i})${ext}`);
  return candidate;
}

// Converte um vídeo local (.webm, .mkv, .mov ou .mp4) para MP4 no perfil WhatsApp (ver
// whatsappArgs). Sempre recodifica, mesmo que já seja H.264. Não apaga o original.
// `name` define o nome de saída (padrão: o nome do próprio arquivo); um .mp4 de origem
// vira "nome (WhatsApp).mp4".
// onProgress({ percent, seconds }): percent é null quando o arquivo não informa a duração,
// o que é comum em .webm gravados pelo navegador.
// Resolve com { ok, file, error }.
function convertToMp4(input, { out = DEFAULT_OUT, name, onLog = () => {}, onProgress = () => {} } = {}) {
  return new Promise((resolve) => {
    const p = probe(input);
    if (!p) return resolve({ ok: false, file: null, error: 'Não foi possível ler o arquivo. Ele é mesmo um vídeo?' });
    if (!p.v) return resolve({ ok: false, file: null, error: 'O arquivo não tem faixa de vídeo.' });

    fs.mkdirSync(out, { recursive: true });
    const srcName = name || input;
    let base = safeBaseName(srcName);
    if (/\.(mp4|m4v)$/i.test(srcName)) base += ' (WhatsApp)';
    const target = uniquePath(out, base, '.mp4');
    const tmp = target + '.part'; // extensão fora da lista: não aparece na interface durante a conversão
    const res = p.v.width && p.v.height ? ` ${p.v.width}x${p.v.height}` : '';
    onLog(`[Convert] ${p.v.codec_name}${res}/${p.a ? p.a.codec_name : '-'} -> WhatsApp (h264/aac): ${path.basename(target)}`);

    const args = ['-y', '-v', 'error', '-nostats', '-progress', 'pipe:1', '-i', input, ...whatsappArgs(), '-f', 'mp4', tmp];
    const child = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });

    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      for (const line of lines) {
        const m = /^out_time_us=(\d+)/.exec(line);
        if (!m) continue;
        const seconds = Number(m[1]) / 1e6;
        const percent = p.duration ? Math.min(99.9, (seconds / p.duration) * 100) : null;
        onProgress({ percent, seconds });
      }
    });
    let lastErr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.trim()) continue;
        lastErr = line;
        onLog(line);
      }
    });

    const fail = (error) => {
      try { fs.unlinkSync(tmp); } catch {}
      resolve({ ok: false, file: null, error });
    };
    child.on('error', (err) => fail(`Falha ao executar ffmpeg: ${err.message}`));
    child.on('close', (code) => {
      if (code !== 0) return fail(`A conversão falhou. ${lastErr}`.trim());
      try {
        fs.renameSync(tmp, target);
      } catch (err) {
        return fail(err.message);
      }
      const mb = fs.statSync(target).size / 1024 / 1024;
      onLog(`[Convert] Pronto: ${mb.toFixed(1)} MB.`);
      onProgress({ percent: 100, seconds: p.duration || 0 });
      resolve({ ok: true, file: target, error: null });
    });
  });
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
    console.error('     node video-dl.js --convert <arquivo.webm> [...] [--out pasta]');
    process.exit(1);
  }
  if (opts.convert) return convertFiles(opts);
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

// CLI --convert: cada argumento é um arquivo local. O MP4 vai para --out ou, sem ele, ao lado do original.
async function convertFiles(opts) {
  if (!checkBinary('ffmpeg') || !checkBinary('ffprobe')) {
    console.error('ffmpeg/ffprobe não encontrados no PATH. Instale com: winget install Gyan.FFmpeg');
    process.exit(1);
  }
  let failed = 0;
  for (const input of opts.urls) {
    console.log(`\n==> ${input}`);
    if (!fs.existsSync(input)) {
      failed++;
      console.error('Arquivo não encontrado.');
      continue;
    }
    let lastStep = -1;
    const r = await convertToMp4(input, {
      out: opts.outGiven ? opts.out : path.dirname(path.resolve(input)),
      onLog: (l) => console.log(l),
      onProgress: ({ percent }) => {
        if (percent === null || Math.floor(percent / 10) === lastStep) return;
        lastStep = Math.floor(percent / 10);
        console.log(`[Convert] ${lastStep * 10}%`);
      },
    });
    if (r.ok) console.log(`Salvo em ${r.file}`);
    else {
      failed++;
      console.error(r.error);
    }
  }
  console.log(`\nConcluído: ${opts.urls.length - failed}/${opts.urls.length} convertido(s).`);
  process.exit(failed ? 1 : 0);
}

if (require.main === module) main();

module.exports = { downloadVideo, convertToMp4, checkBinary, checkDependencies, ensureCompatible, cookiesFile, DEFAULT_OUT, IMPORTED_COOKIES };
