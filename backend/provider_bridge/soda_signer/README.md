# 汽水音乐签名服务（soda_signer）

汽水音乐从 2026-08 起给 `api.qishui.com` 的 `/luna/*` 接口加了字节系签名校验
（`X-Helios` / `X-Medusa`）。不带签名一律返回 `HTTP 200 + 0 字节`，所以搜索和取流
都不可能用纯 HTTP 完成。

签名只能由官方客户端自带的 `bdms.node`（N-API 模块，Windows PE）生成。本目录提供
一个几十行的 Node 服务加载它，代 Melodex 的 provider 签名。**部署方式是 Linux 容器**：
容器里用 Wine 运行 Windows 版 Node，和 Melodex 其他服务一起跑在 NAS 上。

## 这个目录里有什么

- `signer.mjs` —— 签名服务本体（不含任何专有二进制）。
- `Dockerfile` / `entrypoint.sh` —— Wine 容器（Debian trixie + Wine + 官方 Windows 版 Node，按 SHA256 校验）。
- `run-signer.ps1` —— 在 Windows 上直接跑的调试脚本，生产不用。

## 准备二进制（镜像里没有）

`bdms.node` + `metasecml.dll` 是字节的专有二进制，不随本仓库或镜像分发。
从**官方汽水音乐 Windows 客户端**复制（用 7-Zip 解开安装包也能拿到，不必真的安装）：

```
<安装目录>\resources\app.asar.unpacked\bdms.node
<安装目录>\resources\app.asar.unpacked\metasecml.dll
```

放到 NAS 上的 `MELODEX_SODA_BDMS_DIR`（默认 `./data/soda-bdms`）。两个文件都要，
容器以只读方式挂载它们。

## 用 compose 启用

`.env` 里加：

```
MELODEX_SODA_SIGNER_TOKEN=一串随机字符
MELODEX_SODA_SIGNER_URL=http://soda-signer:8765
# 可选：二进制不在默认位置时
# MELODEX_SODA_BDMS_DIR=/绝对路径
```

然后：

```sh
docker compose --profile soda up -d soda-signer
docker compose up -d --no-deps provider
```

`soda-signer` 不映射端口，只有同一 compose 网络里的 provider 能访问。
签名身份（`device.json`）存在 `soda_signer_state` 卷里，重建容器不会换设备号。

自检（容器内执行，token 从环境变量读，不会回显）：

```sh
docker exec melodex-soda-signer sh -c 'curl -fsS -H "X-Melodex-Signer-Token: $MELODEX_SODA_TOKEN" http://127.0.0.1:8765/health'
# {"ok":true,"device_id":"..."}
```

provider 的 `/health` 里 `sources.soda.signer_configured` 会变成 `true`。

## 边界与风险

- 这个服务等价于一份客户端身份。**不要映射到宿主端口或公网**；容器内必须设 token。
- Wine 兼容性：2026-12 实测 Wine 10.0 + Node 24.18.0 能加载 `bdms.node`，签名被上游接受。
  升级官方客户端的 `bdms.node` 后若加载失败，先看 `docker logs melodex-soda-signer`。
- 汽水音频是 `cenc-aes-ctr` 加密的，Melodex 下载/播放时用 `PlayAuth` 解密
  （Go 侧 `core/soda_decrypt.go`），不需要这里处理。
- 本服务只做签名，不认识任何业务接口；上游改签名协议后需要更新 `bdms.node`。
- 不启用 `soda` profile 时，汽水源会明确报「未配置签名器」，其他源不受影响。
