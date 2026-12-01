# syntax=docker/dockerfile:1

# Node 24 ships node:sqlite, which the session lookup needs.
FROM node:24-bookworm-slim

# Pin the CLI: the free-tier gate is tied to the client shape of a specific
# build. Bump this deliberately after re-testing, not because upstream moved.
ARG OPENCODE_VERSION=2.0.29

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*

USER node
WORKDIR /home/node

# The CLI never answers requests here, it only mints session ids. Install as the
# runtime user so the binary and its data directory stay writable.
RUN curl -fsSL https://opencode.ai/v2/install \
      | bash -s -- --version "${OPENCODE_VERSION}" --no-modify-path \
 && mkdir -p /home/node/.local/share/opencode \
             /home/node/.local/share/opencode-openai-bridge

ENV PATH="/home/node/.opencode/bin:${PATH}" \
    OPENCODE_DISABLE_AUTOUPDATE=1 \
    HOST=0.0.0.0 \
    PORT=8787 \
    NODE_ENV=production

COPY --chown=node:node package.json pnpm-lock.yaml ./
RUN corepack pnpm@12.16.1 install --prod --frozen-lockfile
COPY --chown=node:node src ./src

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.mjs"]
