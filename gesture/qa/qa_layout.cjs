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
