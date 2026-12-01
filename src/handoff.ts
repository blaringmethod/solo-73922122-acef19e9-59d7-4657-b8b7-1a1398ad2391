/**
 * 同源多标签页「试听交接」协调层。
 *
 * 两套机制互为兜底：
 *  1. BroadcastChannel（reed-beat-handoff-v1）：页面间实时协议 ——
 *     申请、仲裁（同一轮最多一页获胜）、授予、取消、心跳与所有者广播。
 *  2. Web Locks（reed-beat-audition-owner）：实际发声权的互斥租约。
 *     所有者在整个试听期间持有锁；页面关闭/刷新/崩溃时浏览器自动释放，
 *     其他页因此可以立即重新开始或接管，不依赖心跳超时。
 *
 * 协议角色：
 *  - owner（当前唯一发声页）：仲裁每一轮申请，先到的请求成为胜者，
 *    其余申请立即收到 reject；胜者音频就绪后，若 owner 正在留样，
 *    等当前 2 秒归档完成再停声并 grant；否则立即停声并 grant。
 *  - applicant（申请页）：音频先在“静默就绪”状态下初始化（不接 destination），
 *    锁被占用时发 request；收到 win 后等候 grant；grant 后接图发声。
 *  - 任何一方关闭：锁自动释放 + 心跳超时看门狗兜底，等待中的申请页自动接管。
 */

export const HANDOFF_CHANNEL = 'reed-beat-handoff-v1';
export const OWNER_LOCK_NAME = 'reed-beat-audition-owner';
export const HEARTBEAT_MS = 1000;
/** 心跳超过该时长未见则认为对端页面已关闭/刷新（略大于 3 个心跳周期） */
export const PEER_TIMEOUT_MS = 2800;

export type PeerRole = 'idle' | 'owner' | 'applicant';
export type OwnerPhase = 'sounding' | 'recording';

export type HandoffMessage =
  | { kind: 'hb'; from: string; role: PeerRole; ownerPhase?: OwnerPhase; at: number }
  | {
      kind: 'request';
      from: string;
      reqId: string;
      ready: boolean;
      freqA: number;
      freqB: number;
      at: number;
    }
  | {
      kind: 'request-update';
      from: string;
      reqId: string;
      ready: boolean;
      freqA: number;
      freqB: number;
      at: number;
    }
  | { kind: 'request-cancel'; from: string; reqId: string; reason: 'user' | 'init-failed'; at: number }
  | { kind: 'win'; from: string; reqId: string; at: number }
  | { kind: 'reject'; from: string; reqId: string; reason: 'round-taken'; at: number }
  | { kind: 'grant'; from: string; reqId: string; at: number }
  | { kind: 'abort'; from: string; reqId: string; at: number }
  | { kind: 'owner-released'; from: string; at: number };

export function makePeerId(): string {
  const c = globalThis.crypto as Crypto | undefined;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function shortPeerId(id: string): string {
  return id.replace(/-/g, '').slice(0, 6);
}

export type OutgoingHandoffMessage =
  | { kind: 'hb'; role: PeerRole; ownerPhase?: OwnerPhase; at: number }
  | { kind: 'request'; reqId: string; ready: boolean; freqA: number; freqB: number; at: number }
  | { kind: 'request-update'; reqId: string; ready: boolean; freqA: number; freqB: number; at: number }
  | { kind: 'request-cancel'; reqId: string; reason: 'user' | 'init-failed'; at: number }
  | { kind: 'win'; reqId: string; at: number }
  | { kind: 'reject'; reqId: string; reason: 'round-taken'; at: number }
  | { kind: 'grant'; reqId: string; at: number }
  | { kind: 'abort'; reqId: string; at: number }
  | { kind: 'owner-released'; at: number };

/** BroadcastChannel 封装；同页发出的消息不会回环，from 统一盖本页 peerId。 */
export class HandoffBus {
  readonly peerId: string;
  private channel: BroadcastChannel | null = null;
  onMessage: ((msg: HandoffMessage) => void) | null = null;

  constructor(peerId?: string) {
    this.peerId = peerId ?? makePeerId();
    try {
      this.channel = new BroadcastChannel(HANDOFF_CHANNEL);
      this.channel.onmessage = (event: MessageEvent) => {
        const msg = event.data as HandoffMessage | null;
        if (msg && typeof msg === 'object' && 'kind' in msg && msg.from !== this.peerId) {
          this.onMessage?.(msg);
        }
      };
    } catch {
      // 极端环境（无 BroadcastChannel）下退化为仅靠 Web Locks 与本页状态
      this.channel = null;
    }
  }

  get available(): boolean {
    return this.channel !== null;
  }

  send(msg: OutgoingHandoffMessage): void {
    if (!this.channel) return;
    try {
      this.channel.postMessage({ ...msg, from: this.peerId } as HandoffMessage);
    } catch {
      /* 通道关闭等情况忽略 */
    }
  }

  close(): void {
    try {
      this.channel?.close();
    } catch {
      /* ignore */
    }
    this.channel = null;
    this.onMessage = null;
  }
}

/**
 * Owner 互斥租约：tryAcquire 用 ifAvailable 立即判定；
 * 取得后持有一个长生命周期的 locks.request 回调，直到 release()。
 * 页面销毁时浏览器自动释放锁。
 */
export class OwnerLease {
  private heldRequest: Promise<unknown> | null = null;
  private releaseHold: (() => void) | null = null;
  acquired = false;

  get supported(): boolean {
    return typeof navigator !== 'undefined' && 'locks' in navigator && !!navigator.locks;
  }

  /** 尝试立即取得 owner 锁；已被其他同源页持有时返回 false。 */
  async tryAcquire(): Promise<boolean> {
    if (!this.supported) {
      // 无 Web Locks 的老环境：协议层仍可工作，直接视为取得
      this.acquired = true;
      return true;
    }
    let resolveAcquired: (ok: boolean) => void = () => {};
    const acquired = new Promise<boolean>((resolve) => {
      resolveAcquired = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      this.releaseHold = resolve;
    });
    this.heldRequest = navigator.locks.request(OWNER_LOCK_NAME, { ifAvailable: true }, async (lock) => {
      if (!lock) {
        resolveAcquired(false);
        return false;
      }
      this.acquired = true;
      resolveAcquired(true);
      await hold;
      this.acquired = false;
      return true;
    });
    return acquired;
  }

  /** 释放持有的锁，并等待锁请求真正结束（保证 grant 时锁已空出）。 */
  async release(): Promise<void> {
    const resolveHold = this.releaseHold;
    this.releaseHold = null;
    if (resolveHold) resolveHold();
    const req = this.heldRequest;
    this.heldRequest = null;
    if (req) {
      try {
        await req;
      } catch {
        /* ignore */
      }
    }
    this.acquired = false;
  }
}

/** 对端心跳登记表（用于 owner 判定申请页存活、申请页判定 owner 存活）。 */
export class PeerRegistry {
  private peers = new Map<string, { role: PeerRole; ownerPhase?: OwnerPhase; at: number }>();

  note(msg: Extract<HandoffMessage, { kind: 'hb' }>): void {
    this.peers.set(msg.from, { role: msg.role, ownerPhase: msg.ownerPhase, at: Date.now() });
  }

  touch(peerId: string, role: PeerRole, ownerPhase?: OwnerPhase): void {
    const prev = this.peers.get(peerId);
    this.peers.set(peerId, { role, ownerPhase: ownerPhase ?? prev?.ownerPhase, at: Date.now() });
  }

  isAlive(peerId: string, now = Date.now()): boolean {
    const p = this.peers.get(peerId);
    return !!p && now - p.at <= PEER_TIMEOUT_MS;
  }

  roleOf(peerId: string): PeerRole | undefined {
    return this.peers.get(peerId)?.role;
  }

  liveCount(now = Date.now()): number {
    let n = 0;
    for (const p of this.peers.values()) if (now - p.at <= PEER_TIMEOUT_MS) n++;
    return n;
  }

  /** 最近一个仍存活的 owner 对端 */
  liveOwner(now = Date.now()): { peerId: string; ownerPhase?: OwnerPhase } | null {
    for (const [peerId, p] of this.peers) {
      if (p.role === 'owner' && now - p.at <= PEER_TIMEOUT_MS) {
        return { peerId, ownerPhase: p.ownerPhase };
      }
    }
    return null;
  }

  prune(now = Date.now()): void {
    for (const [id, p] of this.peers) {
      if (now - p.at > PEER_TIMEOUT_MS * 2) this.peers.delete(id);
    }
  }
}
