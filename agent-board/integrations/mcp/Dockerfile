FROM node:24-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143
# The pinned base predates these Debian security fixes. Exact versions make an
# unavailable patch a build failure rather than silently retaining the old library.
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade \
        libzstd1=1.5.7+dfsg-1+deb13u1 \
        login.defs=1:4.17.4-2+deb13u1 \
        passwd=1:4.17.4-2+deb13u1 \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /adapter
COPY package*.json LICENSE.md ./
# Runtime starts Node directly. Keeping npm's separate dependency tree would
# ship unused package-management code and its vulnerabilities in every adapter.
RUN npm ci --omit=dev \
    && npm cache clean --force \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
COPY server.mjs adapter.mjs http-server.mjs ca-check.mjs task-receipts.mjs inbox-hint.mjs ./
USER node
ENTRYPOINT ["node","server.mjs"]

