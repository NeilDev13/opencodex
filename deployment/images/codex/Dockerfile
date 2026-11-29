FROM debian:bookworm-slim AS fetch

ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl

# The exact platform variants of @openai/codex, pinned to npm dist.integrity.
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) arch=x64; triple=x86_64-unknown-linux-musl; \
        sha512=609aba5b3dcf1575792d9d0e41cdffa3e829337a4b990ffc9fcb8cdb317f9b43bff33103fae48f4fc2e7d4a191aea47c43a7a89fd61d5a586e780ba755367e7a ;; \
      arm64) arch=arm64; triple=aarch64-unknown-linux-musl; \
        sha512=a8b1f955d79390f9649d680a914d7522518ccb2c4a5e9f6f723eb99626d3dd9a783f72adee011b2b86035e50c1a96b40d3df9f1a7214a56111b3a05a368f3a0c ;; \
      *) echo "Unsupported target architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl --fail --silent --show-error --location --retry 3 \
      "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-linux-$arch.tgz" \
      --output /tmp/codex.tgz; \
    printf '%s  %s\n' "$sha512" /tmp/codex.tgz | sha512sum --check --strict; \
    mkdir -p /opt/codex; \
    tar -xzf /tmp/codex.tgz -C /opt/codex --strip-components=3 "package/vendor/$triple"; \
    test -x /opt/codex/bin/codex; \
    test -x /opt/codex/bin/codex-code-mode-host; \
    test -x /opt/codex/codex-path/rg; \
    test -x /opt/codex/codex-resources/bwrap; \
    test -x /opt/codex/codex-resources/voice/bin/codex-voice-host; \
    test -s /opt/codex/codex-package.json; \
    printf '0.172.0-%s\n' "$TARGETARCH" > /opt/codex/.supplier-release; \
    rm /tmp/codex.tgz

FROM debian:bookworm-slim

LABEL org.opencontainers.image.title="OpenAI Codex CLI supplier"

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 bun \
    && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash bun \
    && install -d -o 1000 -g 1000 /opt/shared-codex /opt/shared-codex/bin \
        /opt/shared-codex/releases /home/bun/.codex /workspace

COPY --from=fetch /opt/codex /opt/codex
COPY --chmod=0755 entrypoint.sh /usr/local/bin/codex-supplier-entrypoint

ENV HOME=/home/bun \
    CODEX_HOME=/home/bun/.codex \
    PATH=/opt/shared-codex/bin:/opt/codex/codex-path:/usr/local/bin:/usr/bin:/bin

WORKDIR /workspace
USER 1000:1000
RUN test "$(/opt/codex/bin/codex --version)" = "codex-cli 0.172.0"
ENTRYPOINT ["/usr/local/bin/codex-supplier-entrypoint"]