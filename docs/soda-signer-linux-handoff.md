# 交接：汽水音乐签名服务的 Linux 化（2026-12-12）

## 一句话现状

汽水音乐搜索已在生产（192.168.1.110）恢复，但签名服务跑在**开发机 Windows（192.168.1.8:8765）**。
Melodex 是 Linux 自托管项目，这个依赖不可接受，**需要改成能在 Linux 上部署，或者摘掉汽水源**。
用户已明确指出这一点；下一步做哪条路还没定（见「待决策」）。

## 背景（为什么需要签名）

- 汽水从 **2026-08-09** 起校验 `api.qishui.com` 下 `/luna/*` 请求的 `X-Helios` / `X-Medusa` 请求头。
  没有这两个头时服务器回 `200` + 0 字节，表现就是「搜不出歌」。这和登录、会员、cookie 都无关。
- 这两个头由官方客户端里的 N-API 模块 `bdms.node`（依赖 `metasecml.dll`）生成，
  导出函数是 `init({deviceId})` 和 `generateHttpSignatureHeaders(url, headerLines)`。
  它是加固过的专有二进制，纯 Python 写不出来。
- 汽水只发 Windows / macOS 客户端，**没有 Linux 版**，`bdms.node` 是 Windows PE。

## 已完成（都在 master）

| 提交 | 内容 |
|---|---|
| `531d2ac` | 原生汽水源 `backend/provider_bridge/soda_source.py`（搜索 / 按 ID 取址 / KRC→LRC 歌词）；签名服务 `backend/provider_bridge/soda_signer/`（`signer.mjs` + `run-signer.ps1` + README）；`app.py` 接入；Go 侧 soda 走按 ID 取址；Subsonic 在线流对汽水先下载再解密；`quality_cache` 的哈希不再包含 `play_auth` |
| `9653de0` | AGENTS.md 记录生产迁到 110 与签名服务的部署状态 |

签名服务接口（`signer.mjs`）：
- `GET /health` → `{ok, device_id}`
- `POST /sign` `{url, header_lines}` → `{headers:{...}, device_id}`
- 绑定非回环地址时必须设 token，请求头 `X-Melodex-Signer-Token`。
- 设备号持久化在 bdms 目录的 `device.json`。

provider 读取的环境变量：`MELODEX_SODA_SIGNER_URL`、`MELODEX_SODA_SIGNER_TOKEN`
（可选：`MELODEX_SODA_VERSION` / `MELODEX_SODA_VERSION_CODE`）。
未配置时汽水源抛出明确错误，不会静默返回空列表；`/health` 的 `sources.soda.signer_configured` 能看到配置状态。

## 生产当前状态（110，`/opt/melodex-src`）

- 容器：`melodex` = `ghcr.io/aki-riko/melodex:edge`，`melodex-provider` = `ghcr.io/aki-riko/melodex-provider:edge`，都健康。
- `.env`：`MELODEX_IMAGE` 已从 `melodex:latest` 改为 `ghcr.io/aki-riko/melodex:edge`；
  新增 `MELODEX_SODA_SIGNER_URL=http://192.168.1.8:8765` 和 `MELODEX_SODA_SIGNER_TOKEN`（值不在仓库里，不要回显）。
- `docker-compose.override.yml`：provider 增加了上面两个变量的映射（110 的 base compose 是旧版，没有这两行）。
- 备份：同目录下的 `.env.bak.<时间戳>` 和 `docker-compose.override.yml.bak.<时间戳>`。
- 生产实测（provider 容器内调 sidecar）：搜「晴天」返回 5 首，全部带 url 和 play_auth；`/v1/resolve` 返回 m4a 和 play_auth；`/v1/lyric` 返回 4811 字节逐字 LRC。应用日志里没有 panic、fatal 或 soda 相关报错。
- **未验证**：没有在 PWA 里登录后实际点播放和下载。

## 开发机上的残留（交接人注意）

- `C:\Users\Kotori\melodex-soda-signer\`：`bdms.node`、`metasecml.dll`（从官方客户端 3.9.0 复制）、`run.ps1`、`token.txt`（签名 token，**敏感**）、`device.json`。
- 签名服务当前以后台进程运行（`node signer.mjs --host 0.0.0.0 --port 8765`），开发机重启后会消失，届时生产汽水源会报「签名服务不可达」，其他源不受影响。
- 逆向用的临时文件在 `.claude/tmp/qishui-reverse/`（官方安装包和解包目录，约 600MB），已被 git 忽略，确认不需要后可以删掉。
- 防火墙：没有专门加规则，110 访问 `192.168.1.8:8765` 实测能通。

## 待决策：Linux 上怎么办

| 方案 | 做法 | 风险 / 代价 |
|---|---|---|
| A. Wine 容器（推荐先实测） | 在 Linux 容器里用 Wine 跑 Windows 版 Node，加载 `bdms.node`，把 `signer.mjs` 原样跑起来，和 provider 一起部署在 NAS 上 | 镜像大（Wine 约 1GB）；`bdms.node` 有加固，可能被 Wine 兼容性卡住；需要实测才知道 |
| B. 摘除汽水源 | 从 `defaultProviderNames` 去掉 soda；代码保留为可选能力，默认不启用；撤掉生产 `.env` 和 override 里的两个变量 | 失去汽水曲库（以 UGC 和翻唱为主，影响有限） |
| C. 保持现状 | 继续依赖一台 Windows 机器 | 不符合 Linux 自托管定位，不建议长期保留 |
| D. 纯算法复刻 | 逆向 `bdms.node` 的签名算法，用 Python 重写 | 工作量和失效风险都最高，字节系签名会频繁更新，不建议 |

方案 A 的实测步骤（**不要动生产容器**）：
1. 在 110 上起一个临时容器（例如基于 `scottyhardy/docker-wine` 或 `debian` + `wine64`），挂载 `bdms.node` 和 `metasecml.dll`。
2. 在容器里装 Windows 版 Node（x64 zip 包，版本要和官方客户端的 Electron/Node ABI 兼容，先试 Node 20/22）。
3. `wine node.exe -e "const b=require('Z:/path/bdms.node'); b.init({deviceId:'1234567890123456'}); console.log(b.generateHttpSignatureHeaders('https://api.qishui.com/luna/pc/search/track?q=test',''))"`。
4. 能输出包含 `X-Helios` 和 `X-Medusa` 的结果后，再用输出的签名真实请求一次搜索，确认返回的不是 0 字节。
5. 跑通后再写 Dockerfile 和 compose 服务，把 `MELODEX_SODA_SIGNER_URL` 改成容器内地址（例如 `http://soda-signer:8765`），然后撤掉对 192.168.1.8 的依赖。

成功判据：Linux 容器里生成的签名能让 `/luna/pc/search/track` 返回非空结果。做不到就走方案 B。

## 其他未处理项

- 110 上的 `MELODEX_PROVIDER_FOREIGN_PROXY` 仍然指向 `http://192.168.1.99:7890`（旧 NAS）。如果 99 已下线，FMA 和 Internet Archive 会因为代理连不上而失败，汽水和国内源不受影响。
- 授权与许可：`bdms.node` 和 `metasecml.dll` 是字节的专有二进制，**不能放进仓库或公开镜像**。如果走方案 A，镜像里只能放 Wine、Node 和 `signer.mjs`，二进制由部署方自己挂载进来。

## 回滚（恢复到改动前的生产状态）

在 110 上：
1. 把 `/opt/melodex-src/.env` 和 `docker-compose.override.yml` 恢复成对应的 `.bak.*` 备份。
2. `cd /opt/melodex-src && docker compose up -d --no-build --no-deps provider melodex`。

注意：`melodex:latest` 旧镜像仍在机器上；provider 的 `edge` 标签已被新镜像覆盖，旧镜像 ID 是 `fb8a8e15add9`（拉取前 `docker image ls` 记录，未打回退标签，可能已变成悬空镜像）。
新 provider 在未配置签名器时只影响汽水源，其他源行为不变，所以只回滚 `.env` 也是安全的。

## 连接与操作要点

- SSH 到 110：`/c/Windows/System32/OpenSSH/ssh.exe -o BatchMode=yes -o IdentitiesOnly=yes 192.168.1.110`。
  Git Bash 自带的 ssh 读不到 Windows agent，会报 `error in libcrypto: unsupported`。
- 110 上没有源码，镜像通过 `gh workflow run docker-publish.yml -f extra_tag=edge` 在 CI 构建，再到 110 上 `docker pull`。
- 生产容器的任何重建或重启都要先征得用户批准（全局红线 23）。
