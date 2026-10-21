// Copia yt-dlp, ffmpeg e ffprobe (instalados no PATH via winget) para ./bin,
// de onde o electron-builder os embute no app (extraResources).
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const BIN_DIR = path.join(__dirname, '..', 'bin');
fs.mkdirSync(BIN_DIR, { recursive: true });

for (const name of ['yt-dlp', 'ffmpeg', 'ffprobe']) {
  const dest = path.join(BIN_DIR, `${name}.exe`);
  if (fs.existsSync(dest)) {
    console.log(`ok: ${name}.exe já está em bin/`);
    continue;
  }
  const r = spawnSync('where', [name], { encoding: 'utf8' });
  const found = r.status === 0 && r.stdout.split(/\r?\n/).find(Boolean);
  if (!found) {
    console.error(`Não encontrei ${name} no PATH. Instale com winget (yt-dlp.yt-dlp e yt-dlp.FFmpeg).`);
    process.exit(1);
  }
  // realpath resolve o atalho do WinGet (Links\*.exe) para o executável real
  fs.copyFileSync(fs.realpathSync(found), dest);
  console.log(`copiado: ${name}.exe`);
}
