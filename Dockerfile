FROM oven/bun:1.4.0

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY src/ src/
COPY config/ config/
COPY evals/ evals/
COPY scripts/ scripts/

EXPOSE 4000

CMD ["bun", "run", "src/server.ts"]