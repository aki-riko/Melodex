// 连点切歌的「最后点的那首胜出」守卫。
//
// 用户报「切换歌曲卡住了」。对照服务端日志(2026-12-12):14 秒内同一首歌被
// setMediaItems+prepare 了 3 次,另两首歌各 1 次,旧连接要等后续命令处理完
// 才释放;其中一条请求还以 499(客户端主动断开)结束。
//
// play() 里「重建队列 → play」是两段异步 IPC,连点时多个调用会交错:
// 旧调用可能在更新的点歌请求已经发出之后,才补发自己的 play、或用失败提示
// 覆盖掉新请求的界面状态。这里只做一件事:异步返回时若已有更新的点歌请求,
// 就放弃本次后续动作。正常单次点歌的时序与结果完全不变。
export const createPlaySequencer = () => {
  let latest = 0;
  return {
    begin: () => {
      latest += 1;
      return latest;
    },
    isLatest: (token) => token === latest,
  };
};
