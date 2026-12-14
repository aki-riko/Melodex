import { songIdentityKey } from '../utils/songIdentity.js';

// 原生 ExoPlayer 错误事件不包含 Melodex 的播放原因响应头。
// 播放失败后探测原地址，再用与 Web 播放器相同的换源接口寻找可播放版本。
export const resolveNativePlaybackFailure = async (
  song,
  { probePlaybackAvailability, switchSource, onUnavailable = () => {} } = {},
) => {
  let probe = null;
  try {
    probe = await probePlaybackAvailability?.(song);
  } catch (error) {
    // 探针不可用时仍尝试已有换源流程。
    console.warn('原生播放原因探测失败', error);
    probe = { ok: false, reason: '' };
  }

  if (!probe) {
    return { reason: '', replacement: null, sourceUnavailable: false };
  }
  if (probe.ok) {
    return { reason: '', replacement: null, sourceUnavailable: false };
  }

  const reason = String(probe.reason || '');
  onUnavailable(reason);
  let replacement = null;
  try {
    replacement = await switchSource?.(song);
  } catch (error) {
    // 保留探针给出的具体失败原因,由调用方提示手动换源。
    console.warn('原生播放自动换源请求失败', error);
  }

  const sameSong = replacement
    && songIdentityKey(replacement) === songIdentityKey(song);
  if (!replacement?.id || !replacement?.source || sameSong) replacement = null;
  return {
    reason,
    replacement,
    sourceUnavailable: true,
  };
};
