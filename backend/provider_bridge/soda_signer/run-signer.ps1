# 启动 Melodex 汽水音乐签名服务（Windows）
#
# 前提：
#   1. 已安装官方汽水音乐 Windows 客户端；
#   2. 已把 <安装目录>\resources\app.asar.unpacked\bdms.node 与 metasecml.dll
#      复制到本脚本所在目录（或 -BdmsDir 指定的目录）；
#   3. 本机已安装 Node.js 20+。
#
# NAS 上的 Melodex provider 需要访问这个服务，所以默认绑定 0.0.0.0；
# 必须设置 token（-Token 或环境变量 MELODEX_SODA_TOKEN），否则同网任何人都能借用签名。
#
# 示例（PowerShell）：
#   $env:MELODEX_SODA_TOKEN = '换成一串随机字符'
#   .\run-signer.ps1 -BdmsDir . -Port 8765
param(
    [string]$BdmsDir = $PSScriptRoot,
    [string]$HostIp = '0.0.0.0',
    [int]$Port = 8765,
    [string]$Token = $env:MELODEX_SODA_TOKEN
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path (Join-Path $BdmsDir 'bdms.node'))) {
    Write-Error "bdms.node 不在 $BdmsDir。请从官方客户端的 resources/app.asar.unpacked/ 复制 bdms.node 与 metasecml.dll 到这里。"
}

if ($HostIp -ne '127.0.0.1' -and [string]::IsNullOrWhiteSpace($Token)) {
    Write-Error '绑定非回环地址时必须提供 token：$env:MELODEX_SODA_TOKEN = ''...'' 或 -Token ''...'''
}

$signer = Join-Path $PSScriptRoot 'signer.mjs'
$arguments = @($signer, '--bdms', $BdmsDir, '--host', $HostIp, '--port', "$Port")
if (-not [string]::IsNullOrWhiteSpace($Token)) {
    # signer.mjs 自己读环境变量 MELODEX_SODA_TOKEN；不走 --token 命令行，
    # 避免 token 被回显到控制台或被本机其它进程从命令行读到。
    $env:MELODEX_SODA_TOKEN = $Token
}

Write-Host "启动汽水签名服务: node $($arguments -join ' ')"
& node @arguments
