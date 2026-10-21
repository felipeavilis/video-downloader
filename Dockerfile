FROM node:22-bookworm-slim

# ffmpeg (mesclar/reconverter) + yt-dlp (binário standalone, não precisa de Python)
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux -o /usr/local/bin/yt-dlp \
 && chmod +x /usr/local/bin/yt-dlp \
 && printf -- '--js-runtimes node\n' > /etc/yt-dlp.conf

WORKDIR /app
COPY package.json video-dl.js server.js ./
COPY public ./public

ENV HOST=0.0.0.0 \
    PORT=3000 \
    DOWNLOADS_DIR=/downloads

RUN mkdir -p /downloads && chown -R node:node /downloads /app
USER node

EXPOSE 3000
CMD ["node", "server.js"]
