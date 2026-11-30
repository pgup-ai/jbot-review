# node 24 matches cursor-agent's bundled Node major, so it shares the system node (see cursor stage).
FROM node:24-bookworm-slim AS node-base
ARG GIT_VERSION=2.56.0

FROM node-base AS git-build
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl xz-utils build-essential libcurl4-openssl-dev libssl-dev libexpat1-dev libpcre2-dev zlib1g-dev \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /tmp/git
RUN curl -fsSL "https://www.kernel.org/pub/software/scm/git/git-${GIT_VERSION}.tar.xz" -o git.tar.xz \
  && echo "26c56c296b38c0695b26fa95f475f1d01704d2d38e73465ca30b0b2f5dc789d3  git.tar.xz" | sha256sum -c - \
  && tar -xJf git.tar.xz --strip-components=1 \
  && make -j"$(nproc)" prefix=/usr/local USE_LIBPCRE2=YesPlease NO_GETTEXT=YesPlease NO_TCLTK=YesPlease NO_RUST=YesPlease INSTALL_STRIP=-s INSTALL_SYMLINKS=YesPlease DESTDIR=/opt/git install

FROM node-base AS base
COPY --from=git-build /opt/git/usr/local/ /usr/local/
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl libexpat1 libpcre2-8-0 perl liberror-perl \
  && rm -rf /var/lib/apt/lists/* \
  && test "$(git --version)" = "git version ${GIT_VERSION}"

# Retry npm fetches so a transient registry ECONNRESET doesn't fail the build.
RUN npm config set fetch-retries 5 \
  && npm config set fetch-retry-mintimeout 20000 \
  && npm config set fetch-retry-maxtimeout 120000

WORKDIR /app
EXPOSE 3000
ENTRYPOINT ["node", "/app/dist/app/server.js"]

# DeepSeek Harness for opencode DeepSeek models, pruned to what its headless review profile loads
# (@vscode holds the ripgrep behind grep and stays); same-version nested zod copies become links.
FROM base AS dsh-tools
RUN npm install -g @deepseek-ai/dsh@0.2.2-rc.1 \
  && npm cache clean --force \
  && cd /usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules \
  && rm -rf @deepseek-ai/libreoffice-kit* @deepseek-ai/dsh-client-ui-* @deepseek-ai/dsh-web-frontend \
    @deepseek-ai/dsh-experimental-inspector sherpa-onnx* @img sharp @opentelemetry protobufjs node-pty \
    @xterm @anthropic-ai @google @smithy @aws-sdk @mixmark-io @modelcontextprotocol @agentclientprotocol fontkit \
  && for dir in $(find "$PWD" -mindepth 3 -path '*/node_modules/zod' -type d); do \
    first="/tmp/zod-$(node -p "require('$dir/package.json').version")"; \
    if [ -L "$first" ]; then rm -rf "$dir" && ln -s "$(readlink "$first")" "$dir"; else ln -s "$dir" "$first"; fi; \
  done \
  && rm -f /tmp/zod-* \
  && dsh --version

# opencode is the most often bumped pin, so it installs aside and each image copies it in after
# its other CLIs: a bump then leaves those layers cached. Moving the package out breaks its bin
# links, which is how the find picks exactly those links.
# opencode's npm package installs several builds of its binary (~240MB each) and hard-links
# one to bin/opencode.exe; the image keeps that one.
FROM base AS opencode-cli
RUN npm install -g @opencode/cli@2.3.2 \
  && npm cache clean --force \
  && cd /usr/local/lib/node_modules/@opencode/cli \
  && for b in node_modules/@opencode/cli-linux-*/bin/opencode; do \
    [ "$b" -ef bin/opencode.exe ] || rm -rf "${b%/bin/opencode}"; \
  done \
  && opencode --version \
  && mkdir -p /cli/bin /cli/lib/node_modules \
  && mv /usr/local/lib/node_modules/@opencode /cli/lib/node_modules/ \
  && find /usr/local/bin -xtype l -exec mv -t /cli/bin {} +

# Mistral Vibe CLI (vibe provider). uv provisions the Python 3.14 Vibe's README
# pins; tool and interpreter live under /opt so the binary works for the
# per-session HOME jbot sets. Staged under /vibe the same way as opencode.
FROM base AS vibe-tools
COPY --from=ghcr.io/astral-sh/uv:0.12.1@sha256:cf4eedcaa81655197f625739489effcbe71b61ceb1506f332c3facae5deceded /uv /usr/local/bin/uv
RUN UV_TOOL_DIR=/opt/uv/tools UV_TOOL_BIN_DIR=/usr/local/bin UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    uv tool install --python 3.14 mistral-vibe==3.1.5 \
  && rm -rf /root/.cache/uv \
  && vibe --version \
  && mkdir -p /vibe/opt /vibe/usr/local/bin \
  && mv /opt/uv /vibe/opt/ \
  && mv /usr/local/bin/uv /vibe/usr/local/bin/ \
  && find /usr/local/bin -xtype l -exec mv -t /vibe/usr/local/bin {} +

# Dependencies and the bundle are separate stages so each image copies them as separate layers:
# a source-only build then changes the dist layer alone. --link keeps a copied layer's digest
# when an earlier layer changes.
FROM base AS deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM deps AS opencode-deps
RUN npm uninstall --omit=dev --ignore-scripts @qoder-ai/qoder-agent-sdk @symma/client @symma/protocol \
  && npm cache clean --force

FROM base AS dist
COPY dist/ ./dist/
RUN test -s /app/dist/local/index.js

FROM base AS slim
COPY --link --from=vibe-tools /vibe/ /
RUN vibe --version
COPY --link --from=dsh-tools /usr/local/lib/node_modules/@deepseek-ai /usr/local/lib/node_modules/@deepseek-ai
RUN ln -s ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh && dsh --version
COPY --link --from=opencode-cli /cli/ /usr/local/
RUN opencode --version
COPY --link --from=deps /app /app
COPY --link --from=dist /app/dist /app/dist
ENV JBOT_IMAGE_VARIANT=slim

FROM base AS opencode
COPY --link --from=dsh-tools /usr/local/lib/node_modules/@deepseek-ai /usr/local/lib/node_modules/@deepseek-ai
RUN ln -s ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh && dsh --version
# Use the amd64 baseline binary so runners without AVX2 work too.
RUN npm install -g @opencode/cli-linux-x64-baseline@2.3.2 \
  && ln -s /usr/local/lib/node_modules/@opencode/cli-linux-x64-baseline/bin/opencode /usr/local/bin/opencode \
  && npm cache clean --force \
  && opencode --version
COPY --link --from=opencode-deps /app /app
COPY --link --from=dist /app/dist /app/dist
ENV JBOT_IMAGE_VARIANT=opencode

# Keep the default target full for existing docker build callers and dogfooding.
FROM base AS full
# Devin CLI (optional devin provider); strip the installer's interactive setup step.
ARG DEVIN_CLI_VERSION=3000.14.30821
RUN curl -fsSL "https://static.devin.ai/cli/${DEVIN_CLI_VERSION}/setup.sh" -o /tmp/devin-install.sh \
  && echo "1b7702037520af35610fc88db0da05f169935f4a116a2b99bf36a27fe456259e  /tmp/devin-install.sh" | sha256sum -c - \
  && grep -q '"\$VERSION_DIR/bin/\$COMPILED_BIN_NAME" setup' /tmp/devin-install.sh \
  && sed '/"\$VERSION_DIR\/bin\/\$COMPILED_BIN_NAME" setup/d' /tmp/devin-install.sh > /tmp/devin-install-no-setup.sh \
  && ! grep -q '"\$VERSION_DIR/bin/\$COMPILED_BIN_NAME" setup' /tmp/devin-install-no-setup.sh \
  && bash /tmp/devin-install-no-setup.sh \
  && test -x /root/.local/bin/devin \
  && /root/.local/bin/devin --version | grep -Fq "devin ${DEVIN_CLI_VERSION} " \
  && rm -f /tmp/devin-install.sh /tmp/devin-install-no-setup.sh

ENV PATH="/root/.local/bin:${PATH}"
ENV JBOT_IMAGE_VARIANT=full

# Depot's env-file may replace PATH; keep Devin on the default executable path.
RUN ln -s /root/.local/bin/devin /usr/local/bin/devin \
  && env PATH=/usr/local/bin:/usr/bin:/bin devin --version >/dev/null

# Kilo likewise installs four builds of its binary (~200MB each) and links one to bin/.kilo.
RUN npm install -g cline@3.0.65 @xai-official/grok@0.2.94 @kilocode/cli@7.3.54 @agentclientprotocol/codex-acp@1.1.7 \
  && npm cache clean --force \
  && cd /usr/local/lib/node_modules/@kilocode/cli \
  && for b in node_modules/@kilocode/cli-linux-*/bin/kilo; do \
    [ "$b" -ef bin/.kilo ] || rm -rf "${b%/bin/kilo}"; \
  done \
  && cline --version \
  && grok --version \
  && kilo --version \
  && codex-acp --version

# Keep Qoder in its own layer: its package is large enough to push the combined
# multi-CLI npm install over common Docker Desktop memory limits.
RUN npm install -g @qoder-ai/qodercli@1.0.43 \
  && npm cache clean --force \
  && qodercli --version

# DimAgent, likewise in its own layer. Its linux-x64 binary unpacks to ~305MB —
# the largest single CLI here, ahead of kilo (203MB) and opencode (170MB), and
# roughly a third of the image's CLI payload. Smoke-tested with `dim version`:
# `dim --help` is not a help flag and falls through to reading stdin.
RUN npm install -g dimcode@0.3.15 \
  && npm cache clean --force \
  && DIMCODE_DISABLE_AUTOUPDATE=1 dim version

# Cursor CLI (optional cursor provider); installer saved to disk, not piped to bash
# (auditable). Dedup: cursor bundles its own Node — when majors match, symlink it to
# the system node; fail the build if a future cursor bundles a different major.
RUN set -eux; \
  curl -fsSL https://cursor.com/install -o /tmp/cursor-install.sh; \
  bash /tmp/cursor-install.sh; \
  test -x /root/.local/bin/cursor-agent; \
  cnode="$(ls -d /root/.local/share/cursor-agent/versions/*/node)"; \
  [ -f "$cnode" ] || { echo "ERROR: expected exactly one cursor node binary, got: $cnode" >&2; exit 1; }; \
  cmaj="$("$cnode" --version | sed 's/^v//; s/\..*//')"; \
  smaj="$(node --version | sed 's/^v//; s/\..*//')"; \
  if [ "$cmaj" != "$smaj" ]; then \
    echo "ERROR: cursor bundles Node $cmaj but the base image is Node $smaj; bump the base to node:$cmaj-slim or drop this dedup" >&2; \
    exit 1; \
  fi; \
  rm -f "$cnode"; \
  ln -s /usr/local/bin/node "$cnode"; \
  /root/.local/bin/cursor-agent --help >/dev/null; \
  rm -f /tmp/cursor-install.sh
RUN ln -s /root/.local/bin/cursor-agent /usr/local/bin/cursor-agent \
  && env PATH=/usr/local/bin:/usr/bin:/bin cursor-agent --help >/dev/null

# The opt-in Cline SDK verifier (JBOT_CLINE_SDK_VERIFIER) runs where Cline does, so slim
# skips it. Same pin as package.json; the linked scope resolves its deps from the prefix.
RUN npm install --prefix /opt/cline-sdk --omit=dev --ignore-scripts @cline/sdk@0.0.86 \
  && npm cache clean --force

RUN npm install -g command-code@1.91.1 \
  && npm cache clean --force \
  && command-code --no-auto-update --version

COPY --link --from=vibe-tools /vibe/ /
RUN vibe --version
COPY --link --from=dsh-tools /usr/local/lib/node_modules/@deepseek-ai /usr/local/lib/node_modules/@deepseek-ai
RUN ln -s ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh && dsh --version
COPY --link --from=opencode-cli /cli/ /usr/local/
RUN opencode --version

COPY --link --from=deps /app /app
RUN ln -s /opt/cline-sdk/node_modules/@cline /app/node_modules/@cline
COPY --link --from=dist /app/dist /app/dist
