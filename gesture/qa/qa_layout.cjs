// 新控制区（自动切换 + 手势比心 + 状态备注）在多视口的布局检查
const fs = require('node:fs');
const path = require('node:path');
const { ROOT, sleep, startServer, stopServer, launchBrowser, collectIssues, state, waitState, overlap, makeChecker } = require('./qa_common.cjs');

const SHOTS = process.env.QA_SHOTS || path.join(ROOT, 'gesture', 'qa', 'shots');
fs.mkdirSync(SHOTS, { recursive: true });
const VIEWPORTS = [
  [1440, 900, 'desktop'], [1280, 720, 'laptop'], [1024, 768, 'small-desktop'], [844, 390, 'landscape'],
  [768, 1024, 'tablet'], [720, 900, 'narrow'], [390, 844, 'iphone'], [375, 667, 'small-phone'],
  [360, 640, 'android'], [320, 568, 'tiny'],
];

(async () => {
  const { pass, fails } = makeChecker('layout');
  const server = await startServer();
  const browser = await launchBrowser();
  try {
    for (const [w, h, name] of VIEWPORTS) {
      const mobile = w <= 720 || h <= 500;
      const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
      await ctx.addInitScript(() => Object.defineProperty(navigator, 'mediaDevices', {
        value: {
          async getUserMedia() {
            throw new DOMException('Controlled fixture', 'NotAllowedError');
          },
        },
      }));
      const page = await ctx.newPage();
      const issues = collectIssues(page);
      await page.goto(server.url + `?layout=${name}&gesture=off`, { waitUntil: 'load' });
      await page.waitForFunction(() => window.ready === true, null, { timeout: 90000 });
      let s = await state(page);
      const inside = r => r && r.x >= 0 && r.y >= 0 && r.x + r.w <= s.vw && r.y + r.h <= s.vh;
      pass(inside(s.rects.morph) && inside(s.rects.gesture), `${name} ${w}x${h}: both toggles inside viewport`, s.rects);
      pass(!overlap(s.rects.morph, s.rects.gesture), `${name}: toggles do not overlap each other`, s.rects);
      pass(!overlap(s.rects.morph, s.rects.code) && !overlap(s.rects.gesture, s.rects.code), `${name}: toggles do not overlap code block`, { code: s.rects.code, morph: s.rects.morph, gest: s.rects.gesture });
      if (mobile) {
        pass(s.rects.morph.h >= 44 && s.rects.morph.w >= 44 && s.rects.gesture.h >= 44 && s.rects.gesture.w >= 44,
          `${name}: touch targets >= 44px`, { morph: s.rects.morph, gest: s.rects.gesture });
      }
      pass(s.note.hidden && !s.note.visible, `${name}: note hidden by default`);
      // 触发错误备注，检查备注条布局
      await page.click('#gesture-toggle');
      s = await waitState(page, x => x.gesture.phase === 'error', 8000, `${name} error note`);
      pass(s.note.visible && inside(s.rects.note), `${name}: error note visible and inside viewport`, { note: s.rects.note, vw: s.vw, vh: s.vh });
      pass(!overlap(s.rects.note, s.rects.code) && !overlap(s.rects.note, s.rects.morph) && !overlap(s.rects.note, s.rects.gesture),
        `${name}: error note does not overlap code or toggles`, { note: s.rects.note, code: s.rects.code });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
      pass(!overflow, `${name}: no horizontal overflow`);
      // 竖屏与窄屏：终章祝福语不能与右下角音乐按钮重叠；代码文字与开关留出安全间距
      const finaleRects = await page.evaluate(() => {
        const greeting = document.getElementById('greeting');
        const hint = document.getElementById('hint');
        const prevOpacity = greeting.style.opacity;
        greeting.style.opacity = '1';
        const range = document.createRange();
        range.selectNodeContents(greeting);
        const glyph = range.getBoundingClientRect();
        greeting.style.opacity = prevOpacity;
        const wasShown = hint.classList.contains('show');
        hint.classList.add('show');
        const hb = hint.getBoundingClientRect();
        if (!wasShown) hint.classList.remove('show');
        const r = el => { const b = el.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; };
        return {
          glyph: { x: glyph.x, y: glyph.y, w: glyph.width, h: glyph.height },
          hint: { x: hb.x, y: hb.y, w: hb.width, h: hb.height },
          code: r(document.getElementById('code')),
          morph: r(document.getElementById('morph-toggle')),
          gest: r(document.getElementById('gesture-toggle')),
        };
      });
      pass(!overlap(finaleRects.glyph, finaleRects.hint), `${name}: greeting glyphs do not overlap music button`, finaleRects);
      if (w <= 720) {
        const gap = Math.min(finaleRects.morph.y, finaleRects.gest.y) - (finaleRects.code.y + finaleRects.code.h);
        pass(gap >= 8, `${name}: toggles leave >=8px gap below code block`, { gap, code: finaleRects.code, morph: finaleRects.morph });
      }
      // 竖屏/窄屏：相机后撤适配后，终章树应完整入画，不贴边裁切
      const framing = await page.evaluate(() => {
        const c = document.getElementById('gl');
        const gl = c.getContext('webgl2');
        if (!gl) return null;
        const W = c.width, H = c.height;
        const buf = new Uint8Array(W * H * 4);
        window.render(22);
        gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        const cols = new Int32Array(W);
        let lit = 0, edge = 0;
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          if (buf[i] + buf[i + 1] + buf[i + 2] > 360) {
            lit++; cols[x]++;
            if (x < W * 0.02 || x > W * 0.98 || y < H * 0.02 || y > H * 0.98) edge++;
          }
        }
        let peak = 0;
        for (const v of cols) if (v > peak) peak = v;
        const thresh = Math.max(1, peak * 0.02);
        let minX = W, maxX = -1;
        for (let x = 0; x < W; x++) if (cols[x] >= thresh) { if (x < minX) minX = x; if (x > maxX) maxX = x; }
        return { W, H, left: minX / W, right: maxX / W, edgeShare: edge / Math.max(1, lit), lit };
      });
      if (framing && w < h) {
        pass(framing.lit > 0 && framing.left >= 0.015 && framing.right <= 0.97 && framing.edgeShare < 0.01,
          `${name}: finale tree fits portrait frame without edge clipping`, framing);
      }
      // 竖屏 iPhone：等到自动爱心阶段再测一次爱心是否完整入画
      if (name === 'iphone') {
        await page.waitForFunction(() => window.__heart && window.__heart.progress >= 0.995, null, { timeout: 60000, polling: 100 });
        const heartFrame = await page.evaluate(() => {
          const c = document.getElementById('gl');
          const gl = c.getContext('webgl2');
          window.render(window.__stats.playT);
          const W = c.width, H = c.height;
          const buf = new Uint8Array(W * H * 4);
          gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
          const cols = new Int32Array(W);
          let lit = 0, edge = 0;
          for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
            const i = (y * W + x) * 4;
            if (buf[i] + buf[i + 1] + buf[i + 2] > 360) {
              lit++; cols[x]++;
              if (x < W * 0.02 || x > W * 0.98 || y < H * 0.02 || y > H * 0.98) edge++;
            }
          }
          let peak = 0;
          for (const v of cols) if (v > peak) peak = v;
          const thresh = Math.max(1, peak * 0.02);
          let minX = W, maxX = -1;
          for (let x = 0; x < W; x++) if (cols[x] >= thresh) { if (x < minX) minX = x; if (x > maxX) maxX = x; }
          return { W, H, left: minX / W, right: maxX / W, edgeShare: edge / Math.max(1, lit), lit };
        });
        pass(heartFrame.lit > 0 && heartFrame.left >= 0.015 && heartFrame.right <= 0.97 && heartFrame.edgeShare < 0.01,
          `${name}: auto heart fits portrait frame without edge clipping`, heartFrame);
      }
      if (w === 390 || w === 320) await page.screenshot({ path: path.join(SHOTS, `layout-${name}-error-note.png`) });
      pass(issues.length === 0, `${name}: no console issues`, issues);
      await ctx.close();
    }
  } catch (err) {
    console.error('LAYOUT QA SCRIPT ERROR:', err && err.stack || err);
    fails.push('script-error: ' + (err && err.message || err));
  } finally {
    await browser.close();
    await stopServer(server);
  }
  console.log('\n================ SUMMARY ================');
  if (fails.length) {
    console.log(`LAYOUT QA FAILED (${fails.length}):`);
    for (const f of fails) console.log(' - ' + f);
    process.exitCode = 1;
  } else console.log('ALL LAYOUT QA PASSED');
})();
