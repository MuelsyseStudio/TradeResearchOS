import type { NativePetCapability } from '../types';

export interface PetOwnershipState {
  hydrated: boolean;
  lastOwnerEpoch: number;
  lastEffectiveRevision: number;
  desktopPetActive: boolean;
  desktopPetRecalling: boolean;
  desktopPetIsolated: boolean;
  remotePipActive: boolean;
  remotePipWindowId: string | null;
  nativePetCapability: NativePetCapability | null;
}

export interface OwnershipSnapshotInput {
  owner?: 'web' | 'native' | 'pip';
  ownerEpoch?: number;
  effectiveRevision?: number;
  active?: boolean;
  desktopPetActive?: boolean;
  recalling?: boolean;
  desktopPetRecalling?: boolean;
  isolatedDesktop?: boolean;
  desktopPetIsolated?: boolean;
  pipActive?: boolean;
  pipTabId?: string | null;
  pipWindowId?: string | null;
  nativePetCapability?: NativePetCapability;
}

export const PIP_CLIENT_LEASE_MS = 18000;
export const PIP_LEASE_SAFETY_MARGIN_MS = 7000;

/**
 * 严格按「请求发出时间 reqSentAtMs」和「服务端租约截止时间 - 7s 安全边际」的较小值计算客户端截止期限：
 * 即使续租响应延迟十几秒到达，客户端也绝不会把截止期限推迟到服务端 25s TTL 之后！
 */
export function computeClientPipLeaseDeadline(
  reqSentAtMs: number,
  serverLeaseExpiresAtMs?: number | null
): number {
  const byReqStart = reqSentAtMs + PIP_CLIENT_LEASE_MS;
  if (
    typeof serverLeaseExpiresAtMs === 'number' &&
    Number.isFinite(serverLeaseExpiresAtMs) &&
    serverLeaseExpiresAtMs > 0
  ) {
    return Math.min(byReqStart, serverLeaseExpiresAtMs - PIP_LEASE_SAFETY_MARGIN_MS);
  }
  return byReqStart;
}

export function isPipLeaseExpired(leaseExpiresAtMs: number, nowMs = Date.now()): boolean {
  return Number.isFinite(leaseExpiresAtMs) && leaseExpiresAtMs > 0 && nowMs >= leaseExpiresAtMs;
}

export interface OwnershipBroadcastMessage {
  type: 'pip_pending' | 'pip_open' | 'pip_close' | 'pip_recall' | 'native_active';
  tabId: string;
  windowId?: string;
  ownerEpoch?: number;
  effectiveRevision?: number;
  nextOwner?: 'web' | 'native' | 'pip';
  nextPipActive?: boolean;
  nextPipTabId?: string | null;
  nextPipWindowId?: string | null;
  nextRecalling?: boolean;
}

export type PopoutStrategy =
  | 'block_recalling'
  | 'native_wake'
  | 'native_launch'
  | 'pip_sync'
  | 'wait_probe'
  | 'unsupported_non_windows'
  | 'unsupported_missing_exe'
  | 'unsupported_isolated';

export function createInitialPetOwnershipState(): PetOwnershipState {
  return {
    hydrated: false,
    lastOwnerEpoch: -1,
    lastEffectiveRevision: 0,
    desktopPetActive: false,
    desktopPetRecalling: false,
    desktopPetIsolated: false,
    remotePipActive: false,
    remotePipWindowId: null,
    nativePetCapability: null,
  };
}

function parseFiniteNum(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

/**
 * 字典序比较单调版本 (ownerEpoch, effectiveRevision)：
 * - 返回 < 0 表示 incoming 严格过期；
 * - 返回 > 0 表示 incoming 严格更新；
 * - 返回 0 表示同一版本。
 */
export function compareOwnershipVersion(
  inEpoch: number,
  inRev: number,
  curEpoch: number,
  curRev: number
): number {
  if (inEpoch !== curEpoch) return inEpoch - curEpoch;
  return inRev - curRev;
}

/**
 * 单调版本 (ownerEpoch, effectiveRevision) 保护的状态快照归约器：
 * - 任何版本小于已知最新版本的过期响应一律丢弃（含同一 ownerEpoch 下，磁盘回执叠加使 effectiveRevision 提升后，迟到的旧 web 快照绝不覆盖 native！）；
 * - 仅在收到有效后端响应时才置 hydrated = true（首次请求失败绝不解除首屏隐藏门控）。
 */
export function reduceOwnershipSnapshot(
  prev: PetOwnershipState,
  st: OwnershipSnapshotInput,
  ctx: {
    tabId: string;
    localPipWindowId: string | null;
    localPipEpoch: number;
  }
): {
  next: PetOwnershipState;
  ignoredStale: boolean;
  shouldCloseLocalPip: boolean;
} {
  const incomingEpoch = parseFiniteNum(st.ownerEpoch);
  const incomingRev = parseFiniteNum(st.effectiveRevision) ?? 0;

  if (incomingEpoch !== null && prev.lastOwnerEpoch >= 0) {
    const cmp = compareOwnershipVersion(incomingEpoch, incomingRev, prev.lastOwnerEpoch, prev.lastEffectiveRevision);
    if (cmp < 0) {
      // 过期快照：严禁回退所有权状态，仅允许补齐尚未探测完成的能力快照
      const nextCap =
        !prev.nativePetCapability?.probed && st.nativePetCapability?.probed
          ? st.nativePetCapability
          : prev.nativePetCapability;
      return {
        next: nextCap === prev.nativePetCapability ? prev : { ...prev, nativePetCapability: nextCap },
        ignoredStale: true,
        shouldCloseLocalPip: false,
      };
    }
  }

  let nextEpoch = prev.lastOwnerEpoch;
  let nextRev = prev.lastEffectiveRevision;
  if (incomingEpoch !== null) {
    if (prev.lastOwnerEpoch < 0 || incomingEpoch > prev.lastOwnerEpoch) {
      nextEpoch = incomingEpoch;
      nextRev = incomingRev;
    } else if (incomingEpoch === prev.lastOwnerEpoch) {
      nextRev = Math.max(prev.lastEffectiveRevision, incomingRev);
    }
  }

  const isNativeActive = typeof st.active === 'boolean' ? st.active : Boolean(st.desktopPetActive);
  const isRecalling = typeof st.recalling === 'boolean' ? st.recalling : Boolean(st.desktopPetRecalling);
  const nextIsolated =
    typeof st.isolatedDesktop === 'boolean'
      ? st.isolatedDesktop
      : typeof st.desktopPetIsolated === 'boolean'
      ? st.desktopPetIsolated
      : prev.desktopPetIsolated;
  const nextCap = st.nativePetCapability ?? prev.nativePetCapability;

  let nextRemotePipActive = prev.remotePipActive;
  let nextRemotePipWindowId = prev.remotePipWindowId;
  let shouldCloseLocalPip = false;

  if (isNativeActive) {
    nextRemotePipActive = false;
    nextRemotePipWindowId = null;
    // 仅关闭已获授权的本地 PiP（localPipEpoch >= 0）；等待 acquire 仲裁的候选窗由其自身 acquire 响应决定，避免授权前迟到 GET 误杀
    if (ctx.localPipWindowId && ctx.localPipEpoch >= 0) {
      shouldCloseLocalPip = true;
    }
  } else if (typeof st.pipActive === 'boolean') {
    const otherTabOwnsPip = st.pipActive && st.pipTabId !== ctx.tabId;
    nextRemotePipActive = otherTabOwnsPip;
    nextRemotePipWindowId = otherTabOwnsPip ? st.pipWindowId || null : null;

    if (ctx.localPipWindowId && ctx.localPipEpoch >= 0) {
      // 仅对已获授权的本地 PiP（localPipEpoch >= 0）执行快照级撤权：其他窗口接管或在更高代次下收回时立刻退出；
      // 正在等待 acquire 授权的候选窗（localPipEpoch === -1）绝不被授权前发起的迟到 web/旧 PiP GET 快照误关！
      if (st.pipActive && st.pipWindowId && st.pipWindowId !== ctx.localPipWindowId) {
        shouldCloseLocalPip = true;
      } else if (!st.pipActive && incomingEpoch !== null && incomingEpoch > ctx.localPipEpoch) {
        shouldCloseLocalPip = true;
      }
    }
  }

  return {
    next: {
      hydrated: true,
      lastOwnerEpoch: nextEpoch,
      lastEffectiveRevision: nextRev,
      desktopPetActive: isNativeActive,
      desktopPetRecalling: isRecalling,
      desktopPetIsolated: nextIsolated,
      remotePipActive: nextRemotePipActive,
      remotePipWindowId: nextRemotePipWindowId,
      nativePetCapability: nextCap,
    },
    ignoredStale: false,
    shouldCloseLocalPip,
  };
}

/**
 * 跨标签页 BroadcastChannel 消息归约器：
 * - 校验单调版本 (ownerEpoch, effectiveRevision) 与 windowId；
 * - 旧窗口 w1 的迟到 pip_close 与旧窗口 w1 的迟到 pip_recall 均绝不会误清或关闭新窗口 w2！
 */
export function reduceOwnershipBroadcast(
  prev: PetOwnershipState,
  msg: OwnershipBroadcastMessage | null | undefined,
  ctx: {
    tabId: string;
    localPipWindowId: string | null;
  }
): {
  next: PetOwnershipState;
  ignored: boolean;
  shouldCloseLocalPip: boolean;
  notifyBackendOnClose: boolean;
} {
  if (!msg || !msg.type || msg.tabId === ctx.tabId) {
    return { next: prev, ignored: true, shouldCloseLocalPip: false, notifyBackendOnClose: false };
  }

  const msgEpoch = parseFiniteNum(msg.ownerEpoch);
  const msgRev = parseFiniteNum(msg.effectiveRevision) ?? 0;
  if (msgEpoch !== null && prev.lastOwnerEpoch >= 0) {
    if (compareOwnershipVersion(msgEpoch, msgRev, prev.lastOwnerEpoch, prev.lastEffectiveRevision) < 0) {
      return { next: prev, ignored: true, shouldCloseLocalPip: false, notifyBackendOnClose: false };
    }
  }

  let nextEpoch = prev.lastOwnerEpoch;
  let nextRev = prev.lastEffectiveRevision;
  if (msgEpoch !== null) {
    if (prev.lastOwnerEpoch < 0 || msgEpoch > prev.lastOwnerEpoch) {
      nextEpoch = msgEpoch;
      nextRev = msgRev;
    } else if (msgEpoch === prev.lastOwnerEpoch) {
      nextRev = Math.max(prev.lastEffectiveRevision, msgRev);
    }
  }

  if (msg.type === 'pip_pending' || msg.type === 'pip_open') {
    const shouldClose = Boolean(ctx.localPipWindowId && ctx.localPipWindowId !== (msg.windowId || ''));
    return {
      next: {
        ...prev,
        lastOwnerEpoch: nextEpoch,
        lastEffectiveRevision: nextRev,
        remotePipActive: true,
        remotePipWindowId: msg.windowId || prev.remotePipWindowId || null,
      },
      ignored: false,
      shouldCloseLocalPip: shouldClose,
      // 当另一标签页正在抢占打开新 PiP 时，旧本地 PiP 关闭必须上报 release(oldWinId) 以解除后端交接等待！
      notifyBackendOnClose: shouldClose,
    };
  }

  if (msg.type === 'pip_close') {
    // 若释放响应携带了服务端权威后继所有权（如取消候选 w2 后旧已显窗 w1 仍未释放，或已切换为 native），严格按权威态同步，绝不提前恢复网页挂件！
    if (msg.nextOwner === 'pip' || msg.nextPipActive === true) {
      const nextRemoteWinId = msg.nextPipWindowId ?? prev.remotePipWindowId ?? null;
      const ownedBySelf = Boolean(msg.nextPipTabId && msg.nextPipTabId === ctx.tabId);
      return {
        next: {
          ...prev,
          lastOwnerEpoch: nextEpoch,
          lastEffectiveRevision: nextRev,
          desktopPetActive: false,
          desktopPetRecalling: Boolean(msg.nextRecalling),
          remotePipActive: !ownedBySelf,
          remotePipWindowId: ownedBySelf ? null : nextRemoteWinId,
        },
        ignored: false,
        shouldCloseLocalPip: false,
        notifyBackendOnClose: false,
      };
    }
    if (msg.nextOwner === 'native') {
      return {
        next: {
          ...prev,
          lastOwnerEpoch: nextEpoch,
          lastEffectiveRevision: nextRev,
          desktopPetActive: true,
          desktopPetRecalling: Boolean(msg.nextRecalling),
          remotePipActive: false,
          remotePipWindowId: null,
        },
        ignored: false,
        shouldCloseLocalPip: Boolean(ctx.localPipWindowId),
        notifyBackendOnClose: Boolean(ctx.localPipWindowId),
      };
    }
    // 严格校验 windowId：只有关闭的窗口与当前记录的远端活跃窗口一致时才清除远端活跃态
    if (prev.remotePipWindowId && (!msg.windowId || msg.windowId !== prev.remotePipWindowId)) {
      return { next: prev, ignored: true, shouldCloseLocalPip: false, notifyBackendOnClose: false };
    }
    return {
      next: {
        ...prev,
        lastOwnerEpoch: nextEpoch,
        lastEffectiveRevision: nextRev,
        desktopPetRecalling: false,
        remotePipActive: false,
        remotePipWindowId: null,
      },
      ignored: false,
      shouldCloseLocalPip: false,
      notifyBackendOnClose: false,
    };
  }

  if (msg.type === 'pip_recall') {
    // P2-2 严格绑定目标 windowId；P1-4：收到收回指令时仅由持有该窗口的标签页关闭并发送 release/pip_close，其他观察标签页不得在关闭确认前提前清除 remotePipActive！
    if (msg.windowId) {
      const matchesLocal = Boolean(ctx.localPipWindowId && ctx.localPipWindowId === msg.windowId);
      const matchesRemote = Boolean(prev.remotePipWindowId && prev.remotePipWindowId === msg.windowId);
      const hasAnyTracked = Boolean(ctx.localPipWindowId || prev.remotePipWindowId);
      if (hasAnyTracked && !matchesLocal && !matchesRemote) {
        return { next: prev, ignored: true, shouldCloseLocalPip: false, notifyBackendOnClose: false };
      }
      return {
        next: {
          ...prev,
          lastOwnerEpoch: nextEpoch,
          lastEffectiveRevision: nextRev,
          desktopPetRecalling: matchesRemote ? true : prev.desktopPetRecalling,
        },
        ignored: false,
        shouldCloseLocalPip: matchesLocal,
        notifyBackendOnClose: matchesLocal,
      };
    }
    // 无 target windowId 的通配收回仅允许在严格更高代次下生效，避免同代次旧广播误杀新窗口
    if (msgEpoch === null || (prev.lastOwnerEpoch >= 0 && msgEpoch <= prev.lastOwnerEpoch)) {
      return { next: prev, ignored: true, shouldCloseLocalPip: false, notifyBackendOnClose: false };
    }
    return {
      next: {
        ...prev,
        lastOwnerEpoch: nextEpoch,
        lastEffectiveRevision: nextRev,
        desktopPetRecalling: prev.remotePipActive ? true : prev.desktopPetRecalling,
      },
      ignored: false,
      shouldCloseLocalPip: Boolean(ctx.localPipWindowId),
      notifyBackendOnClose: Boolean(ctx.localPipWindowId),
    };
  }

  if (msg.type === 'native_active') {
    return {
      next: {
        ...prev,
        lastOwnerEpoch: nextEpoch,
        lastEffectiveRevision: nextRev,
        desktopPetActive: true,
        desktopPetRecalling: false,
        remotePipActive: false,
        remotePipWindowId: null,
      },
      ignored: false,
      shouldCloseLocalPip: Boolean(ctx.localPipWindowId),
      notifyBackendOnClose: Boolean(ctx.localPipWindowId),
    };
  }

  return { next: prev, ignored: true, shouldCloseLocalPip: false, notifyBackendOnClose: false };
}

/**
 * 同步移出决策（绝不在未知能力状态下先 await 原生接口导致失去浏览器点击手势激活）：
 * - 正在收回过渡期：直接拒绝，等待原生退出确认；
 * - 仅当能力已探明且 canLaunchNative=true（或原生已活跃待唤醒）时走原生 API；
 * - 其余情况若支持 Document PiP，直接在当前点击手势内同步打开 PiP，零丢失激活！
 */
export function decidePopoutStrategy(input: {
  desktopPetActive: boolean;
  desktopPetRecalling: boolean;
  desktopPetIsolated: boolean;
  nativePetCapability: NativePetCapability | null;
  pipSupported: boolean;
}): PopoutStrategy {
  if (input.desktopPetRecalling) return 'block_recalling';
  if (input.desktopPetActive) return 'native_wake';

  const cap = input.nativePetCapability;
  if (cap?.probed && cap.canLaunchNative && !input.desktopPetIsolated) {
    return 'native_launch';
  }

  if (!cap?.probed) {
    return input.pipSupported ? 'pip_sync' : 'wait_probe';
  }

  if (input.pipSupported) {
    return 'pip_sync';
  }
  if (cap.reason === 'non_windows') return 'unsupported_non_windows';
  if (cap.reason === 'missing_exe') return 'unsupported_missing_exe';
  if (cap.reason === 'isolated_desktop' || input.desktopPetIsolated) return 'unsupported_isolated';
  return 'native_launch';
}

/**
 * 严格判定 PiP 所有权是否已被后端授予：
 * - 未授予（含等待让位 pendingHandoff、拒绝、被原生顶替、网络错误）绝不渲染桌宠；
 * - 若授权响应的 (ownerEpoch, effectiveRevision) 严格落后于前端已知最新版本（例如授权延迟期间已被收回或被新窗口/原生接管），直接拒绝该过期授权！
 */
export function isPipAcquireGranted(input: {
  res: {
    ok?: boolean;
    ownerEpoch?: number;
    effectiveRevision?: number;
    pipActive?: boolean;
    pendingHandoff?: boolean;
    pipWindowId?: string | null;
    revoked?: boolean;
    supersededByNative?: boolean;
    supersededByPip?: boolean;
  } | null | undefined;
  windowId: string;
  mounted: boolean;
  isCurrentWindow: boolean;
  windowClosed: boolean;
  currentOwnerEpoch?: number;
  currentEffectiveRevision?: number;
}): boolean {
  const { res, windowId, mounted, isCurrentWindow, windowClosed, currentOwnerEpoch, currentEffectiveRevision } = input;
  if (!mounted || !isCurrentWindow || windowClosed || !res) return false;
  if (
    !res.ok ||
    !res.pipActive ||
    res.pendingHandoff ||
    res.pipWindowId !== windowId ||
    res.revoked ||
    res.supersededByNative ||
    res.supersededByPip
  ) {
    return false;
  }
  const resEpoch = parseFiniteNum(res.ownerEpoch);
  const resRev = parseFiniteNum(res.effectiveRevision) ?? 0;
  if (
    resEpoch !== null &&
    typeof currentOwnerEpoch === 'number' &&
    currentOwnerEpoch >= 0 &&
    compareOwnershipVersion(resEpoch, resRev, currentOwnerEpoch, currentEffectiveRevision ?? 0) < 0
  ) {
    return false;
  }
  return true;
}
