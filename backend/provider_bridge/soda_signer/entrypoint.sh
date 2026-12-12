#!/bin/sh
# 容器入口：检查挂载的二进制，再用 Wine 启动 signer.mjs。
# 参数与端口全部走环境变量（MELODEX_SODA_*），signer.mjs 自己读取。
set -eu

BDMS_DIR="${MELODEX_SODA_BDMS:-/bdms}"
for file in bdms.node metasecml.dll; do
  if [ ! -f "${BDMS_DIR}/${file}" ]; then
    echo "[soda-signer] 缺少 ${BDMS_DIR}/${file}" >&2
    echo "[soda-signer] 请从官方汽水音乐 Windows 客户端的 resources/app.asar.unpacked/ 复制 bdms.node 与 metasecml.dll，并挂载到 ${BDMS_DIR}" >&2
    exit 2
  fi
done

if [ -z "${MELODEX_SODA_TOKEN:-}" ]; then
  echo "[soda-signer] 必须设置 MELODEX_SODA_TOKEN（容器内绑定 0.0.0.0）" >&2
  exit 2
fi

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/xdg-signer}"
mkdir -p "${XDG_RUNTIME_DIR}" && chmod 0700 "${XDG_RUNTIME_DIR}"

# 首次启动初始化 Wine 前缀（约 7 秒）；容器重启复用，重建容器重新生成。
if [ ! -f "${WINEPREFIX}/system.reg" ]; then
  echo "[soda-signer] 初始化 Wine 前缀 ${WINEPREFIX}" >&2
  wineboot --init >/dev/null 2>&1
  wineserver --wait
fi

# Wine 里的 Node 看到的是 Windows 路径：Linux 根目录映射为 Z:。
to_win() { printf 'Z:%s' "$1" | tr '/' '\\'; }

export MELODEX_SODA_BDMS="$(to_win "${BDMS_DIR}")"
export MELODEX_SODA_STATE_DIR="$(to_win "${MELODEX_SODA_STATE_DIR:-/state}")"

# Wine 下的 Node 打不开管道类型的 stdout/stderr（启动即 `Error: open EBADF`），
# 而 docker 日志恰好是管道。所以 Node 写普通文件，再用 tail 转到容器日志。
LOG_FILE=/tmp/soda-signer.log
: > "${LOG_FILE}"
tail -n +1 -F "${LOG_FILE}" &
TAIL_PID=$!

wine /opt/node/node.exe "$(to_win /opt/soda-signer/signer.mjs)" >> "${LOG_FILE}" 2>&1 &
NODE_PID=$!

stop() { kill -TERM "${NODE_PID}" 2>/dev/null || true; }
trap stop TERM INT

set +e
wait "${NODE_PID}"
code=$?
# trap 打断 wait 时进程可能还没退出，再等一次拿真实退出码。
if kill -0 "${NODE_PID}" 2>/dev/null; then
  wait "${NODE_PID}"
  code=$?
fi
sleep 0.3
kill "${TAIL_PID}" 2>/dev/null || true
wineserver -k 2>/dev/null || true
exit "${code}"
