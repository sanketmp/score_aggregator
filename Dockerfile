# The project has zero npm dependencies: it uses only Node's built-in
# node:http, node:sqlite and node:test. So there is no install step, no
# lockfile and no native build. The image is just Node plus the source.
FROM node:24-alpine

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY mocks ./mocks
COPY test ./test

# The SQLite file lives here so docker-compose can mount a named volume over it
# and prove that state survives a container restart.
RUN mkdir -p /app/data && chown -R node:node /app
USER node

ENV NODE_ENV=production \
    DB_PATH=/app/data/aggregator.db \
    PORT=3000

EXPOSE 3000

HEALTHCHECK --interval=5s --timeout=3s --start-period=3s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/server.js"]
