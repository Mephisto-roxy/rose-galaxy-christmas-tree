const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const playwright = process.env.PLAYWRIGHT_CORE || 'playwright-core';
const { chromium } = require(playwright);
const origin = 'http://127.0.0.1:4175';
const base = `${origin}/`;
const gesture = '#gesture-toggle';
const fixtures = path.join(__dirname, 'replays');

function installCameraMock() {
  const camera = window.testCamera = { calls: [], pending: [], tracks: [], workers: 0, terminated: 0, frames: 0 };
  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(...args) {
      super(...args);
      camera.workers += 1;
    }
    postMessage(message, transfer) {
      if (message.type === 'frame') camera.frames += 1;
      super.postMessage(message, transfer);
    }
    terminate() {
      camera.terminated += 1;
      super.terminate();
    }
  };
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      getUserMedia(constraints) {
        camera.calls.push(constraints);
        return new Promise((resolve, reject) => camera.pending.push({ resolve, reject }));
      },
    },
  });
  camera.allow = (index, blank = false) => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const context = canvas.getContext('2d');
    const stream = canvas.captureStream(0);
    const track = stream.getVideoTracks()[0];
    camera.tracks.push(track);
    function draw(colored) {
      context.fillStyle = colored ? '#364471' : '#000';
      context.fillRect(0, 0, canvas.width, canvas.height);
      if (colored) {
        context.fillStyle = '#f4bed6';
        context.fillRect(25, 50, 160, 180);
      }
      track.requestFrame();
    }
    camera.draw = draw;
    let colored = !blank;
    const timer = setInterval(() => draw(colored), 70);
    camera.paint = () => { colored = true; };
    const stop = track.stop.bind(track);
    track.stop = () => {
      clearInterval(timer);
      stop();
    };
    camera.pending[index].resolve(stream);
  };
  camera.reject = (index, name) => camera.pending[index].reject(new DOMException('Controlled fixture', name));
}

async function waitFor(page, condition, arg) {
  await page.waitForFunction(condition, arg, { timeout: 25000 });
}

async function openPage(browser, url = base, prepare, viewport = { width: 1024, height: 720 }) {
  const context = await browser.newContext({ viewport });
  await context.addInitScript(installCameraMock);
  const page = await context.newPage();
  const requests = [];
  const errors = [];
  page.on('request', request => requests.push({
    url: request.url(), method: request.method(), body: request.postData() !== null,
  }));
  page.on('pageerror', error => errors.push(error.message));
  await prepare?.(page);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (!url.includes('classic.html')) await waitFor(page, () => window.ready === true);
  return { page, context, requests, errors };
}

async function phase(page, expected) {
  await waitFor(page, value => window.__gesture.phase === value, expected);
}

async function cameraState(page) {
  return page.evaluate(() => ({
    trackStates: testCamera.tracks.map(track => track.readyState),
    calls: testCamera.calls,
    workers: testCamera.workers,
    terminated: testCamera.terminated,
    frames: testCamera.frames,
    error: window.__gesture.errorCode,
    enabled: window.__gesture.enabled,
    heart: window.__heart.state,
  }));
}

function checkNetwork(requests) {
  for (const request of requests) {
    const url = new URL(request.url);
    assert(['GET', 'HEAD'].includes(request.method) && !request.body, request.url);
    assert(!url.pathname.startsWith('/api/gesture/'), request.url);
    assert(url.origin === origin || ['fonts.googleapis.com', 'fonts.gstatic.com'].includes(url.hostname), request.url);
  }
}

async function testPermissionAndPipeline(browser) {
  const { page, context, requests, errors } = await openPage(browser);
  try {
    await waitFor(page, () => testCamera.calls.length === 1);
    await phase(page, 'starting');
    assert.match(await page.locator('#gesture-note').textContent(), /等待浏览器确认摄像头权限/);
    assert.equal(await page.evaluate(() => window.__gesture.ready), false);
    assert.equal((await cameraState(page)).calls[0].audio, false);
    await page.click(gesture);
    await phase(page, 'off');
    await page.click(gesture);
    await waitFor(page, () => testCamera.calls.length === 2);
    await page.evaluate(() => testCamera.allow(0));
    await waitFor(page, () => testCamera.tracks[0].readyState === 'ended');
    assert.equal((await cameraState(page)).workers, 0);
    await phase(page, 'starting');
    await page.evaluate(() => testCamera.allow(1, true));
    await waitFor(page, () => window.__gesture.stats?.framesProcessed >= 2);
    assert.match(await page.locator('#gesture-note').textContent(), /等待有效画面/);
    assert.equal(await page.evaluate(() => window.__gesture.ready), false);
    await page.evaluate(() => testCamera.paint());
    await phase(page, 'active');
    await waitFor(page, () => window.__gesture.stats?.validFrames >= 3);
    const info = await page.evaluate(() => ({ camera: window.__gesture.camera, stats: window.__gesture.stats }));
    assert.equal(info.camera.width / info.camera.height, 16 / 9);
    assert(info.stats.opencv && info.stats.mediapipe && info.stats.validFrames >= 3);
    assert.match(await page.locator('#gesture-note').textContent(), /摄像头已连接.*自动已暂停/);
    assert.equal((await cameraState(page)).heart, 'gestureIdle');

    await page.evaluate(() => {
      let hidden = true;
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
      window.testShowPage = () => {
        hidden = false;
        document.dispatchEvent(new Event('visibilitychange'));
      };
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const pauseFrames = (await cameraState(page)).frames;
    await page.waitForTimeout(250);
    assert.equal((await cameraState(page)).frames, pauseFrames);
    await page.evaluate(() => window.testShowPage());
    await waitFor(page, value => testCamera.frames > value, pauseFrames);
    assert.equal((await cameraState(page)).calls.length, 2);

    await waitFor(page, () => document.getElementById('hint').classList.contains('show'));
    if (await page.locator('#bgm').evaluate(audio => audio.paused)) await page.click('#hint');
    await waitFor(page, () => !document.getElementById('bgm').paused && window.__stats.finished);
    const playTime = await page.evaluate(() => {
      const audio = document.getElementById('bgm');
      audio.currentTime = audio.duration - 0.2;
      return window.__stats.playT;
    });
    await waitFor(page, () => {
      const audio = document.getElementById('bgm');
      return audio.loop && !audio.paused && audio.currentTime < 1;
    });
    assert(await page.evaluate(previous => window.__stats.playT >= previous
      && document.getElementById('greeting').style.opacity === '1', playTime));

    await page.click(gesture);
    await phase(page, 'off');
    assert.deepEqual((await cameraState(page)).trackStates, ['ended', 'ended']);
    assert.equal((await cameraState(page)).terminated, 1);
    await waitFor(page, () => ['toHeart', 'heartHold'].includes(window.__heart.state));
    assert.equal((await cameraState(page)).calls.length, 2);

    await page.click(gesture);
    await waitFor(page, () => testCamera.calls.length === 3);
    await page.evaluate(() => testCamera.allow(2));
    await phase(page, 'active');
    await page.evaluate(() => window.addEventListener('pagehide', () => {
      sessionStorage.setItem('qa-pagehide', JSON.stringify({
        tracks: testCamera.tracks.map(track => track.readyState),
        terminated: testCamera.terminated,
        enabled: window.__gesture.enabled,
      }));
    }));
    await page.goto(`${base}classic.html`, { waitUntil: 'domcontentloaded' });
    const exit = await page.evaluate(() => JSON.parse(sessionStorage.getItem('qa-pagehide')));
    assert.deepEqual(exit, { tracks: ['ended', 'ended', 'ended'], terminated: 2, enabled: false });
    await page.goBack({ waitUntil: 'domcontentloaded' });
    await waitFor(page, () => window.ready);
    assert.equal(await page.evaluate(() => testCamera.calls.length <= 1 || !window.__gesture.enabled), true);
    await page.evaluate(() => {
      if (window.__gesture.enabled) document.getElementById('gesture-toggle').click();
    });
    for (const asset of ['opencv-4.10.0.js', 'vision_wasm_internal.wasm', 'hand_landmarker.task']) {
      assert(requests.some(request => request.url.endsWith(asset)), asset);
    }
    checkNetwork(requests);
    assert.deepEqual(errors, []);
    console.log('PASS permission wait, late stream, real local processing, visibility, animation, music loop and page exit');
  } finally {
    await context.close();
  }
}

async function testFailures(browser) {
  const { page, context, requests, errors } = await openPage(browser);
  try {
    const failures = [
      ['NotAllowedError', 'permission_denied', /权限/],
      ['NotFoundError', 'camera_not_found', /未检测到/],
      ['NotReadableError', 'camera_unreadable', /无法读取/],
    ];
    for (const [index, [name, code, text]] of failures.entries()) {
      if (index) await page.click(gesture);
      await waitFor(page, length => testCamera.calls.length === length, index + 1);
      await page.evaluate(([call, error]) => testCamera.reject(call, error), [index, name]);
      await phase(page, 'error');
      assert.equal((await cameraState(page)).error, code);
      const note = await page.locator('#gesture-note').textContent();
      assert.match(note, text);
      assert.match(note, /已恢复自动切换/);
    }
    assert.equal((await cameraState(page)).workers, 0);
    await page.route('**/hand_landmarker.task', route => route.fulfill({ status: 404 }));
    await page.click(gesture);
    await page.evaluate(() => testCamera.allow(3));
    await phase(page, 'error');
    assert.equal((await cameraState(page)).error, 'model_load_failed');
    assert.deepEqual((await cameraState(page)).trackStates, ['ended']);
    assert.equal((await cameraState(page)).terminated, 1);
    await page.unroute('**/hand_landmarker.task');

    let releaseModel;
    const modelGate = new Promise(resolve => { releaseModel = resolve; });
    let modelRequested;
    const modelRequest = new Promise(resolve => { modelRequested = resolve; });
    await page.route('**/hand_landmarker.task', async route => {
      modelRequested();
      await modelGate;
      await route.continue().catch(() => {});
    });
    await page.click(gesture);
    await page.evaluate(() => testCamera.allow(4));
    try {
      await Promise.race([
        modelRequest,
        page.waitForTimeout(12000).then(() => assert.fail('model request did not arrive')),
      ]);
      assert.match(await page.locator('#gesture-note').textContent(), /正在准备手势识别组件/);
      await page.click(gesture);
      await phase(page, 'off');
      assert.equal((await cameraState(page)).terminated, 2);
      assert.deepEqual((await cameraState(page)).trackStates, ['ended', 'ended']);
    } finally {
      releaseModel();
      await page.unroute('**/hand_landmarker.task');
    }

    await page.click(gesture);
    await page.evaluate(() => testCamera.allow(5));
    await phase(page, 'active');
    await page.click(gesture);
    assert.deepEqual((await cameraState(page)).trackStates, ['ended', 'ended', 'ended']);
    checkNetwork(requests);
    assert.deepEqual(errors, []);
    console.log('PASS denied, missing and unreadable camera, model failure and cancellation, manual retry and release');
  } finally {
    await context.close();
  }
}

async function testReplay(browser) {
  const { page, context, requests, errors } = await openPage(browser, `${base}?mute&gestureReplay=replay_early_release.json`);
  try {
    await phase(page, 'active');
    assert.match(await page.locator('#gesture-note').textContent(), /合成回放/);
    const trace = await page.evaluate(() => new Promise((resolve, reject) => {
      const frames = [];
      const deadline = performance.now() + 12000;
      function sample(timestamp) {
        frames.push({ timestamp, progress: window.__heart.progress, state: window.__heart.state });
        if (frames.some(frame => frame.state === 'gestureToTree') && window.__heart.state === 'gestureIdle') {
          resolve(frames);
        } else if (timestamp > deadline) {
          reject(new Error('replay did not return to tree'));
        } else {
          requestAnimationFrame(sample);
        }
      }
      requestAnimationFrame(sample);
    }));
    assert(trace.some(frame => frame.state === 'gestureToHeart' && frame.progress > 0.1 && frame.progress < 1));
    assert(trace.some(frame => frame.state === 'gestureToTree' && frame.progress > 0.1 && frame.progress < 1));
    assert.equal(trace.at(-1).progress, 0);
    for (let index = 1; index < trace.length; index += 1) {
      const previous = trace[index - 1];
      const current = trace[index];
      const limit = Math.min(160, current.timestamp - previous.timestamp) / 2600;
      assert(Math.abs(current.progress - previous.progress) <= limit + 1e-6);
    }
    assert.equal((await cameraState(page)).calls.length, 0);
    checkNetwork(requests);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
  const { SingleFingerHeartRule, GestureEngine } = require('../browser_gesture.js');
  const rule = new SingleFingerHeartRule();
  function replay(name, onFrame) {
    const data = JSON.parse(readFileSync(path.join(fixtures, `replay_${name}.json`)));
    const engine = new GestureEngine(rule);
    let timestamp = 0;
    for (const frame of data.frames) {
      onFrame(engine.update(frame.hands, timestamp, frame.aspect), frame, timestamp);
      timestamp += frame.dt;
    }
  }
  replay('negative', state => assert(!state.rawValid && !state.engaged, state.reason));
  replay('quick_gesture', state => assert(!state.engaged));
  let trackedEngaged;
  replay('tracked_heart', (state, frame, time) => {
    if (state.engaged) trackedEngaged ??= time;
  });
  assert(trackedEngaged !== undefined && trackedEngaged >= 0.5 && trackedEngaged <= 0.62, trackedEngaged);
  const handedness = new Set();
  replay('heart_hold', (state, frame) => {
    if (state.engaged && frame.hands.length === 1) handedness.add(frame.hands[0].handedness);
  });
  assert.deepEqual(handedness, new Set(['Left', 'Right']));
  let armed;
  let engaged;
  let lost;
  let released;
  replay('release', (state, frame, time) => {
    if (state.phase === 'arming') armed ??= time;
    if (state.phase === 'holding') engaged ??= time;
    if (state.phase === 'grace') lost ??= time;
    if (state.grace_ms >= 280 && !state.engaged) released ??= time;
  });
  assert(engaged - armed >= 0.5 && engaged - armed <= 0.54);
  assert(released - lost >= 0.28 && released - lost <= 0.32);
  console.log('PASS browser morph reversible per frame, left/right, hold/grace and negative replays');
}

async function testEntryBoundaries(browser) {
  for (const suffix of ['?capture=1', '?frozen=1', 'classic.html', '?gesture=off']) {
    const { page, context, errors } = await openPage(browser, `${base}${suffix}`);
    try {
      if (suffix === '?frozen=1') assert(await page.locator(gesture).isDisabled());
      if (suffix === 'classic.html') assert.equal(await page.locator('#app').count(), 1);
      assert.equal(await page.evaluate(() => testCamera.calls.length), 0);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
  const html = readFileSync(path.join(__dirname, '..', '..', 'index.html'), 'utf8');
  const script = readFileSync(path.join(__dirname, '..', 'browser_gesture.js'), 'utf8');
  const { page, context } = await openPage(browser, 'http://tree.invalid/', page => page.route('**/*', route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    if (pathname === '/gesture/browser_gesture.js') return route.fulfill({ contentType: 'text/javascript', body: script });
    return route.fulfill({ status: 404 });
  }));
  try {
    assert.equal(await page.evaluate(() => window.__gestureDefaultOn), false);
    await page.click(gesture);
    await phase(page, 'error');
    assert.equal((await cameraState(page)).error, 'insecure_context');
    assert.equal((await cameraState(page)).calls.length, 0);
  } finally {
    await context.close();
  }
  console.log('PASS capture, frozen, classic, manual opt-out and insecure origin');
}

async function testMobileLayout(browser) {
  const { page, context } = await openPage(browser, `${base}?mute`, undefined, { width: 390, height: 844 });
  try {
    await waitFor(page, () => testCamera.calls.length === 1);
    await page.evaluate(() => testCamera.reject(0, 'NotAllowedError'));
    await phase(page, 'error');
    assert(await page.evaluate(() => {
      const note = document.querySelector('#gesture-note').getBoundingClientRect();
      const toggle = document.querySelector('#gesture-toggle').getBoundingClientRect();
      const code = document.querySelector('#code').getBoundingClientRect();
      return toggle.height >= 44 && toggle.top >= code.bottom && note.top >= toggle.bottom
        && note.left >= 0 && note.right <= innerWidth && note.bottom <= innerHeight;
    }));
    if (process.env.QA_BROWSER_SHOT) await page.screenshot({ path: process.env.QA_BROWSER_SHOT });
  } finally {
    await context.close();
  }
  console.log('PASS narrow-screen permission error and control layout');
}

async function testFallback(browser) {
  // 无 WebGL2 / 图形上下文丢失时应显示轻量 2D 圣诞树，不能停在黑屏 boot 遮罩
  {
    const context = await browser.newContext({ viewport: { width: 1024, height: 720 } });
    await context.addInitScript(() => {
      const orig = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (type, ...args) {
        if (type === 'webgl2') return null;
        return orig.call(this, type, ...args);
      };
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`${base}?gesture=off&mute`, { waitUntil: 'domcontentloaded' });
      await waitFor(page, () => window.__fallback === true);
      await page.waitForTimeout(300);
      assert.equal(await page.evaluate(() => !!document.getElementById('boot')), false);
      assert.equal(await page.evaluate(() => !!document.querySelector('#fallback canvas')), true);
      assert.match(await page.locator('#fallback div').first().textContent(), /WebGL2/);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
  {
    const context = await browser.newContext({ viewport: { width: 1024, height: 720 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`${base}?gesture=off&mute`, { waitUntil: 'domcontentloaded' });
      await waitFor(page, () => window.ready === true);
      await page.evaluate(() => {
        const gl = document.getElementById('gl').getContext('webgl2');
        gl.getExtension('WEBGL_lose_context').loseContext();
      });
      await waitFor(page, () => window.__fallback === true);
      assert.match(await page.locator('#fallback div').first().textContent(), /图形加速中断/);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
  {
    // iOS WebKit 对索引点精灵 drawElements(POINTS) 渲染不稳：iPhone 下应改用非索引 drawArrays，树仍正常渲染
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    });
    await context.addInitScript(() => {
      const de = WebGL2RenderingContext.prototype.drawElements;
      WebGL2RenderingContext.prototype.drawElements = function (mode, ...rest) {
        if (mode === 0) return; // 模拟索引点精灵在 WebKit 上不生效
        return de.call(this, mode, ...rest);
      };
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`${base}?gesture=off&mute`, { waitUntil: 'domcontentloaded' });
      await waitFor(page, () => window.ready === true);
      assert.equal(await page.evaluate(() => window.__useDirectPoints), true);
      await waitFor(page, () => window.__renderHealth && window.__renderHealth.passed === true);
      assert.equal(await page.evaluate(() => !!window.__fallback), false);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
  {
    // 若设备连非索引点精灵也画不出来，看门狗应在树生长阶段自动切换轻量 2D 圣诞树
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    });
    await context.addInitScript(() => {
      const da = WebGL2RenderingContext.prototype.drawArrays;
      const de = WebGL2RenderingContext.prototype.drawElements;
      WebGL2RenderingContext.prototype.drawArrays = function (mode, ...rest) {
        if (mode === 0) return; // 模拟所有点精灵均不渲染
        return da.call(this, mode, ...rest);
      };
      WebGL2RenderingContext.prototype.drawElements = function (mode, ...rest) {
        if (mode === 0) return;
        return de.call(this, mode, ...rest);
      };
    });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(`${base}?gesture=off&mute`, { waitUntil: 'domcontentloaded' });
      await waitFor(page, () => window.ready === true);
      await waitFor(page, () => window.__fallback === true);
      assert.match(await page.locator('#fallback div').first().textContent(), /3D 粒子/);
      assert.equal(await page.evaluate(() => !!document.querySelector('#fallback canvas')), true);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
  console.log('PASS no-WebGL2, context-lost, iOS direct points and invisible-particle lightweight fallback');
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true });
  try {
    await testPermissionAndPipeline(browser);
    await testFailures(browser);
    await testReplay(browser);
    await testEntryBoundaries(browser);
    await testMobileLayout(browser);
    await testFallback(browser);
  } finally {
    await browser.close();
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
