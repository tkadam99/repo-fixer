FROM node:20-slim

RUN npm install --global --no-audit --no-fund jest@30.2.0 \
    && npm cache clean --force \
    && groupadd --gid 10001 sandbox \
    && useradd --uid 10001 --gid sandbox --create-home sandbox

WORKDIR /workspace
USER sandbox:sandbox
