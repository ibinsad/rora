FROM oven/bun:1

WORKDIR /app

COPY package.json ./
RUN bun install --frozen-lockfile || bun install

COPY src/ src/
COPY config/ config/
COPY evals/ evals/
COPY scripts/ scripts/

EXPOSE 4000

CMD ["bun", "run", "src/server.ts"]