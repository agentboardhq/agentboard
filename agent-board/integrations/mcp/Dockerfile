FROM node:24-bookworm-slim
WORKDIR /adapter
COPY package*.json LICENSE.md ./
RUN npm ci --omit=dev
COPY server.mjs adapter.mjs http-server.mjs ca-check.mjs task-receipts.mjs inbox-hint.mjs ./
USER node
ENTRYPOINT ["node","server.mjs"]

