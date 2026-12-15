FROM node:22-alpine

LABEL org.opencontainers.image.title="gmv-google-shopping-feed-mcp" \
      org.opencontainers.image.description="Offline, zero-network MIT MCP server with 6 deterministic Google Shopping & Merchant Center feed QA, GS1 GTIN, title, disapproval, variant & BigInt tROAS tools" \
      org.opencontainers.image.url="https://gmv.dev/tools/gmv-google-shopping-feed-mcp" \
      org.opencontainers.image.source="https://github.com/gmvdotdev/google-shopping-feed-mcp" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="1.0.0" \
      io.modelcontextprotocol.server.name="dev.gmv/google-shopping-feed-mcp"

ENV NODE_ENV=production

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY src ./src
COPY bin ./bin

USER node

ENTRYPOINT ["node", "/app/bin/google-shopping-feed-mcp.mjs"]
