# Baixar Vídeos

Interface local (e app desktop) para baixar vídeos de Instagram, YouTube, X/Twitter, Facebook e outros sites suportados pelo [yt-dlp](https://github.com/yt-dlp/yt-dlp). Sem dependências npm em runtime: o servidor é Node puro.

- Barra de progresso e log em tempo real, com botão de copiar o log.
- Saída em **H.264 + AAC (MP4)**, compatível com WhatsApp. Se o site entregar outro codec, o vídeo é reconvertido com o ffmpeg.
- Lista de vídeos baixados: assistir, salvar, copiar o caminho e excluir.
- Conversão **para WhatsApp**: recodifica `.mp4`, `.webm`, `.mkv` ou `.mov` em um MP4 leve (H.264 Main + AAC, lado maior até 1280 px, até 30 fps, ~2,5 Mb/s) que o WhatsApp mostra no chat como vídeo, e não como documento. Envie do seu PC ou converta um vídeo da lista. O original é mantido.
- Login para conteúdo restrito: cookies de um navegador ou importação de um `cookies.txt`.

> **Aviso:** use apenas para conteúdo seu ou que você tenha permissão para salvar. Baixar vídeos pode violar os termos de uso dos sites e os direitos autorais dos criadores. Este projeto não tem relação com Instagram, YouTube, X ou Facebook.

## Requisitos

Node 18+, [yt-dlp](https://github.com/yt-dlp/yt-dlp) e [ffmpeg](https://ffmpeg.org) no PATH. No Windows:

```
winget install yt-dlp.yt-dlp
winget install yt-dlp.FFmpeg
```

## Uso

### Navegador (servidor local)

```
node server.js            # http://localhost:3000
PORT=4000 node server.js
```

Os vídeos ficam em `./downloads`. O servidor escuta apenas em `127.0.0.1`.

### Linha de comando

```
node video-dl.js <url> [<url> ...] [--out pasta] [--browser firefox] [--cookies cookies.txt]
node video-dl.js --convert gravacao.webm [...] [--out pasta]   # MP4 ao lado do original, ou em --out
```

### App desktop (Electron)

```
npm install
npm run app       # desenvolvimento
npm run dist      # gera o instalador .exe em dist/ (embute yt-dlp e ffmpeg do seu PATH)
```

No app instalado, os vídeos vão para `Vídeos\Baixar Videos`.

### Docker

```
cp .env.example .env      # ajuste HOST_DOWNLOADS_DIR
docker compose up -d --build
```

Abre em `http://localhost:3000`, exposto só na sua máquina. Dentro do container não há navegador, então para conteúdo com login use um `cookies.txt` (descomente o volume no `docker-compose.yml` ou importe pela página). A versão do yt-dlp fica fixa na imagem: use `docker compose build --no-cache` para atualizar.

## Login e YouTube

O YouTube costuma responder `429 Too Many Requests` / "Sign in to confirm you're not a bot" para acessos sem login. Escolha um navegador em que você esteja logado ou importe um `cookies.txt`.

- **Firefox** é a opção mais simples.
- **Chrome/Edge no Windows** frequentemente falham com `Could not copy Chrome cookie database`: o navegador trava o banco de cookies e versões recentes podem nem funcionar com o navegador fechado. Veja [yt-dlp#7271](https://github.com/yt-dlp/yt-dlp/issues/7271).
- O `cookies.txt` contém sua sessão: não o compartilhe nem o versione (já está no `.gitignore`).

## Estrutura

| Arquivo | Função |
|---|---|
| `video-dl.js` | download com yt-dlp, reconversão para H.264/AAC, conversão WebM→MP4, CLI |
| `server.js` | servidor HTTP e API (`/api/download`, `/api/convert`, `/api/files`, `/api/cookies`) |
| `public/index.html` | interface |
| `main.js` | janela Electron |
| `scripts/prepare-bin.js` | copia yt-dlp/ffmpeg/ffprobe do PATH para `bin/` antes do build |

## Licenças de terceiros

O yt-dlp é Unlicense. O instalador embute um build GPL do ffmpeg: se for distribuí-lo, revise essa licença.
