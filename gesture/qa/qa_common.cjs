// 手势/音乐联调测试共用工具：独立起停本机服务（不占用 4175 预览端口）+ Playwright 真实 GPU Chrome
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..');
const { chromium } = require('C:/Users/a/AppData/Local/CodexFrontendTools/node_modules/playwright-core');
const CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const sleep = ms => new Promise(r => setTimeout(r, ms));

function startServer(env = {}, extraArgs = []) {
  const proc = spawn(process.execPath, ['serve.mjs', ...extraArgs], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let out = '', err = '';
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server start timeout: out=${out} err=${err}`)), 20000);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', d => {
      out += d;
      const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(out);
      if (m && !proc.__resolved) {
        proc.__resolved = true;
        clearTimeout(timer);
        resolve({ proc, url: `http://127.0.0.1:${m[1]}/`, port: Number(m[1]), out: () => out, err: () => err });
      }
    });
    proc.stderr.on('data', d => { err += d; });
    proc.on('exit', code => {
      if (!proc.__resolved) {
        clearTimeout(timer);
        reject(new Error(`server exited code=${code} out=${out} err=${err}`));
      }
    });
  });
}

function stopServer(server) {
  return new Promise(resolve => {
    if (!server || !server.proc || server.proc.exitCode !== null) return resolve();
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    server.proc.once('exit', finish);
    try { server.proc.kill('SIGTERM'); } catch { /* 忽略 */ }
    setTimeout(() => {
      if (server.proc.exitCode === null && server.proc.pid) {
        try { spawnSync('taskkill', ['/PID', String(server.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 4000 }); } catch { /* 忽略 */ }
      }
      finish();
    }, 2500);
  });
}

async function launchBrowser(extraArgs = [], allowAutoplay = true) {
  return chromium.launch({
    headless: true,
    executablePath: CHROME,
    args: [
      '--ignore-gpu-blocklist', '--enable-gpu', '--enable-webgl',
      '--disable-features=CalculateNativeWinOcclusion',
      ...(allowAutoplay ? ['--autoplay-policy=no-user-gesture-required'] : []),
      ...extraArgs,
    ],
  });
}

function collectIssues(page) {
  const issues = [];
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') issues.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', e => issues.push('PAGEERROR: ' + e.message));
  page.on('requestfailed', r => {
    const f = r.failure();
    const err = f && f.errorText;
    issues.push(`REQFAIL: ${r.url()} ${err}`);
  });
  return issues;
}

async function state(page) {
  return page.evaluate(() => {
    const H = window.__heart, G = window.__gesture;
    const bgm = document.getElementById('bgm');
    const hint = document.getElementById('hint');
    const code = document.getElementById('code');
    const greet = document.getElementById('greeting');
    const rect = el => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    const visible = el => {
      if (!el) return false;
      const c = getComputedStyle(el); const r = el.getBoundingClientRect();
      return c.display !== 'none' && c.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };
    const mb = document.getElementById('morph-toggle');
    const gb = document.getElementById('gesture-toggle');
    const gn = document.getElementById('gesture-note');
    return {
      playT: +(window.__stats?.playT || 0).toFixed(2),
      finished: !!window.__stats?.finished,
      capture: !!window.__stats?.capture,
      quality: window.__stats?.quality,
      drawn: window.__stats?.drawn,
      heart: H ? { enabled: H.enabled, state: H.state, progress: +H.progress.toFixed(4), hold: +H.hold.toFixed(2) } : null,
      gesture: G ? {
        enabled: G.enabled, active: G.active, ready: !!G.ready, phase: G.phase, workerPhase: G.workerPhase,
        engaged: G.engaged, hands: G.hands, error: G.error, rule: G.rule, holdMs: G.holdMs, graceMs: G.graceMs,
        camera: G.camera || null, manualOff: !!G.manualOff, autoTried: !!G.autoTried,
      } : null,
      morph: mb ? { aria: mb.getAttribute('aria-checked'), txt: document.getElementById('morphState')?.textContent, busy: mb.dataset.busy || '' } : null,
      gest: gb ? { aria: gb.getAttribute('aria-checked'), txt: document.getElementById('gestureState')?.textContent, busy: gb.dataset.busy || '', label: gb.getAttribute('aria-label') } : null,
      note: gn ? { hidden: gn.hidden, text: gn.textContent, tone: gn.dataset.tone || '', visible: visible(gn) } : null,
      rects: {
        morph: rect(mb), gesture: rect(gb), note: visible(gn) ? rect(gn) : null,
        code: visible(code) ? rect(code) : null, hint: visible(hint) ? rect(hint) : null,
        greet: visible(greet) && greet.style.opacity !== '0' ? rect(greet) : null,
      },
      hint: {
        show: hint.classList.contains('show'), text: hint.textContent, aria: hint.getAttribute('aria-pressed'),
        paused: bgm.paused, loop: bgm.loop, ct: +bgm.currentTime.toFixed(3), dur: +(bgm.duration || 0).toFixed(3),
        rate: +bgm.playbackRate.toFixed(4), vol: +bgm.volume.toFixed(2), ended: bgm.ended, readyState: bgm.readyState,
      },
      codeHidden: code.classList.contains('hidden'),
      greetOpacity: greet.style.opacity,
      vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio,
    };
  });
}

async function waitState(page, pred, timeout = 30000, label = '', interval = 40) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    last = await state(page);
    if (pred(last)) return last;
    await sleep(interval);
  }
  throw new Error(`waitState timeout ${label}: ${JSON.stringify(last)}`);
}

const overlap = (a, b) => !!(a && b && a.w > 0 && b.w > 0 && a.h > 0 && b.h > 0 &&
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)) > 0);

function makeChecker(prefix) {
  const fails = [];
  const pass = (cond, msg, detail) => {
    if (cond) console.log(`PASS [${prefix}] ${msg}`);
    else { console.log(`FAIL [${prefix}] ${msg}${detail !== undefined ? ' :: ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); fails.push(msg); }
    return cond;
  };
  return { pass, fails };
}

module.exports = {
  ROOT, sleep, startServer, stopServer, launchBrowser,
  collectIssues, state, waitState, overlap, makeChecker,
};
