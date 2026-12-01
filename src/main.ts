import { encodeWav } from './audio/wav';
import {
  HandoffBus,
  OwnerLease,
  PeerRegistry,
  HEARTBEAT_MS,
  shortPeerId,
  type HandoffMessage,
  type OwnerPhase,
  type PeerRole,
} from './handoff';
import './style.css';

interface FreqChangeEvent {
  seq: number;
  freq: number;
  frame: number; // 工作线程全局帧号（= AudioContext 采样帧号）
  contextTimeSec: number;
}

interface RecordedEvent extends FreqChangeEvent {
  sampleIndex: number; // 在本份 WAV 中的样点号（0 = WAV 第一帧）
}

interface ActiveRecord {
  id: number;
  startFrame: number;
  lengthFrames: number;
  chunks: Float32Array[];
  events: RecordedEvent[];
  cancelled: boolean;
}

interface ArchivedSample {
  id: number;
  createdAt: string;
  blobUrl: string;
  sizeBytes: number;
  sampleRate: number;
  lengthFrames: number;
  startFrame: number;
  events: RecordedEvent[];
}

const RECORD_SECONDS = 2;

/** 本页在交接流程中的角色状态 */
type PageMode = 'idle' | 'starting' | 'owner' | 'waiting' | 'taking';
type WaitStage = 'init' | 'arbitrating' | 'winner' | null;

/** owner 页视角的当前交接轮次（同一轮最多一个胜者） */
interface HandoffRound {
  reqId: string;
  winnerPeer: string;
  winnerReady: boolean;
  grantSent: boolean;
  startedAt: number;
}

/** 已创建但尚未接入 destination 的静默音频图（申请页等待期间） */
interface PreparedAudio {
  ctx: AudioContext;
  node: AudioWorkletNode;
  analyser: AnalyserNode;
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少元素 #${id}`);
  return el as T;
};

const freqAInput = $<HTMLInputElement>('freqA');
const freqBInput = $<HTMLInputElement>('freqB');
const newFreqBInput = $<HTMLInputElement>('newFreqB');
const freqSlider = $<HTMLInputElement>('freqSlider');
const toggleBtn = $<HTMLButtonElement>('toggleAudition');
const recordBtn = $<HTMLButtonElement>('recordBtn');
const applyBtn = $<HTMLButtonElement>('applyFreq');
const statusLine = $<HTMLParagraphElement>('statusLine');
const liveLogBody = $<HTMLTableSectionElement>('liveLogBody');
const samplesList = $<HTMLDivElement>('samplesList');
const adjustPanel = $<HTMLElement>('adjustPanel');
const handoffBanner = $<HTMLDivElement>('handoffBanner');
const handoffText = $<HTMLParagraphElement>('handoffText');
const handoffNotice = $<HTMLParagraphElement>('handoffNotice');
const cancelHandoffBtn = $<HTMLButtonElement>('cancelHandoff');
const peerHint = $<HTMLParagraphElement>('peerHint');
const roleBadge = $<HTMLSpanElement>('roleBadge');

// ---- 音频会话状态 ----
let ctx: AudioContext | null = null;
let workletNode: AudioWorkletNode | null = null;
let analyser: AnalyserNode | null = null;
let auditionActive = false;
let currentFreqA = 440;
let currentFreqB = 440;
let eventSeq = 0;
let recordSeq = 0;
let reqSeq = 0;
let activeRecord: ActiveRecord | null = null;
const archive: ArchivedSample[] = [];
const sessionLog: FreqChangeEvent[] = [];

// ---- 多页交接状态 ----
const bus = new HandoffBus();
const lease = new OwnerLease();
const peers = new PeerRegistry();

let mode: PageMode = 'idle';
let waitStage: WaitStage = null;
let myReqId: string | null = null;
let round: HandoffRound | null = null;
let preparedAudio: PreparedAudio | null = null;
let waitingFreqA = 440;
let waitingFreqB = 443;
let notice: string | null = null;
let ownerPhase: OwnerPhase | 'idle' = 'idle';
let remoteOwnerPhase: OwnerPhase | null = null;
/** 每次发起新流程自增；取消会使其失效，用于作废初始化途中的异步续体 */
let flowToken = 0;

function setStatus(text: string): void {
  statusLine.textContent = text;
}

function clampSliderFreq(f: number): number {
  return Math.min(460, Math.max(420, f));
}

function setAdjustEnabled(enabled: boolean): void {
  newFreqBInput.disabled = !enabled;
  freqSlider.disabled = !enabled;
  applyBtn.disabled = !enabled;
  adjustPanel.setAttribute('aria-disabled', String(!enabled));
}

function refreshButtons(): void {
  if (mode === 'owner') {
    toggleBtn.textContent = '停止试听';
    toggleBtn.classList.add('danger');
    toggleBtn.classList.remove('primary');
    toggleBtn.disabled = false;
  } else if (mode === 'waiting') {
    toggleBtn.textContent = '取消接管申请';
    toggleBtn.classList.add('danger');
    toggleBtn.classList.remove('primary');
    toggleBtn.disabled = false;
  } else if (mode === 'starting') {
    toggleBtn.textContent = '正在准备音频…（点击取消）';
    toggleBtn.classList.add('danger');
    toggleBtn.classList.remove('primary');
    toggleBtn.disabled = false;
  } else if (mode === 'taking') {
    toggleBtn.textContent = '正在交接…';
    toggleBtn.classList.remove('primary', 'danger');
    toggleBtn.disabled = true;
  } else {
    toggleBtn.textContent = '开始试听';
    toggleBtn.classList.add('primary');
    toggleBtn.classList.remove('danger');
    toggleBtn.disabled = false;
  }

  freqAInput.disabled = mode !== 'idle';
  // owner 试听中顶部初始频率锁定；等候申请页允许改 B；准备/交接瞬间锁定
  freqBInput.disabled = mode === 'owner' || mode === 'taking' || mode === 'starting';

  const canRecord = mode === 'owner' && auditionActive && activeRecord === null && round === null;
  recordBtn.disabled = !canRecord;
  if (activeRecord) {
    recordBtn.textContent = '留样进行中…（停止试听即作废）';
  } else if (round) {
    recordBtn.textContent = '交接等待中：已暂停新留样';
  } else {
    recordBtn.textContent = `留样 ${RECORD_SECONDS} 秒`;
  }

  setAdjustEnabled((mode === 'owner' && auditionActive) || mode === 'waiting');
}

function renderHandoff(): void {
  roleBadge.classList.remove('role-idle', 'role-owner', 'role-waiting', 'role-starting');
  if (mode === 'owner') {
    roleBadge.textContent = round ? '发声中 · 交接待归档' : '当前发声页';
    roleBadge.classList.add('role-owner');
  } else if (mode === 'waiting') {
    roleBadge.textContent = waitStage === 'winner' ? '申请获准 · 等待交接' : '申请接管中';
    roleBadge.classList.add('role-waiting');
  } else if (mode === 'starting' || mode === 'taking') {
    roleBadge.textContent = mode === 'taking' ? '交接中' : '音频准备中';
    roleBadge.classList.add('role-starting');
  } else {
    roleBadge.textContent = '未试听';
    roleBadge.classList.add('role-idle');
  }

  if (notice) {
    handoffNotice.hidden = false;
    handoffNotice.textContent = notice;
  } else {
    handoffNotice.hidden = true;
    handoffNotice.textContent = '';
  }

  const showBanner = mode === 'starting' || mode === 'waiting' || (mode === 'owner' && round !== null);
  handoffBanner.hidden = !showBanner;
  handoffBanner.classList.toggle('is-owner-pending', mode === 'owner' && round !== null);
  cancelHandoffBtn.hidden = mode !== 'starting' && mode !== 'waiting';

  if (mode === 'starting') {
    handoffText.textContent = '正在初始化本页音频（加载 AudioWorklet）…交接前可取消。';
  } else if (mode === 'waiting') {
    if (waitStage === 'arbitrating') {
      handoffText.textContent = '接管申请已发出，等待当前试听页仲裁；同一轮申请最多一页获准接管。';
    } else {
      const phase = remoteOwnerPhase ?? 'sounding';
      handoffText.textContent =
        `已获准接管。原页${phase === 'recording' ? '正在留样：等本段 2 秒归档完成后停声' : '即将停声'}，` +
        `随后本页播放 A=${waitingFreqA.toFixed(1)} Hz、B=${waitingFreqB.toFixed(1)} Hz。` +
        '等候期间仍可调整 B，交接前可取消。';
    }
  } else if (mode === 'owner' && round) {
    const phase = ownerPhase === 'recording' ? 'recording' : 'sounding';
    handoffText.textContent =
      `另一调音页（${shortPeerId(round.winnerPeer)}）申请接管：` +
      `${phase === 'recording' ? '当前留样归档完成后即停声交接' : '本页即将停声交接'}；` +
      '期间已暂停受理新的留样。';
  }

  const n = peers.liveCount();
  peerHint.textContent =
    n > 0 ? `心跳检测到同浏览器 ${n} 个其他同源调音页。` : '未检测到其他同源调音页；本页可直接开始试听。';
}

function parseFreq(input: HTMLInputElement): number | null {
  const v = Number.parseFloat(input.value);
  if (!Number.isFinite(v) || v < 20 || v > 5000) return null;
  return v;
}

// ---- 音频图生命周期 ----

/** 创建音频上下文与 worklet，但只连到 AnalyserNode、不接 destination：静默就绪。 */
async function prepareAudio(fa: number, fb: number): Promise<PreparedAudio> {
  const audioCtx = new AudioContext();
  await audioCtx.audioWorklet.addModule(new URL('./audio/reed-worklet.js', import.meta.url));
  const node = new AudioWorkletNode(audioCtx, 'reed-beat-processor');
  node.port.onmessage = (e: MessageEvent) => handleWorkletMessage(e.data as Record<string, unknown>);
  const levelAnalyser = audioCtx.createAnalyser();
  levelAnalyser.fftSize = 2048;
  node.connect(levelAnalyser);
  node.port.postMessage({ type: 'init', freqA: fa, freqB: fb });
  return { ctx: audioCtx, node, analyser: levelAnalyser };
}

/** 把静默就绪的音频图接入输出并恢复上下文；用最新频率重新 init。 */
async function activatePrepared(p: PreparedAudio, fa: number, fb: number): Promise<void> {
  p.node.port.postMessage({ type: 'init', freqA: fa, freqB: fb });
  p.analyser.connect(p.ctx.destination);
  if (p.ctx.state === 'suspended') await p.ctx.resume();
  ctx = p.ctx;
  workletNode = p.node;
  analyser = p.analyser;
}

async function disposePrepared(p: PreparedAudio): Promise<void> {
  try {
    p.node.disconnect();
  } catch {
    /* 节点可能已断开 */
  }
  try {
    p.analyser.disconnect();
  } catch {
    /* ignore */
  }
  try {
    await p.ctx.close();
  } catch {
    /* 上下文可能已关闭 */
  }
}

/** 停掉当前 owner 音频会话（不清空档案与换频历史）。 */
async function shutdownOwnerAudio(): Promise<void> {
  // 录音未满就停止 → 通知工作线程作废本次录音
  if (activeRecord && !activeRecord.cancelled) {
    activeRecord.cancelled = true;
    workletNode?.port.postMessage({ type: 'cancelRecord', id: activeRecord.id });
  }
  try {
    workletNode?.disconnect();
  } catch {
    /* 节点可能已关闭 */
  }
  try {
    analyser?.disconnect();
  } catch {
    /* ignore */
  }
  if (ctx) {
    try {
      await ctx.close();
    } catch {
      /* ignore */
    }
  }
  ctx = null;
  workletNode = null;
  analyser = null;
  auditionActive = false;
  activeRecord = null;
}

// ---- 开始 / 接管 / 取消 ----

/** 「开始试听」按钮入口：无锁则直接成为 owner；锁被占用则转为接管申请。 */
async function startFlow(): Promise<void> {
  if (mode !== 'idle') return;
  const fa = parseFreq(freqAInput);
  const fb = parseFreq(freqBInput);
  if (fa === null || fb === null) {
    setStatus('频率无效：请输入 20–5000 Hz 之间的数值。');
    return;
  }

  notice = null;
  const token = ++flowToken;
  mode = 'starting';
  myReqId = `${bus.peerId}:${++reqSeq}`;
  waitStage = 'init';
  refreshButtons();
  renderHandoff();
  setStatus('正在初始化本页音频（加载 AudioWorklet）…');

  let p: PreparedAudio;
  try {
    p = await prepareAudio(fa, fb);
  } catch (err) {
    if (token !== flowToken) return; // 初始化途中被取消，取消流程/续体负责清理
    mode = 'idle';
    myReqId = null;
    waitStage = null;
    notice = '本页音频初始化失败（AudioWorklet 模块加载失败），未发出接管申请；原调音页继续发声。';
    setStatus('音频初始化失败：无法加载音频工作模块，原页不受影响、继续试听。');
    refreshButtons();
    renderHandoff();
    console.error('[handoff] 音频初始化失败:', err);
    return;
  }
  if (token !== flowToken) {
    await disposePrepared(p);
    return;
  }
  preparedAudio = p;

  const gotLock = await lease.tryAcquire();
  if (token !== flowToken) {
    if (gotLock) await lease.release();
    await disposePrepared(p);
    preparedAudio = null;
    return;
  }

  if (gotLock) {
    preparedAudio = null;
    await becomeOwner(p, fa, fb);
    return;
  }

  // 发声锁被其他同源页持有 → 本页作为申请页进入等候
  waitingFreqA = fa;
  waitingFreqB = fb;
  mode = 'waiting';
  waitStage = 'arbitrating';
  bus.send({ kind: 'request', reqId: myReqId, ready: true, freqA: fa, freqB: fb, at: Date.now() });
  setStatus(
    '已向当前试听页申请接管：音频已静默就绪，等待原页停声；若原页正在留样，将等本段归档完成。' +
      '等候期间可调 B，也可取消。',
  );
  refreshButtons();
  renderHandoff();
}

/** 本页直接取得发声权并开播（无竞争路径）。 */
async function becomeOwner(p: PreparedAudio, fa: number, fb: number): Promise<void> {
  try {
    await activatePrepared(p, fa, fb);
  } catch (err) {
    await disposePrepared(p);
    await lease.release();
    mode = 'idle';
    setStatus(`音频启动失败：${String(err)}`);
    refreshButtons();
    renderHandoff();
    return;
  }
  mode = 'owner';
  ownerPhase = 'sounding';
  waitStage = null;
  myReqId = null;
  auditionActive = true;
  currentFreqA = fa;
  currentFreqB = fb;
  eventSeq = 0;
  newFreqBInput.value = String(fb);
  freqSlider.value = String(clampSliderFreq(fb));
  refreshButtons();
  renderHandoff();
  setStatus(
    `试听中：A=${fa.toFixed(1)} Hz，B=${fb.toFixed(1)} Hz，拍频≈${Math.abs(fa - fb).toFixed(2)} Hz。` +
      '本页为同浏览器唯一发声页；可随时调整 B 并留样。',
  );
  bus.send({ kind: 'hb', role: 'owner', ownerPhase: 'sounding', at: Date.now() });
}

/** 申请页收到 grant（或检测到原页消失抢锁成功）后开播。 */
async function takeOver(reason: 'grant' | 'failover'): Promise<void> {
  if (mode !== 'waiting' || !preparedAudio) return;
  const p = preparedAudio;
  mode = 'taking';
  refreshButtons();
  renderHandoff();

  const gotLock = await lease.tryAcquire();
  if (!gotLock) {
    // 原 owner 仍持锁（多为心跳延迟的误判）；回到等候，由 grant/看门狗继续
    mode = 'waiting';
    refreshButtons();
    renderHandoff();
    return;
  }

  const fa = waitingFreqA;
  const fb = waitingFreqB;
  try {
    await activatePrepared(p, fa, fb);
  } catch (err) {
    await disposePrepared(p);
    preparedAudio = null;
    await lease.release();
    mode = 'idle';
    myReqId = null;
    waitStage = null;
    notice = '交接后音频启动失败，本页未发声；可重新点“开始试听”。';
    setStatus(`交接后音频启动失败：${String(err)}`);
    refreshButtons();
    renderHandoff();
    return;
  }

  preparedAudio = null;
  myReqId = null;
  waitStage = null;
  notice = null;
  mode = 'owner';
  ownerPhase = 'sounding';
  auditionActive = true;
  currentFreqA = fa;
  currentFreqB = fb;
  eventSeq = 0;
  newFreqBInput.value = String(fb);
  freqSlider.value = String(clampSliderFreq(fb));
  refreshButtons();
  renderHandoff();
  setStatus(
    reason === 'grant'
      ? `交接完成：本页开始播放 A=${fa.toFixed(1)} Hz、B=${fb.toFixed(1)} Hz，拍频≈${Math.abs(fa - fb).toFixed(2)} Hz。`
      : `原试听页已关闭或刷新，本页自动接管：A=${fa.toFixed(1)} Hz、B=${fb.toFixed(1)} Hz。`,
  );
  bus.send({ kind: 'hb', role: 'owner', ownerPhase: 'sounding', at: Date.now() });
}

/** 申请页在交接完成前取消（按钮/主按钮/关闭页面路径之外的显式取消）。 */
function cancelHandoff(): void {
  if (mode !== 'waiting' && mode !== 'starting') return;
  const reqId = myReqId;
  flowToken += 1; // 作废初始化/锁判定途中的异步续体
  if (reqId) {
    bus.send({ kind: 'request-cancel', reqId, reason: 'user', at: Date.now() });
  }
  const p = preparedAudio;
  preparedAudio = null;
  if (p) void disposePrepared(p);
  mode = 'idle';
  waitStage = null;
  myReqId = null;
  notice = null;
  setStatus('已取消接管申请：原调音页继续发声，本页未启动声音。');
  refreshButtons();
  renderHandoff();
}

/** 申请页未获接管（被 reject 或轮次中止）：清理静默音频并给出持久提示。 */
async function handleLostRound(message: string): Promise<void> {
  const p = preparedAudio;
  preparedAudio = null;
  if (p) await disposePrepared(p);
  mode = 'idle';
  waitStage = null;
  myReqId = null;
  notice = message;
  setStatus(message);
  refreshButtons();
  renderHandoff();
}

// ---- owner 侧仲裁与交接 ----

async function onRemoteRequest(msg: Extract<HandoffMessage, { kind: 'request' }>): Promise<void> {
  // 只有当前 owner 仲裁；idle/waiting 页忽略（迟到或跨轮消息）
  if (mode !== 'owner') return;

  // 同一轮已有胜者（尚未 grant/取消）→ 后来的申请一律拒绝，保证最多一页接管
  if (round) {
    bus.send({ kind: 'reject', reqId: msg.reqId, reason: 'round-taken', at: Date.now() });
    setStatus(`收到调音页 ${shortPeerId(msg.from)} 的接管申请，但本轮已有获准页，已提示该页未接管。`);
    return;
  }

  round = {
    reqId: msg.reqId,
    winnerPeer: msg.from,
    winnerReady: msg.ready,
    grantSent: false,
    startedAt: Date.now(),
  };
  // request 本身即证明申请页存活；为其播种心跳表，避免新标签页首个 1s 心跳
  // 尚未发出时被 owner 看门狗误判为关闭而中止轮次。
  peers.touch(msg.from, 'applicant');
  bus.send({ kind: 'win', reqId: msg.reqId, at: Date.now() });
  setStatus(
    `收到调音页 ${shortPeerId(msg.from)} 的接管申请：` +
      `${ownerPhase === 'recording' ? '当前留样归档完成后再交接' : '现在停声交接'}；本页暂停受理新的留样。`,
  );
  refreshButtons();
  renderHandoff();
  if (msg.ready) await maybeProceedHandoff();
}

function onRemoteCancel(msg: Extract<HandoffMessage, { kind: 'request-cancel' }>): void {
  if (
    mode === 'owner' &&
    round &&
    round.reqId === msg.reqId &&
    round.winnerPeer === msg.from &&
    !round.grantSent
  ) {
    round = null;
    bus.send({ kind: 'abort', reqId: msg.reqId, at: Date.now() });
    setStatus(
      msg.reason === 'init-failed'
        ? '申请页音频初始化失败，接管取消：本页继续试听，留样受理恢复。'
        : '接管申请已取消：本页继续试听，留样受理恢复。',
    );
    refreshButtons();
    renderHandoff();
  }
}

/** 胜者音频就绪且无进行中留样时，立即执行交接；留样中则等 recdone 再次调用。 */
async function maybeProceedHandoff(): Promise<void> {
  const r = round;
  if (!r || r.grantSent || !r.winnerReady || mode !== 'owner') return;
  if (activeRecord !== null) return; // 等这段留样归档（recdone → finalize 后再触发）
  await executeHandoff();
}

async function executeHandoff(): Promise<void> {
  const r = round;
  if (!r || r.grantSent || mode !== 'owner') return;
  r.grantSent = true; // 同步占位，防重入及与取消竞争

  setStatus('原页停声，交接给申请页…');
  await shutdownOwnerAudio();
  await lease.release(); // 先释放发声锁，再发 grant，保证申请页立刻能取得锁

  mode = 'idle';
  ownerPhase = 'idle';
  round = null;

  bus.send({ kind: 'grant', reqId: r.reqId, at: Date.now() });
  bus.send({ kind: 'owner-released', at: Date.now() });
  setStatus(`已完成交接：本页停声，调音页 ${shortPeerId(r.winnerPeer)} 开始播放其 A/B 频率。`);
  refreshButtons();
  renderHandoff();
}

/** owner 页主按钮「停止试听」：若存在等待中的轮次，停声后把交接交给胜者。 */
async function onToggleStopOwner(): Promise<void> {
  if (mode !== 'owner') return;
  const pending = round;
  const hadIncompleteRecord = activeRecord !== null && !activeRecord.cancelled;

  await shutdownOwnerAudio();
  await lease.release();
  mode = 'idle';
  ownerPhase = 'idle';

  if (pending && !pending.grantSent) {
    pending.grantSent = true;
    round = null;
    bus.send({ kind: 'grant', reqId: pending.reqId, at: Date.now() });
    bus.send({ kind: 'owner-released', at: Date.now() });
    setStatus('本页已停止试听；存在等待中的接管申请，已交接给申请页。');
  } else if (hadIncompleteRecord) {
    setStatus('试听已停止：未满 2 秒，本次留样作废；此前的留样与换频记录保留。');
  } else {
    setStatus('试听已停止。');
  }
  refreshButtons();
  renderHandoff();
}

// ---- 总线消息分发 ----

function handleHandoffMessage(msg: HandoffMessage): void {
  switch (msg.kind) {
    case 'hb':
      peers.note(msg);
      if (msg.role === 'owner') remoteOwnerPhase = msg.ownerPhase ?? 'sounding';
      renderHandoff();
      break;
    case 'request':
      void onRemoteRequest(msg);
      break;
    case 'request-update':
      if (mode === 'owner' && round && round.reqId === msg.reqId && round.winnerPeer === msg.from) {
        round.winnerReady = msg.ready;
        if (msg.ready) void maybeProceedHandoff();
      }
      break;
    case 'request-cancel':
      onRemoteCancel(msg);
      break;
    case 'win':
      if (mode === 'waiting' && myReqId === msg.reqId) {
        waitStage = 'winner';
        setStatus('接管申请已获准：等待原页停声（若原页正在留样，则等本段归档完成）。');
        refreshButtons();
        renderHandoff();
      }
      break;
    case 'reject':
      if (mode === 'waiting' && myReqId === msg.reqId) {
        void handleLostRound('同一轮试听已有另一页获准接管，本页未获得交接、不会发声。可再次点“开始试听”发起新申请。');
      }
      break;
    case 'grant':
      if (mode === 'waiting' && myReqId === msg.reqId) {
        void takeOver('grant');
      }
      break;
    case 'abort':
      if (mode === 'waiting' && myReqId === msg.reqId) {
        void handleLostRound('原试听页中止了本次交接（申请页已关闭或取消），本页未接管。');
      }
      break;
    case 'owner-released':
      peers.touch(msg.from, 'idle');
      if (mode === 'waiting') void takeOver('failover');
      break;
  }
}

bus.onMessage = handleHandoffMessage;

// ---- 心跳与看门狗 ----

window.setInterval(() => {
  const role: PeerRole =
    mode === 'owner' ? 'owner' : mode === 'waiting' || mode === 'starting' ? 'applicant' : 'idle';
  bus.send({
    kind: 'hb',
    role,
    ownerPhase: mode === 'owner' ? ownerPhase === 'recording' ? 'recording' : 'sounding' : undefined,
    at: Date.now(),
  });
}, HEARTBEAT_MS);

window.setInterval(() => {
  const now = Date.now();
  peers.prune(now);

  // owner 侧：等待中的胜者页心跳消失（关闭/刷新）→ 取消本轮，本页接着响
  if (mode === 'owner' && round && !peers.isAlive(round.winnerPeer, now)) {
    const r = round;
    round = null;
    bus.send({ kind: 'abort', reqId: r.reqId, at: now });
    setStatus(`申请页 ${shortPeerId(r.winnerPeer)} 已关闭或刷新，交接取消；本页继续试听并恢复留样。`);
    refreshButtons();
    renderHandoff();
  }

  // applicant 侧：owner 心跳消失 → 尝试抢锁自动接管（锁仍被持有时 tryAcquire 返回 false）
  if (mode === 'waiting' && !peers.liveOwner(now)) {
    void takeOver('failover');
  }
}, 500);

// 页面关闭/刷新：尽力通知；锁由浏览器自动释放，心跳超时是兜底
window.addEventListener('pagehide', () => {
  if (mode === 'owner') {
    bus.send({ kind: 'owner-released', at: Date.now() });
  } else if ((mode === 'waiting' || mode === 'starting') && myReqId) {
    bus.send({ kind: 'request-cancel', reqId: myReqId, reason: 'user', at: Date.now() });
  }
});

// ---- 频率调整 ----

function applyFrequency(): void {
  const next = parseFreq(newFreqBInput);
  if (next === null) {
    setStatus('新频率无效：请输入 20–5000 Hz 之间的数值。');
    return;
  }

  // 等候交接期间：调整的是本页待播放的 B，grant 时按最新值 init
  if (mode === 'waiting') {
    if (Math.abs(next - waitingFreqB) < 1e-9) {
      setStatus(`频率未变化（等候中 B 仍为 ${waitingFreqB.toFixed(1)} Hz）。`);
      return;
    }
    waitingFreqB = next;
    freqBInput.value = String(next);
    freqSlider.value = String(clampSliderFreq(next));
    setStatus(
      `等候中 B 已调整为 ${next.toFixed(1)} Hz；交接发声时按此频率播放（A=${waitingFreqA.toFixed(1)} Hz）。`,
    );
    renderHandoff();
    return;
  }

  if (mode !== 'owner' || !workletNode) return;
  if (Math.abs(next - currentFreqB) < 1e-9) {
    setStatus(`频率未变化（B 仍为 ${currentFreqB.toFixed(1)} Hz），不产生换频记录。`);
    return;
  }
  // 工作线程在下一个音频块开头按原相位接续，并回传带精确帧号的生效事件
  workletNode.port.postMessage({ type: 'setFreqB', freq: next });
  setStatus(`换频请求已发出：B → ${next.toFixed(1)} Hz，等待音频线程在下一块边界生效…`);
}

// ---- 留样 ----

function startRecording(): void {
  if (mode !== 'owner' || !auditionActive || !workletNode || !ctx || activeRecord || round) return;
  recordSeq += 1;
  const lengthFrames = Math.round(ctx.sampleRate * RECORD_SECONDS);
  activeRecord = {
    id: recordSeq,
    startFrame: 0,
    lengthFrames,
    chunks: [],
    events: [],
    cancelled: false,
  };
  ownerPhase = 'recording';
  workletNode.port.postMessage({
    type: 'startRecord',
    id: recordSeq,
    lengthFrames,
  });
  bus.send({ kind: 'hb', role: 'owner', ownerPhase: 'recording', at: Date.now() });
  refreshButtons();
  renderHandoff();
  setStatus(`留样 #${recordSeq} 开始：录制接下来 ${RECORD_SECONDS} 秒实际合成声，期间可继续调频。`);
}

function handleWorkletMessage(msg: Record<string, unknown>): void {
  switch (msg.type) {
    case 'freqchange': {
      eventSeq += 1;
      const evt: FreqChangeEvent = {
        seq: eventSeq,
        freq: msg.freq as number,
        frame: msg.frame as number,
        contextTimeSec: ctx ? (msg.frame as number) / ctx.sampleRate : 0,
      };
      currentFreqB = evt.freq;
      sessionLog.push(evt);
      appendLiveLogRow(evt);
      if (activeRecord && evt.frame >= activeRecord.startFrame) {
        activeRecord.events.push({ ...evt, sampleIndex: evt.frame - activeRecord.startFrame });
      }
      setStatus(
        `换频生效：B=${evt.freq.toFixed(1)} Hz @帧 ${evt.frame}（相位连续）。录音中的换频会记入留样清单。`,
      );
      break;
    }
    case 'recording':
      if (activeRecord && activeRecord.id === (msg.id as number)) {
        activeRecord.startFrame = msg.startFrame as number;
      }
      break;
    case 'recchunk':
      if (activeRecord && activeRecord.id === (msg.id as number)) {
        activeRecord.chunks.push(msg.samples as Float32Array);
      }
      break;
    case 'recdone':
      if (activeRecord && activeRecord.id === (msg.id as number)) {
        finalizeRecording(activeRecord, msg.sampleRate as number, msg.lengthFrames as number);
        activeRecord = null;
        ownerPhase = 'sounding';
        bus.send({ kind: 'hb', role: 'owner', ownerPhase: 'sounding', at: Date.now() });
        refreshButtons();
        renderHandoff();
        // 若有等待中的接管轮次，本段归档已完成 → 继续交接
        void maybeProceedHandoff();
      }
      break;
    case 'reccancelled':
      if (activeRecord && activeRecord.id === (msg.id as number)) {
        const expectedLength = activeRecord.lengthFrames;
        const captured = msg.capturedFrames as number;
        activeRecord = null;
        ownerPhase = 'sounding';
        refreshButtons();
        renderHandoff();
        setStatus(
          `留样 #${msg.id as number} 作废（仅录到 ${captured}/${expectedLength} 帧，` +
            `未满 ${RECORD_SECONDS} 秒）。上一份录音与换频记录保留。`,
        );
      }
      break;
  }
}

function finalizeRecording(rec: ActiveRecord, sampleRate: number, lengthFrames: number): void {
  const total = rec.chunks.reduce((n, c) => n + c.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of rec.chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const blob = encodeWav(merged.subarray(0, lengthFrames), sampleRate);
  const blobUrl = URL.createObjectURL(blob);
  const sample: ArchivedSample = {
    id: rec.id,
    createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    blobUrl,
    sizeBytes: blob.size,
    sampleRate,
    lengthFrames,
    startFrame: rec.startFrame,
    events: rec.events,
  };
  archive.push(sample);
  renderSample(sample);
  setStatus(
    `留样 #${sample.id} 完成：${lengthFrames} 帧 / ${(lengthFrames / sampleRate).toFixed(3)} 秒，` +
      `${sample.events.length} 次换频落在录音内。WAV 已可下载。`,
  );
}

function appendLiveLogRow(evt: FreqChangeEvent): void {
  const empty = liveLogBody.querySelector('.empty');
  empty?.remove();
  const tr = document.createElement('tr');
  tr.innerHTML =
    `<td>${evt.seq}</td>` +
    `<td>${evt.freq.toFixed(1)}</td>` +
    `<td>${evt.frame}</td>` +
    `<td>${evt.contextTimeSec.toFixed(4)}</td>`;
  liveLogBody.appendChild(tr);
}

function renderSample(sample: ArchivedSample): void {
  const placeholder = samplesList.querySelector('.hint');
  placeholder?.remove();

  const card = document.createElement('div');
  card.className = 'sample-card';
  const rows = sample.events.length
    ? sample.events
        .map(
          (e) =>
            `<tr><td>${e.seq}</td><td>${e.freq.toFixed(1)}</td><td>${e.sampleIndex}</td>` +
            `<td>${(e.sampleIndex / sample.sampleRate).toFixed(4)}</td></tr>`,
        )
        .join('')
    : '<tr class="empty"><td colspan="4">录音 2 秒内没有换频</td></tr>';

  card.innerHTML =
    `<div class="sample-head">
       <strong>留样 #${sample.id}</strong>
       <span>${sample.createdAt} · ${sample.sampleRate} Hz · ${sample.lengthFrames} 帧 · ${sample.sizeBytes} 字节</span>
       <a class="download" href="${sample.blobUrl}" download="reed-beat-sample-${sample.id}.wav">下载 WAV</a>
     </div>
     <table>
       <thead><tr><th>#</th><th>生效频率 (Hz)</th><th>WAV 样点号</th><th>WAV 内时刻 (s)</th></tr></thead>
       <tbody>${rows}</tbody>
     </table>`;
  samplesList.prepend(card);
}

// ---- 事件绑定 ----
toggleBtn.addEventListener('click', () => {
  if (mode === 'owner') void onToggleStopOwner();
  else if (mode === 'waiting' || mode === 'starting') cancelHandoff();
  else void startFlow();
});
cancelHandoffBtn.addEventListener('click', cancelHandoff);
recordBtn.addEventListener('click', startRecording);
applyBtn.addEventListener('click', applyFrequency);
newFreqBInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') applyFrequency();
});
freqBInput.addEventListener('change', () => {
  if (mode !== 'waiting') return;
  const v = parseFreq(freqBInput);
  if (v === null) {
    setStatus('频率无效：请输入 20–5000 Hz 之间的数值。');
    freqBInput.value = String(waitingFreqB);
    return;
  }
  newFreqBInput.value = String(v);
  applyFrequency();
});
freqBInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
});
freqSlider.addEventListener('input', () => {
  newFreqBInput.value = freqSlider.value;
});
freqSlider.addEventListener('change', applyFrequency);

// 初始 UI
refreshButtons();
renderHandoff();

// ---- 测试钩子（供浏览器自动化核对，不影响正常使用）----
interface HandoffDebugState {
  peerId: string;
  mode: PageMode;
  waitStage: WaitStage;
  myReqId: string | null;
  roundReqId: string | null;
  roundWinnerPeer: string | null;
  ownerPhase: OwnerPhase | 'idle';
  remoteOwnerPhase: OwnerPhase | null;
  pendingFreqA: number;
  pendingFreqB: number;
  currentFreqA: number;
  currentFreqB: number;
  peerCount: number;
  notice: string | null;
  bannerText: string;
  cancelVisible: boolean;
  busAvailable: boolean;
  lockSupported: boolean;
  audioLevel: number;
}

interface TestApi {
  getState: () => {
    auditionActive: boolean;
    currentFreqA: number;
    currentFreqB: number;
    sessionLog: FreqChangeEvent[];
    archive: ArchivedSample[];
    handoff: HandoffDebugState;
  };
  getLatestWav: () => Promise<ArrayBuffer | null>;
  getHandoffState: () => HandoffDebugState;
  getAudioLevel: () => number;
}

function getAudioLevel(): number {
  if (!analyser) return 0;
  const buf = new Float32Array(analyser.fftSize);
  analyser.getFloatTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
  return Math.sqrt(sum / buf.length);
}

function getHandoffDebugState(): HandoffDebugState {
  return {
    peerId: bus.peerId,
    mode,
    waitStage,
    myReqId,
    roundReqId: round?.reqId ?? null,
    roundWinnerPeer: round?.winnerPeer ?? null,
    ownerPhase,
    remoteOwnerPhase,
    pendingFreqA: waitingFreqA,
    pendingFreqB: waitingFreqB,
    currentFreqA,
    currentFreqB,
    peerCount: peers.liveCount(),
    notice,
    bannerText: handoffText.textContent ?? '',
    cancelVisible: !cancelHandoffBtn.hidden,
    busAvailable: bus.available,
    lockSupported: lease.supported,
    audioLevel: getAudioLevel(),
  };
}

(window as unknown as { __app: TestApi }).__app = {
  getState: () => ({
    auditionActive,
    currentFreqA,
    currentFreqB,
    sessionLog: [...sessionLog],
    archive: archive.map((s) => ({ ...s, events: [...s.events] })),
    handoff: getHandoffDebugState(),
  }),
  getLatestWav: async () => {
    const last = archive[archive.length - 1];
    if (!last) return null;
    const res = await fetch(last.blobUrl);
    return res.arrayBuffer();
  },
  getHandoffState: getHandoffDebugState,
  getAudioLevel: getAudioLevel,
};
