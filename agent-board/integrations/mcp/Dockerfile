FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
# The pinned base predates these Debian security fixes. Exact versions make an
# unavailable patch a build failure rather than silently retaining the old library.
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade \
        libpam0g=1.5.2-6+deb12u3 \
        libpam-modules=1.5.2-6+deb12u3 \
        libpam-modules-bin=1.5.2-6+deb12u3 \
        libpam-runtime=1.5.2-6+deb12u3 \
        zlib1g=1:1.2.13.dfsg-1+deb12u1 \
        libzstd1=1.5.4+dfsg2-5+deb12u1 \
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

