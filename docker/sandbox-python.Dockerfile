FROM python:3.11-slim

RUN pip install --no-cache-dir pytest==8.4.2 \
    && groupadd --gid 10001 sandbox \
    && useradd --uid 10001 --gid sandbox --create-home sandbox

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTEST_ADDOPTS="-o cache_dir=/tmp/pytest-cache"

WORKDIR /workspace
USER sandbox:sandbox
