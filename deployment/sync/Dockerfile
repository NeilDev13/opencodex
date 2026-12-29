FROM oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d AS base
WORKDIR /opt/sync
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts
COPY cli.ts files.ts json.ts toml.ts codex.ts claude-code.ts claude-desktop.ts claude-agents.ts ./
USER bun
ENTRYPOINT ["bun", "/opt/sync/cli.ts"]

FROM base AS test
COPY *.test.ts ./
RUN bun test --isolate

FROM base AS runtime
