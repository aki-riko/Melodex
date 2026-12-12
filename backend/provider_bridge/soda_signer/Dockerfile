# 汽水音乐签名服务：Linux 容器里用 Wine 运行 Windows 版 Node，加载 bdms.node。
#
# 为什么要 Wine：签名只能由官方客户端的 bdms.node（N-API，Windows PE）生成，
# 汽水没有 Linux 客户端。2026-12-12 实测 Wine 10.0 + Node 24.18.0 能加载它，
# 签名被上游接受（搜索/取址/歌词全通）。
#
# 镜像里**不含**任何字节的专有二进制。bdms.node 与 metasecml.dll 由部署方从
# 官方客户端自行复制，运行时只读挂载到 /bdms（见 README.md）。
#
# 构建（仓库根目录）：
#   docker build -f backend/provider_bridge/soda_signer/Dockerfile -t melodex-soda-signer .
ARG IMAGE_PREFIX=docker.io/library

FROM ${IMAGE_PREFIX}/debian:trixie-slim

USER root

# Windows 版 Node：只取 node.exe，按官方 SHASUMS256 校验。
# 升级时两个值一起改：https://nodejs.org/dist/v<版本>/SHASUMS256.txt 里的 win-x64.zip 一行。
ARG NODE_VERSION=24.18.0
ARG NODE_SHA256=0ae68406b42d7725661da979b1403ec9926da205c6770827f33aac9d8f26e821

ENV DEBIAN_FRONTEND=noninteractive \
    WINEDEBUG=-all \
    WINEPREFIX=/home/signer/.wine \
    WINEARCH=win64

RUN apt-get update \
    && apt-get install -y --no-install-recommends wine wine64 ca-certificates curl unzip \
    && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    mkdir -p /opt/node; \
    curl -fsSL -o /tmp/node.zip "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-win-x64.zip"; \
    echo "${NODE_SHA256}  /tmp/node.zip" | sha256sum -c -; \
    unzip -j -q /tmp/node.zip "node-v${NODE_VERSION}-win-x64/node.exe" -d /opt/node; \
    rm -f /tmp/node.zip; \
    apt-get purge -y unzip; apt-get autoremove -y

RUN useradd --create-home --uid 10002 signer \
    && mkdir -p /bdms /state \
    && chown signer:signer /state

COPY backend/provider_bridge/soda_signer/signer.mjs /opt/soda-signer/signer.mjs
COPY backend/provider_bridge/soda_signer/entrypoint.sh /opt/soda-signer/entrypoint.sh
RUN chmod 0755 /opt/soda-signer/entrypoint.sh

USER signer
# Wine 前缀（772MB，几乎全是 /usr/lib/.../wine 的复制品）不在构建期生成，
# 由入口脚本在容器首次启动时初始化（实测 7 秒）。打进镜像会让镜像从约 1.8GB 涨到 2.6GB。

ENV MELODEX_SODA_HOST=0.0.0.0 \
    MELODEX_SODA_PORT=8765 \
    MELODEX_SODA_BDMS=/bdms \
    MELODEX_SODA_STATE_DIR=/state

EXPOSE 8765
VOLUME ["/state"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD curl -fsS -H "X-Melodex-Signer-Token: ${MELODEX_SODA_TOKEN}" "http://127.0.0.1:${MELODEX_SODA_PORT}/health" >/dev/null || exit 1

ENTRYPOINT ["/opt/soda-signer/entrypoint.sh"]
