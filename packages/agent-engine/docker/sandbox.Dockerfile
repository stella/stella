# Cloud agent-sandbox image. Ships the codex harness CLI so the
# TanStack sandbox can spawn `codex app-server` inside an
# isolated container. The model credential (CODEX_API_KEY) and the scoped
# stella MCP token are injected at run time by the engine — never baked here.
#
# Build:
#   docker build -f packages/agent-engine/docker/sandbox.Dockerfile \
#     -t stella/agent-sandbox:dev packages/agent-engine/docker
#
FROM node:26.13.1-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5

# Pin the harness CLI. Bump deliberately; the pinned-content CI check and the
# engine both assume a known codex surface.
ARG CODEX_VERSION=0.167.0

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @openai/codex@${CODEX_VERSION} \
  && npm cache clean --force

# Non-root: the agent process never needs root inside the sandbox. Create the
# workspace explicitly so its ownership does not depend on builder-specific
# WORKDIR behavior.
RUN useradd --uid 10000 --create-home --shell /bin/bash agent \
  && mkdir -p /workspace \
  && chown agent:agent /workspace
USER agent
WORKDIR /workspace

# Sanity: the harness must be on PATH for the adapter's spawn to resolve.
RUN codex --version
