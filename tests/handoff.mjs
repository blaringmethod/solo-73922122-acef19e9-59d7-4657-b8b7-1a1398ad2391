/**
 * 多同源标签页「试听交接」端到端验证（Playwright + 真实 Chromium，同一 BrowserContext
 * 内开多个 page，等价于同一浏览器的多个调音页标签）。
 *
 * 覆盖需求：
 *  1. 留样中接管：A 页正在 2 秒留样时 B 页申请；B 等候期间调 B；A 归档完成后才停声交接；
 *     交接后 B 发声（电平 > 阈值、频率为等候时调整值），A 静音且留样已归档。
 *  2. 等候时取消：C 页在原页留样窗口内申请并获准；点「取消接管申请」后 C 回到 idle、
 *     原页始终 owner 且继续响，取消后轮次清除、留样完成、留样按钮恢复可用。
 *  3. 同一轮多个申请：D/E 同时申请，恰好一页获胜、另一页出现“未接管”提示且不发声；
 *     胜者用主按钮取消，原页继续。
 *  4. 原页关闭 → 等待中的申请页自动接管；原页刷新 → 申请页自动接管；
 *     原 owner 关闭后全新页面点开始可直接取得发声权。
 *  5. 新页音频初始化失败（拦截 worklet）→ 申请不成立，原页接着响且能正常留样。
 *
 * 运行：先在仓库根目录 npm run build 并启动 npm run preview（或 Docker Compose 的 8080），
 * 然后：node tests/handoff.mjs        （可用 APP_URL 覆盖地址）
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize, extname } from 'node:path';

const BASE = process.env.APP_URL || 'http://127.0.0.1:8000';
const ART = '/workspace/tests/artifacts';
const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const FAIL_PORT = Number(process.env.FAIL_PORT || 8009);
const FAIL_URL = process.env.FAIL_APP_URL || `http://127.0.0.1:${FAIL_PORT}/`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error('断言失败: ' + msg);
};

mkdirSync(ART, { recursive: true });

// 故障站点：托管同一份 dist，但对 AudioWorklet 模块返回 404，
// 用于确定性地验证“新页音频初始化失败 → 申请不成立、原页继续”。
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const failServer = createServer(async (req, res) => {
  try {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (urlPath.includes('reed-worklet')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('worklet missing (fault injection)');
      return;
    }
    const rel = urlPath === '/' ? '/index.html' : urlPath;
    const file = normalize(join(DIST, rel));
    if (!file.startsWith(DIST)) {
      res.writeHead(403).end('forbidden');
      return;
    }
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  }
});
await new Promise((resolve) => failServer.listen(FAIL_PORT, '127.0.0.1', resolve));

const browser = await chromium.launch({
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
});
const context = await browser.newContext({ viewport: { width: 1280, height: 1100 } });

const pageErrors = [];
const consoleErrors = [];
let tabSeq = 0;

async function newTab(name) {
  const page = await context.newPage();
  const label = `${name}#${++tabSeq}`;
  page.on('pageerror', (e) => pageErrors.push(`[${label}] ${String(e)}`));
  page.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(`[${label}] ${m.text()}`);
  });
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__app), null, { timeout: 10000 });
  return { page, label };
}

const handoff = (page) => page.evaluate(() => window.__app.getHandoffState());
const level = (page) => page.evaluate(() => window.__app.getAudioLevel());

async function waitHandoff(page, pred, timeoutMs = 15000, label = '') {
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < timeoutMs) {
    last = await handoff(page);
    if (await pred(last)) return last;
    await sleep(150);
  }
  throw new Error(`等待交接状态超时（${label}），最后状态: ${JSON.stringify(last)}`);
}

async function waitArchiveCount(page, count, timeoutMs = 15000) {
  const t0 = Date.now();
  let state = null;
  while (Date.now() - t0 < timeoutMs) {
    state = await page.evaluate(() => window.__app.getState());
    if (state.archive.length >= count) return state;
    await sleep(200);
  }
  throw new Error(`等待留样数量 ${count} 超时，当前 ${state?.archive.length}`);
}

async function maxLevel(page, ms = 700) {
  let max = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    max = Math.max(max, await level(page));
    await sleep(90);
  }
  return max;
}

const results = [];
function check(name, cond, detail = '') {
  assert(cond, `${name} ${detail}`);
  results.push(`✓ ${name}${detail ? ' — ' + detail : ''}`);
  console.log(results[results.length - 1]);
}

try {
  // ============ 场景 1：留样中接管 + 等候时调 B ============
  console.log('\n=== 场景 1：A 留样中，B 申请接管，等候期间调 B（443→449）===');
  const A = await newTab('A-原页');
  const B = await newTab('B-申请页');

  await A.page.fill('#freqA', '440');
  await A.page.fill('#freqB', '443');
  await A.page.click('#toggleAudition');
  await waitHandoff(A.page, (h) => h.mode === 'owner', 10000, 'A 成为 owner');
  check('A 先开始试听并持有发声权', (await handoff(A.page)).mode === 'owner');
  const aLevel = await maxLevel(A.page, 600);
  check('A 实际合成电平 > 0.1（确实在发声）', aLevel > 0.1, `RMS max=${aLevel.toFixed(3)}`);
  check('B 尚未启动，电平为 0', (await level(B.page)) === 0);

  // A 开始留样（2 秒窗口）
  await A.page.click('#recordBtn');
  await waitHandoff(A.page, (h) => h.ownerPhase === 'recording', 5000, 'A 进入留样');
  console.log('…A 留样已开始，B 点击「开始试听」申请接管…');

  await B.page.fill('#freqA', '440');
  await B.page.fill('#freqB', '443');
  await B.page.click('#toggleAudition');
  const bWin = await waitHandoff(
    B.page,
    (h) => h.mode === 'waiting' && h.waitStage === 'winner',
    10000,
    'B 成为本轮胜者等候',
  );
  check('B 收到 win，进入“已获准·等待交接”', bWin.waitStage === 'winner', `req=${bWin.myReqId?.slice(0, 24)}`);
  const aRound = await handoff(A.page);
  check('A 的轮次记录指向 B', aRound.roundWinnerPeer === bWin.peerId, `A.roundWinner=${aRound.roundWinnerPeer?.slice(0, 8)}`);
  const aRecordDisabled = await A.page.$eval('#recordBtn', (el) => el.disabled);
  check('A 在交接轮次期间禁用留样按钮（暂停受理新留样）', aRecordDisabled === true);

  // 等候期间调 B：443 → 449
  await B.page.fill('#newFreqB', '449');
  await B.page.click('#applyFreq');
  const bWait = await waitHandoff(B.page, (h) => h.pendingFreqB === 449, 5000, '等候中 B=449 生效');
  check('等候期间调整 B 被接受并待交接生效', bWait.pendingFreqB === 449 && bWait.pendingFreqA === 440,
    `pending A=${bWait.pendingFreqA} B=${bWait.pendingFreqB}`);
  check('B 的取消按钮可见', bWait.cancelVisible === true);

  // 记录“原页留样中 + 申请页等候”的重叠窗口并截图（留样中接管的证据）
  let sawOverlap = false;
  for (let i = 0; i < 24; i++) {
    const hA = await handoff(A.page);
    const hB = await handoff(B.page);
    if (hA.ownerPhase === 'recording' && hB.mode === 'waiting') {
      sawOverlap = true;
      break;
    }
    if (hB.mode === 'owner') break;
    await sleep(100);
  }
  check('观察到“原页留样归档中、申请页等候”的交接窗口', sawOverlap);
  await B.page.screenshot({ path: `${ART}/handoff-1-waiting-during-record.png` });
  console.log('  截图: tests/artifacts/handoff-1-waiting-during-record.png');

  // 等 A 这段留样归档完成 → A 停声 → B 开播
  const bOwner = await waitHandoff(B.page, (h) => h.mode === 'owner', 15000, 'B 接管成为 owner');
  check('留样归档后 B 接管发声', bOwner.mode === 'owner');
  const aAfter = await handoff(A.page);
  check('A 交接后回到 idle 且不再是 owner', aAfter.mode === 'idle');
  const aState = await A.page.evaluate(() => window.__app.getState());
  check('A 的这段留样已归档（archive=1）后才交接', aState.archive.length === 1,
    `留样 #${aState.archive[0]?.id}，${aState.archive[0]?.lengthFrames} 帧`);
  check('B 以等候时调整的 B=449 播放', (await B.page.evaluate(() => window.__app.getState())).currentFreqB === 449,
    'currentFreqB=449');

  await sleep(400);
  const bLevel = await maxLevel(B.page, 900);
  const aLevelAfter = await level(A.page);
  check('接管后 B 电平 > 0.1（唯一发声页）', bLevel > 0.1, `RMS max=${bLevel.toFixed(3)}`);
  check('交接后 A 电平为 0（已停声）', aLevelAfter === 0, `level=${aLevelAfter}`);
  await B.page.screenshot({ path: `${ART}/handoff-2-takeover-owner.png`, fullPage: true });
  console.log('  截图: tests/artifacts/handoff-2-takeover-owner.png');

  // ============ 场景 2：等候时取消（留样窗口内） ============
  console.log('\n=== 场景 2：C 在 B 留样窗口内申请，等候时取消 ===');
  const C = await newTab('C-取消页');
  // B 再开一段留样，制造等候窗口
  await B.page.click('#recordBtn');
  await waitHandoff(B.page, (h) => h.ownerPhase === 'recording', 5000, 'B 再次留样');

  await C.page.fill('#freqA', '440');
  await C.page.fill('#freqB', '443');
  await C.page.click('#toggleAudition');
  const cWin = await waitHandoff(
    C.page,
    (h) => h.mode === 'waiting' && h.waitStage === 'winner',
    10000,
    'C 获准等候',
  );
  check('C 成为本轮胜者', cWin.waitStage === 'winner');
  await C.page.screenshot({ path: `${ART}/handoff-3-cancel-waiting.png` });
  console.log('  截图: tests/artifacts/handoff-3-cancel-waiting.png');

  // 等候期间原页 B 始终在响
  const bLevelDuringWait = await maxLevel(B.page, 500);
  check('等候取消前原页 B 持续发声', bLevelDuringWait > 0.1, `RMS max=${bLevelDuringWait.toFixed(3)}`);

  // 点横幅里的「取消接管申请」
  await C.page.click('#cancelHandoff');
  await waitHandoff(C.page, (h) => h.mode === 'idle', 5000, 'C 取消后回到 idle');
  const cAfter = await handoff(C.page);
  check('C 取消后回到未试听状态且无持久失败提示', cAfter.mode === 'idle' && !cAfter.notice);
  check('C 从未发声（电平 0）', (await level(C.page)) === 0);

  const bRoundAfterCancel = await waitHandoff(B.page, (h) => h.roundReqId === null && h.mode === 'owner', 5000, 'B 轮次清除');
  check('B 收到取消后轮次清除、仍为 owner', bRoundAfterCancel.mode === 'owner');
  const bLevelAfterCancel = await maxLevel(B.page, 700);
  check('取消后原页 B 接着响', bLevelAfterCancel > 0.1, `RMS max=${bLevelAfterCancel.toFixed(3)}`);

  // B 的留样照常归档，且留样按钮恢复可用（暂停受理仅在等候轮次期间）
  const bArchiveBefore = (await B.page.evaluate(() => window.__app.getState())).archive.length;
  const bArchived = await waitArchiveCount(B.page, bArchiveBefore + 1, 15000);
  check('取消不影响原页当前留样归档', bArchived.archive.length === bArchiveBefore + 1);
  await waitHandoff(B.page, (h) => h.ownerPhase === 'sounding', 5000);
  const recordDisabled = await B.page.$eval('#recordBtn', (el) => el.disabled);
  check('轮次结束后 B 恢复受理新留样（按钮可用）', recordDisabled === false);
  await C.page.close();

  // ============ 场景 3：同一轮多个申请，最多一页接管 ============
  console.log('\n=== 场景 3：D/E 同时申请同一轮，仅一页接管，另一页有提示 ===');
  const D = await newTab('D-申请1');
  const E = await newTab('E-申请2');
  await D.page.fill('#freqB', '444');
  await E.page.fill('#freqB', '445');

  // B 开始留样，把轮次窗口拉开到 2 秒，保证两个申请落在同一轮
  await B.page.click('#recordBtn');
  await waitHandoff(B.page, (h) => h.ownerPhase === 'recording', 5000, 'B 第三段留样');

  await Promise.all([D.page.click('#toggleAudition'), E.page.click('#toggleAudition')]);

  let hD = null;
  let hE = null;
  await waitHandoff(
    D.page,
    async (h) => {
      hD = h;
      hE = await handoff(E.page);
      const winnerCount = [hD, hE].filter((x) => x.mode === 'waiting' && x.waitStage === 'winner').length;
      const loserNoticed = [hD, hE].some((x) => x.notice && /另一页|未获得交接/.test(x.notice));
      return winnerCount === 1 && loserNoticed;
    },
    15000,
    '多申请仲裁结束',
  );
  hE = await handoff(E.page);
  const dWins = hD.mode === 'waiting' && hD.waitStage === 'winner';
  const eWins = hE.mode === 'waiting' && hE.waitStage === 'winner';
  check('同一轮恰好一页获准', dWins !== eWins && (dWins || eWins), `D=${hD.mode}/${hD.waitStage} E=${hE.mode}/${hE.waitStage}`);

  const winner = dWins ? D : E;
  const loser = dWins ? E : D;
  const hLoser = await handoff(loser.page);
  check('未接管页出现明确提示', /另一页|未获得交接/.test(hLoser.notice ?? ''), hLoser.notice ?? '');
  check('未接管页回到 idle 且不发声', hLoser.mode === 'idle' && (await level(loser.page)) === 0);
  const hWinner = await handoff(winner.page);
  check('获胜页仍在等候交接', hWinner.mode === 'waiting' && hWinner.waitStage === 'winner');
  await loser.page.screenshot({ path: `${ART}/handoff-4-loser-notice.png` });
  console.log(`  仲裁结果: ${winner.label} 获胜；${loser.label} 收到未接管提示（截图 handoff-4-loser-notice.png）`);

  // 胜者用主按钮（而非横幅按钮）取消 → 原页继续
  await winner.page.click('#toggleAudition');
  await waitHandoff(winner.page, (h) => h.mode === 'idle', 5000, '胜者主按钮取消');
  await waitHandoff(B.page, (h) => h.roundReqId === null && h.mode === 'owner', 5000, 'B 轮次随取消清除');
  check('胜者取消后原页 B 仍为 owner 且发声', (await handoff(B.page)).mode === 'owner' && (await maxLevel(B.page, 500)) > 0.1);
  await waitArchiveCount(B.page, (await B.page.evaluate(() => window.__app.getState())).archive.length + 1, 15000);
  check('多申请轮次取消后 B 的留样仍归档完成', true);
  await D.page.close();
  await E.page.close();

  // ============ 场景 4：原页关闭 / 刷新后的接管与重新开始 ============
  console.log('\n=== 场景 4：原页关闭/刷新后其他页可接管或重新开始 ===');
  const F = await newTab('F-接管页');
  await B.page.click('#recordBtn');
  await waitHandoff(B.page, (h) => h.ownerPhase === 'recording', 5000, 'B 留样（关闭场景）');
  await F.page.click('#toggleAudition');
  await waitHandoff(F.page, (h) => h.mode === 'waiting' && h.waitStage === 'winner', 10000, 'F 等候');
  console.log('…关闭原 owner 页 B…');
  await B.page.close();
  const fOwner = await waitHandoff(F.page, (h) => h.mode === 'owner', 12000, 'B 关闭后 F 自动接管');
  check('原页关闭后等待中的 F 自动接管', fOwner.mode === 'owner');
  check('F 接管后有发声电平', (await maxLevel(F.page, 800)) > 0.1, `RMS max=${(await maxLevel(F.page, 300)).toFixed(3)}`);
  await F.page.screenshot({ path: `${ART}/handoff-5-after-owner-closed.png`, fullPage: true });

  // 刷新当前 owner F：G 等候中应自动接管
  const G = await newTab('G-刷新接管页');
  await F.page.click('#recordBtn');
  await waitHandoff(F.page, (h) => h.ownerPhase === 'recording', 5000, 'F 留样（刷新场景）');
  await G.page.click('#toggleAudition');
  await waitHandoff(G.page, (h) => h.mode === 'waiting' && h.waitStage === 'winner', 10000, 'G 等候');
  console.log('…刷新原 owner 页 F…');
  await F.page.reload({ waitUntil: 'networkidle' });
  await F.page.waitForFunction(() => Boolean(window.__app), null, { timeout: 10000 });
  const gOwner = await waitHandoff(G.page, (h) => h.mode === 'owner', 15000, 'F 刷新后 G 自动接管');
  check('原页刷新后等待中的 G 自动接管', gOwner.mode === 'owner');
  check('G 接管后有发声电平', (await maxLevel(G.page, 800)) > 0.1);
  const fReloaded = await handoff(F.page);
  check('刷新后的 F 是全新 idle 页', fReloaded.mode === 'idle');

  // 关闭 G（当前 owner）后，全新 H 页点开始可直接取得发声权
  const H = await newTab('H-新页');
  await G.page.close();
  await sleep(600);
  await H.page.click('#toggleAudition');
  const hOwner = await waitHandoff(H.page, (h) => h.mode === 'owner', 12000, 'H 直接开始');
  check('原 owner 关闭后新页点开始直接成为 owner（无需等待仲裁）', hOwner.mode === 'owner');
  check('H 有发声电平', (await maxLevel(H.page, 700)) > 0.1);

  // ============ 场景 5：新页音频初始化失败，原页接着响 ============
  console.log('\n=== 场景 5：申请页 worklet 404 初始化失败（独立上下文+故障站点），原页 H 继续 ===');
  // 用独立 BrowserContext（独立缓存/锁分区）+ 自带的 worklet 404 站点，确保初始化必然失败
  const failContext = await browser.newContext({ viewport: { width: 1280, height: 1100 } });
  const I = await failContext.newPage();
  const iPageErrors = [];
  I.on('pageerror', (e) => iPageErrors.push(String(e)));
  await I.goto(FAIL_URL, { waitUntil: 'networkidle' });
  await I.waitForFunction(() => Boolean(window.__app), null, { timeout: 10000 });
  await I.click('#toggleAudition');
  const iFailed = await waitHandoff(
    I,
    (h) => h.mode === 'idle' && /初始化失败/.test(h.notice ?? ''),
    10000,
    'I 初始化失败提示',
  );
  check('初始化失败的申请页回到 idle 并给出原因提示', /初始化失败/.test(iFailed.notice ?? ''), iFailed.notice ?? '');
  check('初始化失败无未捕获异常', iPageErrors.length === 0, iPageErrors.join(' | '));
  const hStillOwner = await handoff(H.page);
  check('初始化失败不影响原页 H：H 仍是 owner', hStillOwner.mode === 'owner');
  check('H 持续发声', (await maxLevel(H.page, 600)) > 0.1);
  const hArchiveBefore = (await H.page.evaluate(() => window.__app.getState())).archive.length;
  await H.page.click('#recordBtn');
  await waitArchiveCount(H.page, hArchiveBefore + 1, 15000);
  check('初始化失败后原页 H 仍可正常留样归档', true);
  await failContext.close();

  // ============ 汇总 ============
  await sleep(300);
  const uncaught = pageErrors.filter((e) => !/Execution context was destroyed|Target closed/.test(e));
  check('所有页面无未捕获 JS 异常', uncaught.length === 0, uncaught.join(' || '));

  console.log(`\n共 ${results.length} 项断言全部通过 ✅`);
  if (consoleErrors.length) {
    console.log(`\n（预期内/可接受的 console.error 共 ${consoleErrors.length} 条，主要来自场景 5 拦截 worklet）:`);
    for (const e of consoleErrors.slice(0, 12)) console.log('  - ' + e.slice(0, 180));
  }
  await context.close();
  await failContext.close().catch(() => {});
  await browser.close();
  failServer.close();
  process.exit(0);
} catch (err) {
  console.error('\n❌ 交接测试失败:', err);
  console.error('\n页面异常:', pageErrors.slice(0, 10).join('\n'));
  console.error('\nconsole 错误:', consoleErrors.slice(0, 10).join('\n'));
  await context.close().catch(() => {});
  await browser.close().catch(() => {});
  failServer.close().catch(() => {});
  process.exit(1);
}
