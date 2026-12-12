# 汽水音乐签名服务（soda_signer）

汽水音乐从 2026-08 起给 `api.qishui.com` 的 `/luna/*` 接口加了字节系签名校验
（`X-Helios` / `X-Medusa`）。不带签名一律返回 `HTTP 200 + 0 字节`，所以搜索和取流
都不可能用纯 HTTP 完成。

签名只能由官方客户端自带的 `bdms.node`（N-API 模块）生成。本目录提供一个几十行的
Node 服务，负责加载它并代 Melodex 的 provider 签名。

## 这个目录里有什么

- `signer.mjs` —— 签名服务本体（不含任何专有二进制）。
- `run-signer.ps1` —— Windows 启动脚本。
- `device.json` —— 首次运行自动生成，保存本机 device_id（不是凭据，可删除重生成）。

## 为什么二进制不在这里

`bdms.node` + `metasecml.dll` 是字节的专有二进制，许可证不允许随本仓库分发。
请自行从**官方汽水音乐 Windows 客户端**复制：

```
<安装目录>\resources\app.asar.unpacked\bdms.node
<安装目录>\resources\app.asar.unpacked\metasecml.dll
```

放到与本文件相同的目录。`bdms.node` 依赖同目录的 `metasecml.dll`，两个都要。

## 启动

```powershell
# 只允许本机访问（不设 token 也可以）
.\run-signer.ps1 -HostIp 127.0.0.1

# 允许局域网（NAS 上的 provider 要访问）—— 必须设 token
$env:MELODEX_SODA_TOKEN = '一串随机字符'
.\run-signer.ps1 -HostIp 0.0.0.0 -Port 8765
```

可以先用浏览器/curl 自检：

```powershell
curl.exe -s http://127.0.0.1:8765/health
# {"ok":true,"device_id":"..."}
```

## 接到 Melodex provider

在 NAS 的 `docker-compose.yml`（或 `.env`）里给 **provider** 服务设置：

```yaml
environment:
  MELODEX_SODA_SIGNER_URL: http://<Windows 局域网 IP>:8765
  MELODEX_SODA_SIGNER_TOKEN: 与启动时一致的 token
```

然后重建/重启 provider。provider 的 `/health` 里 `sources.soda` 会显示
`configured: true`；搜不到时也能看到明确原因（未配置 / 签名器不可达 / 上游限流）。

## 边界与风险

- 这个服务等价于一份客户端身份。**不要暴露到公网**；绑定 `0.0.0.0` 时务必设 token。
- 签名与 device_id 绑定；换机器/删 `device.json` 会生成新身份，通常仍可用。
- 汽水音频是 `cenc-aes-ctr` 加密的，Melodex 下载/播放时用 `PlayAuth` 解密
  （Go 侧 `core/soda_decrypt.go` 已有实现），不需要这里处理。
- 本服务只做签名，不认识任何业务接口；上游改签名协议后需要更新 `bdms.node`
  （跟着官方客户端升级即可）。
