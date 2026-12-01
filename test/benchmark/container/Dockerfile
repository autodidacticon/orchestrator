# Build with this directory as the entire context. No evaluator checkout enters the image.
FROM node:22-slim
ARG CODEX_VERSION=0.171.0
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates ripgrep \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global "@openai/codex@${CODEX_VERSION}" \
    && codex --version
ENV GIT_AUTHOR_NAME=Benchmark GIT_AUTHOR_EMAIL=benchmark@invalid \
    GIT_COMMITTER_NAME=Benchmark GIT_COMMITTER_EMAIL=benchmark@invalid
