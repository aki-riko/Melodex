# 交接文档:NFS 下载目录反复 Stale(截至 2026-12-18,未决)

> 给接手的人。这个问题从 2026-12-14 起反复发作,**当前处于「已恢复但未治本」状态**,
> 下一次宿主挂载变动时还会再炸。本文给出全部证据链、已排除项、候选方案与未做事项。

## 一句话现状

用户报「存到服务器失败」→ 容器内 `data/downloads` 是 `Stale file handle` →
`docker restart melodex` 即恢复。**但这已是第四次**,每次都得手动 restart。

## 故障机制(读源码 + 实测得出,不是推测)

生产(192.168.1.110,Debian)的下载目录是 **NFS bind mount**:

```
宿主 fstab:  192.168.1.99:/mnt/user/data  →  /mnt/nas/data   (autofs + nfs4)
compose:     ${MELODEX_DOWNLOAD_DIR}        →  容器 /home/appuser/data/downloads
             110 的 .env 设为 /mnt/nas/data/media/link/音乐   ← NFS 的子目录
```

**bind mount 锁定的是挂载点的 inode。** 宿主每次卸载/重挂 `/mnt/nas/data`,
就是一个新 inode;容器里那条 bind mount 仍指向旧 inode → 所有访问返回
`ESTALE`。Go 的 `os.MkdirAll` 在 ESTALE 之后尝试 mkdir → 得到 `EEXIST`,
所以日志里的报错**看起来像「目录已存在」**:

```
[download] save to server failed source="soda" id="..." dir="data/downloads":
mkdir data/downloads: file exists
```

**关键结论:容器不重启永不自愈。** 挂载点恢复得再好,容器里的句柄不会自己换。

## 判据(下次排查直接从这三条开始)

```bash
# 1) 容器内是否 Stale(黄金判据)
docker exec melodex sh -c 'ls data/downloads >/dev/null && echo LS_OK || echo LS_FAIL'
#    Stale 时的原文: ls: cannot access ...: Stale file handle

# 2) 错误日志特征
docker logs --since 3h melodex 2>&1 | grep '\[download\]' | tail

# 3) autofs 内核参数(不是 systemctl show 的属性!见下)
findmnt /mnt/nas/data -o TARGET,FSTYPE,OPTIONS     # 应含 timeout=0
```

数据库侧的黄金指标(判断"多久没成功下载过"):

```bash
docker exec melodex-postgres psql -U melodex -d melodex \
  -c "SELECT count(*), max(created_at) FROM download_records;"
```

## ★ `systemctl show` 的 TimeoutIdleUSec ≠ 内核参数(踩过,别重复)

12-17 那次以为修好了,依据是 `systemctl show mnt-nas-data.automount` 显示
`TimeoutIdleUSec=infinity`。**但那只说明 systemd 单元属性对,正在运行的 autofs
实例并没有换参数。** 真正的判据是 `findmnt` 里 autofs 那行的内核参数:

| 命令 | `timeout=0` | `timeout=600` |
|---|---|---|
| 含义 | 永不空闲卸载(根治到位) | 空闲 10 分钟就卸载(会炸) |

若发现是 600,修复要**卸掉两个单元再起 autofs**——
`umount … && systemctl restart mnt-nas-data.mount` **不会**重建 autofs 实例
(实测 fd 与 timeout 原样不动)。正确做法:

```bash
umount /mnt/nas/data                      # 卸 NFS
umount /mnt/nas/data                      # 卸 autofs(同一行,第二次生效)
systemctl start mnt-nas-data.automount    # 新实例才带 timeout=0
docker restart melodex                    # 再重建容器的 bind mount
```

永久 drop-in 必须在 `/etc/systemd/system/mnt-nas-data.automount.d/50-no-idle.conf`
(**不是** `/run/systemd/system/`,后者重启即丢——这是 12-14 那次只做了一半的原因):

```ini
[Automount]
TimeoutIdleSec=0
```

## 已做的三次止血(全部是 `docker restart melodex`)

| 日期 | 触发源 | 当时误判为 |
|---|---|---|
| 2026-12-14 | autofs 空闲卸载 | drop-in 写在 /run(重启丢)+ 误信 systemctl 属性 |
| 2026-12-15 | autofs 又一次空闲卸载 | 同上,真正根治拖到 12-17 |
| 2026-12-17 | **宿主挂载点被重新挂载**(容器比挂载点老) | 与 timeout 无关,timeout=0 防不住 |
| 2026-12-18 | 同 12-17 | —— |

**2026-12-18 的证据链**(全部实测):

```
容器启动时间      : 2026-12-17T06:42:42Z
宿主挂载最后变动  : 2026-12-17 09:43:01 CST   (journalctl -u mnt-nas-data.mount)
autofs 内核参数   : timeout=0                  ← 正常,不是这个问题
NFS 服务端可达    : 192.168.1.99:2049 TCP 通   ← 不是网络断
容器内            : ls: Stale file handle
```

即:**容器(06:42)比最后一次挂载(09:43)老**。这解释了为什么 `timeout=0`
仍然挡不住——它防的是"空闲卸载",防不住"主动重挂"。

## 候选治本方案(尚未实施,等用户决定)

用户已在 2026-12-17 表达过倾向(「A吧」= 换挂载路径),但当轮转向内存优化后未落地;
2026-12-18 用户问「你这回治本吗」,答复是 restart 不治本,给出下表两案待选。

| 方案 | 效果 | 代价 | 可行性(已实测) |
|---|---|---|---|
| **① 迁到 110 本地盘**(推荐) | 彻底离开 NFS,挂载怎么动都不影响 | 换挂载需 `up -d` 一次;Plex/Navidrome 若扫 99 那份需改指向 | `/dev/sda2` 剩 **290G**;音乐约 **45G / 1547 个文件**;`/opt/melodex-src/data` 已存在且属主已是 `1000:1000`(无需 chown) |
| **② 宿主看门狗** | 炸了 1 分钟内自愈,不必手动救 | 治标;重启瞬间在途请求会断 | 一条 cron:`docker exec melodex ls data/downloads` 失败则 `docker restart melodex` |

### 若走 ①,完整步骤与那个坑

1. `docker restart melodex` —— 先恢复当下(无论选哪条都要做);
2. 改 `/opt/melodex-src/.env`:`MELODEX_DOWNLOAD_DIR=/opt/melodex-src/data/downloads`;
3. `cd /opt/melodex-src && docker compose up -d --no-build --no-deps melodex`;
4. 验证:`docker exec melodex sh -c 'touch data/downloads/.w && rm data/downloads/.w && echo RW_OK'`;
5. ★ **旧记录会失配**:`download_records.rel_path` 存的是相对下载目录的路径,
   换目录后旧文件的 relPath 全部对不上 → 「已下载」标记与服务器副本优先播放失效。
   两个处理方式二选一:
   - 把 99 上的音乐 `rsync -a` 到新目录(保持同名,relPath 不变)→ 约 45G、局域网 20~40 分钟;
   - 或接受旧记录暂时失效,只保证新下载正常(零搬迁成本)。

注意:**换应用内的「下载目录」设置(`core.WebSettings.DownloadDir`)没用**——
React 界面只显示不可改,且改它会再次让 relPath 失配。要改的是 compose 的宿主侧挂载源。

## 顺带一个未完成的支线:provider 内存优化

同一会话里还在做 provider 容器内存优化(455 MiB),结论与交接如下,**同样未落地**:

- 大头是 **glibc malloc arena 碎片**,不是代码泄漏:代码里没有一处调 `gc` / `malloc_trim`
  (grep 确认全空);`VmHWM 503 MB ≈ VmRSS 499 MB` 说明是稳定驻留而非瞬时峰值。
- 实测(生产容器内):空 Python 4 MB → import `provider_bridge.app` 22 MB →
  **`+ musicdl.modules.sources`(快照)69 MB** → 15 轮×8 源搜索后 100 MB。
- `gc.collect()` 只还回 2 MB;**`malloc_trim(0)` 还回 11.5 MB**。上限有限的原因:
  碎片散在很多 1–8 MB 的小段上,trim 只能整段归还,段里有一个活对象就还不回去。
- 候选:`MALLOC_ARENA_MAX=2`(一行 env,减少 arena 数量)/ 定期重启进程 / 拆进程。
- **`MALLOC_ARENA_MAX=2` 的长期效果尚未复测**(memory 索引已记这条待办)。

## 排查手法沉淀(可复用)

- 容器内没有 `ps`,用 `/proc/*/status` 遍历取 RSS;`docker exec ... python -` 喂脚本最省事。
- **映射表里的大块要先看权限**:`---p` 是 glibc arena 的**预留地址空间**(本例 4 GB),
  不占物理内存;真实驻留要用 `/proc/<pid>/smaps` 逐段累加 `Rss:`。
- `tracemalloc` 只统计 Python 分配(本例 10.6 MB),C 扩展(protobuf/lxml/cryptography 等)
  不在内 —— 两者差额就是原生库的占用。
- 复现不出线上水位时,**先怀疑漏了 import 路径**:本例前几轮复现都停在 33~40 MB,
  补上 `musicdl` 快照才逼近。