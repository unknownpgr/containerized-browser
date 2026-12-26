# chrome-base builds the desktop environment for a deliberate Chrome update.
# scripts/build-base.sh publishes this target separately.
FROM node:20-bookworm-slim AS chrome-base

# Chrome comes from Google's signed apt repository (apt verifies the signature).
# The repository and its key — including the copies Chrome's install script adds
# for its own updates — are removed afterwards, so nothing in the image can
# upgrade Chrome later.
# xvfb: the virtual screen Chrome runs on (it also brings Mesa for WebGL).
# x11-utils: xprop, which gives that screen a taskbar-sized work area.
# fonts-noto-cjk: Korean/Japanese/Chinese — without it Hangul renders as tofu (□).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub -o /usr/share/keyrings/google-linux.asc \
 && echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/google-linux.asc] https://dl.google.com/linux/chrome/deb/ stable main' \
      > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends \
      google-chrome-stable \
      xvfb \
      x11-utils \
      fonts-liberation \
      fonts-noto-cjk \
      fonts-noto-color-emoji \
 && rm -f /etc/apt/sources.list.d/google-chrome.* /usr/share/keyrings/google-* /etc/cron.daily/google-chrome \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

# helper compiles the namespace and Landlock launchers for the runtime.
FROM golang:1.27.5@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS helper
COPY src/lib/loopback.c src/lib/guard.c /
RUN gcc -static -Os -s -Wall -Werror -o /loopback /loopback.c \
 && gcc -static -Os -s -Wall -Werror -o /guard /guard.c

# runtime uses the published Chrome base pinned by scripts/build-base.sh.
# BuildKit skips the independent chrome-base stage during ordinary releases.
FROM unknownpgr/containerized-browser-base:chrome-158.0.8127.36@sha256:5aae932a29ef2eabe43f03b7add64323434d6f15a3eb64cbaa8c51537b5802a4 AS runtime

ENV CHROME_BIN=/usr/bin/google-chrome
COPY src/chrome-policies.json /etc/opt/chrome/policies/managed/containerized-browser.json
ENV NODE_ENV=production

WORKDIR /app
# exact dependency versions from the lockfile
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY --from=helper /loopback /guard /app/
RUN mkdir -p /state && chown node:node /state
USER node
COPY GUIDE.md ./

# Release version (vN), injected by scripts/release.sh — see AGENTS.md. Kept
# last so a version bump doesn't invalidate the cached npm layer above.
ARG VERSION=dev
ENV CB_VERSION=$VERSION
LABEL org.opencontainers.image.version=$VERSION \
      org.opencontainers.image.source=https://github.com/unknownpgr/containerized-browser

EXPOSE 8080
CMD ["node", "src/server.js"]
