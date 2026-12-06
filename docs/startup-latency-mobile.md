# 手机客户端「启动后好久才能播放」—— 实测诊断记录

> 状态:**已用真机实测定位「快在哪里、慢在哪里」,但用户感知的"好久"仍缺一次带计时的现场复现**。
> 记录日期:2026-12-07。设备:PKG110(Android 17),已装 `0.2.2-rc.2`。
>
> 本文所有数字都来自实测,不是推断。凡未验证的都在 §4 单独标注,不要当结论用。

## 一、实测时间线(冷启动,2026-12-07 02:08:19)

用 `adb am force-stop` + `am start -W` 做真冷启动,同时录 logcat:

| 时刻 | 事件 | 距进程创建 |
|---|---|---|
| 02:08:19.059 | `Start proc 9374:life.nineli.melodex` | 0 |
| 02:08:19.129 | `WebViewFactory: Loading com.google.android.webview 158.0.8127.46` | +70ms |
| 02:08:19.206 | `E/Capacitor: Could not load capacitor.plugins.json` | +147ms |
| 02:08:19.263 | `MelodexPlayback: audio route reason=service_created` | +204ms |
| 02:08:19.264 | `ExoPlayerImpl: Init [AndroidXMedia3/1.11.1]` | +205ms |
| 02:08:19.269 | `Displayed life.nineli.melodex/.MainActivity: +254ms` | +210ms |
| 02:08:19.300 | `controller connected` ×2 | +241ms |
| 02:08:19.680 | `command(20)` = `setMediaItems` | +621ms |
| 02:08:19.681 | `command(2)` = `prepare` | +622ms |
| 02:08:19.697 | `command(15)` / `command(14)` = 播放模式 | +638ms |
| 02:08:19.705 | `command(24)` = 音量 | +646ms |
| **02:08:20.341** | `playWhenReady=true` (**由本鱼按键触发,不是自动播放**) | +1282ms |
| 02:08:20.343 | `AudioTrack: start(210) prior state:STATE_STOPPED` | +1284ms |

**结论:从进程创建到原生队列就绪(`prepare`)只要 622ms;从按下播放到 `AudioTrack.start` 只要 3ms。**
播放链路本身**不慢**,这否掉了"播放器初始化慢 / 解码慢 / 起播慢"这一整类假设。

## 二、实测否掉的假设(有数据,不要重复)

1. ❌ **"ExoPlayer / MediaSession 初始化慢"** —— `Init` 在 +205ms,`controller connected` +241ms。
2. ❌ **"起播慢(AudioTrack 建立)"** —— 按播放到 `AudioTrack.start` **3ms**。
3. ❌ **"首屏 bundle 太大"** —— 线上 gzip 后:`index` 92.5KB + `react-vendor` 53.7KB +
   `query-vendor` 39.6KB→gzip + `net-vendor` 46KB + `icon-vendor` 15KB,合计约 250KB,
   全部 `immutable` 一年缓存。
4. ❌ **"服务端首页慢"** —— `GET /` 实测 14ms(TTFB 234ms 含 TLS),`/api/v1/me` 3.6ms。
5. ❌ **"WebView 冷启动加载慢"** —— `WebViewFactory.Loading` 到 `Displayed` 只用 140ms。

## 三、实测发现的**真实**异常(值得修)

### 3.1 冷启动恢复播放后状态是 PAUSED,不会自动出声

冷启动完成后 `dumpsys media_session` 显示:

```
state=PlaybackState {state=PAUSED(2), position=0, buffered position=1300, speed=0.0}
queueTitle=null, size=24          ← 队列已就绪,24 首
metadata: size=11, description=枫, 周杰伦, 十一月的萧邦
active item id=5                  ← 停在第 5 首
```

日志里 `playWhenReady=true` 只出现过一次,且 `reason=user_request(1)` ——
**那是本鱼按键触发的**,冷启动自身从未发起 `play()`。

即:冷启动只恢复队列与当前歌,恢复后**必须用户再点一次播放**。
若用户理解成"打开了就该唱",这段等待就会变成"好久才能播放"。
这是**行为问题,不是性能问题**。

### 3.2 首屏 1 秒内并发 ~30 个封面请求

2026-12-06 01:38:55 一次性 31 个 `cover_proxy`(单条 53ms~532ms),
与 `/music/downloads`(456ms)、`/api/v1/cookies?verify=1`(429ms)抢同一条链路。
冷启动首帧阶段与其并发,会在低端机/弱网上放大可感知延迟。

### 3.3 恢复播放时会同时 competing 下载同一首歌

2026-12-06 01:38:55 起的实测:

```
GET  /music/download?stream=1&id=18520488   → 23.4s
POST /music/download?save_local=1&id=18520488 → 32.0s   ← 同一首,同时跑
```

同一首 `netease/18520488` 的**播放流**与**自动下载**并发,
两路都在最需要出声的那几秒占带宽。

### 3.4 自动下载会撞上 provider 限流,并让播放失败

```
2026/12/06 01:38:58 [internal-error] path=/music/download
  msg="下载失败, 请稍后重试" err=provider rate limited the search
```

### 3.5 ★ 17 秒内"开始播放"了 10 首不同歌曲(最强异常信号)

`/music/play_history` 在 01:38:55~01:39:12 之间被调用 **10 次**。
`NativePlayerProvider.recordStartedSong` 内部按 `songIdentityKey` 去重
(`recordedSongRef`),**同一首歌只会记一次**,所以 10 条 = 10 首不同的歌。

同一窗口内后端收到 **9 首不同歌曲**的 stream 请求:
`18520488 / 004QTL573ckbcV / 118987 / 1476239407 / 3459789845 /
002kBeiE4F3SEj / 0046O5hP4CXVtA / 0008mqT01SeqJC`。

**这就是「好久才能播放」最可能的真身**:播放器在冷启动后连续跳歌,
用户听到的是"点了没反应、一直在换歌"。

## 四、未验证(禁止当结论)

- 连跳 10 首的**直接原因**未验证。候选(均无证据):
  ① `PlaybackService.recoveryListener.onPlayerError` 的 `nextRecoverableIndex` 被连续触发;
  ② 队列里 `一万零一次沉溺` 是 `.ogg`(四声道降混链路),解码失败→跳歌;
  ③ 自动下载/播放抢带宽导致 `ExoPlaybackException` 超时;
  ④ `NativePlayerProvider` 恢复时 `getState()` 的 `currentIndex` 与本地 `queueRef` 错位。
- 客户端"启动→实际出声"的**端到端秒数**尚未采集(现有诊断通道里 Android 只有
  `seek_requested`,没有启动计时事件)。
- 本机稳定复现出的时间线是"622ms 队列就绪",与用户描述的"好久"不符。
  **说明用户遇到的场景与本机这次冷启动不是同一条路径**(可能是恢复播放后跳歌那段)。

## 五、下一步(按优先级)

1. **加启动计时诊断**(不改变任何现有行为):在 `page_loaded` 里补
   `js_start`/`player_ready`/`first_audio` 三个相对毫秒,让下次真机复现能直接读出
   "启动→出声"到底多少秒。
2. 用同一台真机、同一首歌复现 §3.5 的连跳,抓 `onPlayerError` 的 `errorCode`。
3. §3.1 的"恢复后 PAUSED"要不要改成自动续播 —— **需用户决策**,属于行为变更。

## 六、取证命令(可复用)

```powershell
# 冷启动 + 录日志
adb -s 3B656W00MPC00000 shell am force-stop life.nineli.melodex
adb -s 3B656W00MPC00000 logcat -c
adb -s 3B656W00MPC00000 logcat -v time > cold.log   # 后台跑
adb -s 3B656W00MPC00000 shell "am start -W -n life.nineli.melodex/.MainActivity"

# 看原生队列与播放状态
adb -s 3B656W00MPC00000 shell dumpsys media_session | Select-String "life.nineli.melodex" -Context 0,12

# 关键 TAG
#   MelodexPlayback（服务层）/ MelodexNativePlayback（插件层）/ ExoPlayerImpl / AudioTrack
```
