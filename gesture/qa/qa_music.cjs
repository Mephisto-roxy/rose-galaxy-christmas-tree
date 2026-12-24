// 背景音乐循环验收（正常页面）：接近音轨末尾的真实 loop、片尾开关、关后不自行出声、自动爱心循环不受影响、自动播放解锁与 capture 有限时长
// 用法： node gesture/qa/qa_music.cjs [all|loop|off|misc|unlock]
const fs = require('node:fs');
const path = require('node:path');
const {
  ROOT, sleep, startServer, stopServer, launchBrowser, collectIssues, state, waitState, makeChecker,
} = require('./qa_common.cjs');

const MODE = process.argv[2] || 'all';
const SHOTS = process.env.QA_SHOTS || path.join(ROOT, 'gesture', 'qa', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const allFails = [];
function section(name) { console.log(`\n================ ${name} ================`); return makeChecker(name); }
function finish(name, fails) { allFails.push(...fails); if (fails.length) console.log(`SECTION ${name} FAILED: ${fails.length}`); }

async function openAudioPage(browser, url, opts = {}) {
  const mobile = !!opts.mobile;
  const ctx = await browser.newContext({ viewport: { width: opts.w || 1440, height: opts.h || 900 }, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
  await ctx.addInitScript(() => {
    window.__audioLog = [];
    const hook = () => {
      const a = document.getElementById('bgm');
      if (!a || a.__hooked) return;
      a.__hooked = true;
      ['play', 'pause', 'ended'].forEach(ev => a.addEventListener(ev, () => {
        window.__audioLog.push({ ev, t: Math.round(performance.now()), ct: +a.currentTime.toFixed(2), paused: a.paused, loop: a.loop });
      }));
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hook); else hook();
  });
  const page = await ctx.newPage();
  const issues = collectIssues(page);
  const baseQuery = opts.query || '';
  const query = opts.defaultGesture ? baseQuery : (baseQuery ? baseQuery + '&gesture=off' : '?gesture=off');
  await page.goto(url + query, { waitUntil: 'load' });
  await page.waitForFunction(() => window.ready === true, null, { timeout: 90000 });
  return { ctx, page, issues };
}

const audioLog = page => page.evaluate(() => window.__audioLog || []);
const countEv = (log, ev) => log.filter(x => x.ev === ev).length;

async function seekNearEndAndWaitWrap(page, pass, label, timeout = 2500) {
  const before = await state(page);
  await page.evaluate(() => {
    const a = document.getElementById('bgm');
    a.currentTime = Math.max(0, a.duration - 0.30);
  });
  const t0 = Date.now();
  let s = before;
  while (Date.now() - t0 < timeout) {
    s = await state(page);
    if (!s.hint.paused && s.hint.ct >= 0 && s.hint.ct < 1.2 && !s.hint.ended) break;
    await sleep(25);
  }
  const wrapped = !s.hint.paused && !s.hint.ended && s.hint.ct >= 0 && s.hint.ct < 1.2;
  pass(wrapped, `${label}: audio wraps to start near track end while still playing`, { before: { ct: before.hint.ct, paused: before.hint.paused, playT: before.playT }, after: s.hint, playT: s.playT });
  pass(s.hint.loop === true && s.hint.paused === false, `${label}: loop=true and not paused after wrap`, s.hint);
  pass(s.playT > before.playT && s.playT > 18.6, `${label}: timeline did not restart on audio loop (playT ${before.playT} -> ${s.playT})`, { before: before.playT, after: s.playT });
  pass(s.greetOpacity === '1' && s.finished === true, `${label}: greeting/film-end state intact after audio loop`, { greet: s.greetOpacity, finished: s.finished });
  pass(s.heart.state !== 'waiting' && s.heart.progress >= 0, `${label}: particle/heart animation state not reset by audio loop`, s.heart);
  return s;
}

async function testLoop(browser) {
  const { pass, fails } = section('music-loop-post-film');
  const server = await startServer();
  try {
    const { ctx, page, issues } = await openAudioPage(browser, server.url);
    let s = await state(page);
    // 初始自动播放
    s = await waitState(page, x => !x.hint.paused && x.hint.dur > 1 && x.hint.show, 8000, 'music autoplay');
    pass(s.hint.show && s.hint.text === '关闭音乐' && s.hint.aria === 'true', 'initial: music button shows 关闭音乐 (aria-pressed=true)', s.hint);
    pass(s.hint.loop === true && Math.abs(s.hint.rate - 18 / 18.6) < 0.002 && Math.abs(s.hint.vol - 0.55) < 0.01, 'initial: loop enabled, rate 18/18.6, volume 0.55', s.hint);
    let log = await audioLog(page);
    pass(countEv(log, 'play') === 1 && countEv(log, 'pause') === 0 && countEv(log, 'ended') === 0, 'initial: one play event, no pause/ended yet', log);

    // 等到片尾 18.6s
    s = await waitState(page, x => x.finished === true, 30000, 'film end');
    pass(s.playT >= 18.6 && s.playT < 20.5, `film ends at ~18.6s (playT=${s.playT})`, s.playT);
    pass(s.hint.paused === false && s.hint.loop === true, 'at film end: music keeps playing (no pause at 18.6s)', s.hint);
    pass(s.hint.show === true && s.hint.text === '关闭音乐' && s.hint.aria === 'true', 'at film end: music control remains visible and usable', s.hint);
    pass(s.greetOpacity === '1' && s.finished === true, 'at film end: greeting shown and film marked finished', { greet: s.greetOpacity, finished: s.finished });
    log = await audioLog(page);
    pass(countEv(log, 'ended') === 0 && countEv(log, 'play') === 1 && countEv(log, 'pause') === 0, 'at film end: audio looped without ended/pause/play churn', log);
    pass(s.heart.state === 'heartHold' || s.heart.state === 'toTree' || s.heart.state === 'toHeart', 'at film end: auto heart cycle running (not reset)', s.heart);
    await sleep(300);
    await page.screenshot({ path: path.join(SHOTS, 'desktop-10-post-film-music-playing.png') });

    // 接近音轨末尾真实 loop（片尾后）
    let s2 = await seekNearEndAndWaitWrap(page, pass, 'post-film loop');
    await sleep(600);
    s = await state(page);
    pass(s.hint.ct > s2.hint.ct && !s.hint.paused, 'post-film loop: currentTime continues advancing after wrap', { before: s2.hint.ct, after: s.hint.ct });
    log = await audioLog(page);
    pass(countEv(log, 'ended') === 0 && countEv(log, 'play') === 1 && countEv(log, 'pause') === 0, 'post-film loop: still one play, zero ended', log);

    // 片尾后关闭音乐：保持关闭，不自行出声
    await page.click('#hint');
    s = await waitState(page, x => x.hint.paused === true, 2000, 'muted post-film');
    const ctOff = s.hint.ct;
    pass(s.hint.show === true && s.hint.text === '开启音乐' && s.hint.aria === 'false', 'post-film OFF: button stays visible, shows 开启音乐', s.hint);
    const playTOff = s.playT;
    await sleep(2600);
    s = await state(page);
    pass(s.hint.paused === true && Math.abs(s.hint.ct - ctOff) < 0.02, 'post-film OFF: stays paused, currentTime unchanged', { before: ctOff, after: s.hint.ct, paused: s.hint.paused });
    pass(s.playT > playTOff + 2.2 && s.playT > 22, 'post-film OFF: film timeline/heart cycle continues (playT advances)', { before: playTOff, after: s.playT });
    pass(s.heart.state !== 'waiting', 'post-film OFF: auto heart cycle continues unaffected', s.heart);
    log = await audioLog(page);
    pass(countEv(log, 'pause') === 1 && countEv(log, 'play') === 1 && countEv(log, 'ended') === 0, 'post-film OFF: only the user pause happened (no auto sound)', log);
    await page.screenshot({ path: path.join(SHOTS, 'desktop-11-post-film-music-off.png') });

    // 片尾后重新开启：继续播放并仍可循环
    await page.click('#hint');
    s = await waitState(page, x => x.hint.paused === false && x.hint.text === '关闭音乐', 3000, 're-enabled post-film');
    pass(s.hint.aria === 'true' && s.hint.loop === true, 'post-film ON: resumes playing with loop', s.hint);
    await sleep(500);
    s = await state(page);
    pass(s.hint.ct > ctOff - 0.05 && !s.hint.paused, 'post-film ON: resumes from paused position (does not restart track/timeline)', { ctOff, now: s.hint.ct });
    s2 = await seekNearEndAndWaitWrap(page, pass, 'post-film re-enabled loop');
    log = await audioLog(page);
    pass(countEv(log, 'play') === 2 && countEv(log, 'pause') === 1 && countEv(log, 'ended') === 0, 'post-film ON: play count 2, pause 1, ended 0', log);
    pass(issues.length === 0, 'post-film music page has no console issues', issues);
    await ctx.close();
  } finally {
    await stopServer(server);
  }
  finish('music-loop-post-film', fails);
}

async function testOffBeforeEnd(browser) {
  const { pass, fails } = section('music-off-before-end');
  const server = await startServer();
  try {
    const { ctx, page, issues } = await openAudioPage(browser, server.url);
    let s = await waitState(page, x => !x.hint.paused && x.hint.dur > 1, 8000, 'playing');
    await page.click('#hint');
    s = await waitState(page, x => x.hint.paused === true, 2000, 'muted early');
    const ctOff = s.hint.ct;
    pass(s.hint.show && s.hint.text === '开启音乐' && s.hint.aria === 'false', 'early OFF: button shows 开启音乐', s.hint);
    s = await waitState(page, x => x.finished === true && x.playT >= 19.3, 28000, 'past film end while muted');
    pass(s.hint.paused === true && Math.abs(s.hint.ct - ctOff) < 0.02, 'early OFF: remains silent through film end and after', { ctOff, now: s.hint.ct, paused: s.hint.paused });
    pass(s.hint.show === true && s.hint.text === '开启音乐' && s.hint.aria === 'false', 'early OFF: control still visible after film end', s.hint);
    pass(s.greetOpacity === '1' && s.finished === true, 'early OFF: film/greeting still completes normally', { greet: s.greetOpacity, finished: s.finished });
    const log0 = await audioLog(page);
    pass(countEv(log0, 'pause') === 1 && countEv(log0, 'play') === 1 && countEv(log0, 'ended') === 0, 'early OFF: no extra play/ended events through film end', log0);
    pass(s.heart.state !== 'waiting', 'early OFF: auto heart cycle continues', s.heart);
    await page.screenshot({ path: path.join(SHOTS, 'desktop-12-film-end-muted.png') });

    // 片尾后手动开启：从暂停位置继续并可循环
    await page.click('#hint');
    s = await waitState(page, x => x.hint.paused === false && x.hint.text === '关闭音乐', 3000, 'enabled post-film');
    pass(s.hint.loop === true && s.hint.aria === 'true', 'early OFF -> ON after film end: plays with loop', s.hint);
    await sleep(500);
    s = await state(page);
    pass(s.hint.ct > ctOff - 0.05 && !s.hint.paused, 'early OFF -> ON resumes from paused position', { ctOff, now: s.hint.ct });
    await seekNearEndAndWaitWrap(page, pass, 'after early-off re-enable');
    const log1 = await audioLog(page);
    pass(countEv(log1, 'play') === 2 && countEv(log1, 'pause') === 1 && countEv(log1, 'ended') === 0, 'after re-enable: play 2, pause 1, ended 0', log1);
    pass(issues.length === 0, 'early-off page has no console issues', issues);
    await ctx.close();
  } finally {
    await stopServer(server);
  }
  finish('music-off-before-end', fails);
}

async function testMisc(browser) {
  const { pass, fails } = section('music-mute-capture');
  const server = await startServer();
  try {
    // ?mute
    const m = await openAudioPage(browser, server.url, { query: '?mute=1' });
    let s = await state(m.page);
    await sleep(800);
    s = await state(m.page);
    pass(s.hint.show === false && s.hint.paused === true, '?mute: stays silent and hint hidden (original behavior)', s.hint);
    pass(s.hint.loop === true, '?mute: normal page still has loop set for later manual unmute (audio paused)', s.hint);
    pass(m.issues.length === 0, '?mute page has no console issues', m.issues);
    await m.ctx.close();

    // ?capture=1：母带有限时长行为，不启动播放/循环
    const c = await openAudioPage(browser, server.url, { query: '?capture=1' });
    s = await state(c.page);
    pass(s.capture === true && s.hint.paused === true && s.hint.loop === false && s.hint.show === false, '?capture=1: audio not playing, loop false, hint hidden (finite capture behavior)', s.hint);
    pass(c.issues.length === 0, 'capture page has no console issues', c.issues);
    await c.ctx.close();
  } finally {
    await stopServer(server);
  }
  finish('music-mute-capture', fails);
}

async function testUnlock() {
  const { pass, fails } = section('music-autoplay-unlock');
  const server = await startServer();
  const browser = await launchBrowser([], false);   // 不放开自动播放，模拟浏览器拦截
  try {
    const { ctx, page, issues } = await openAudioPage(browser, server.url);
    await sleep(1500);
    let s = await state(page);
    pass(s.hint.paused === true && s.hint.show === true && s.hint.text === '开启音乐', 'blocked autoplay: silent, hint visible 开启音乐', s.hint);
    // 首次交互（点画面非按钮区域）自动解锁一次
    await page.mouse.click(720, 450);
    s = await waitState(page, x => x.hint.paused === false && x.hint.text === '关闭音乐', 5000, 'auto resume on first interaction');
    pass(s.hint.loop === true && s.hint.aria === 'true', 'first interaction unlocks music (once) with loop enabled', s.hint);
    await sleep(500);
    s = await state(page);
    pass(s.hint.ct > 0 && !s.hint.paused, 'unlocked music advances', s.hint);
    let log = await audioLog(page);
    pass(countEv(log, 'play') === 1 && countEv(log, 'ended') === 0, 'unlock: exactly one play event', log);
    // 点击音乐按钮关闭后再开，循环仍在
    await page.click('#hint');
    s = await waitState(page, x => x.hint.paused === true && x.hint.text === '开启音乐', 2000, 'unlocked mute');
    await page.click('#hint');
    s = await waitState(page, x => x.hint.paused === false && x.hint.text === '关闭音乐', 3000, 'unlocked resume');
    pass(s.hint.loop === true, 'after unlock, manual off/on keeps loop', s.hint);
    pass(issues.length === 0, 'autoplay-unlock page has no console issues', issues);
    await ctx.close();
  } finally {
    await browser.close();
    await stopServer(server);
  }
  finish('music-autoplay-unlock', fails);
}

(async () => {
  if (MODE === 'all' || MODE === 'loop' || MODE === 'off' || MODE === 'misc') {
    const browser = await launchBrowser();
    try {
      if (MODE === 'all' || MODE === 'loop') await testLoop(browser);
      if (MODE === 'all' || MODE === 'off') await testOffBeforeEnd(browser);
      if (MODE === 'all' || MODE === 'misc') await testMisc(browser);
    } catch (err) {
      console.error('QA SCRIPT ERROR:', err && err.stack || err);
      allFails.push('script-error: ' + (err && err.message || err));
    } finally {
      await browser.close();
    }
  }
  if (MODE === 'all' || MODE === 'unlock') {
    try { await testUnlock(); } catch (err) {
      console.error('QA SCRIPT ERROR (unlock):', err && err.stack || err);
      allFails.push('script-error-unlock: ' + (err && err.message || err));
    }
  }
  console.log('\n================ SUMMARY ================');
  if (allFails.length) {
    console.log(`MUSIC QA FAILED (${allFails.length}):`);
    for (const f of allFails) console.log(' - ' + f);
    process.exitCode = 1;
  } else {
    console.log('ALL MUSIC QA PASSED');
  }
})();
