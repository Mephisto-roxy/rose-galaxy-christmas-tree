import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';

const mimeTypes = new Map([
  ['/index.html', 'text/html; charset=utf-8'],
  ['/v11.html', 'text/html; charset=utf-8'],
  ['/classic.html', 'text/html; charset=utf-8'],
  ['/app.js', 'text/javascript; charset=utf-8'],
  ['/rose-aurora.js', 'text/javascript; charset=utf-8'],
  ['/autoplay.js', 'text/javascript; charset=utf-8'],
  ['/winter-music.wav', 'audio/wav'],
  ['/style.css', 'text/css; charset=utf-8'],
  ['/gesture/browser_gesture.js', 'text/javascript; charset=utf-8'],
  ['/gesture/browser_worker.js', 'text/javascript; charset=utf-8'],
  ['/gesture/vendor/opencv-4.10.0.js', 'text/javascript; charset=utf-8'],
  ['/gesture/vendor/tasks-vision-1.5.0/vision_bundle.mjs', 'text/javascript; charset=utf-8'],
  ['/gesture/vendor/tasks-vision-1.5.0/wasm/vision_wasm_internal.js', 'text/javascript; charset=utf-8'],
  ['/gesture/vendor/tasks-vision-1.5.0/wasm/vision_wasm_internal.wasm', 'application/wasm'],
  ['/gesture/models/hand_landmarker.task', 'application/octet-stream'],
]);

const address = '127.0.0.1';
const preferredPort = 4175;

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function resolveAsset(pathname) {
  const asset = pathname === '/' ? '/index.html' : pathname;
  const fixedType = mimeTypes.get(asset);
  if (fixedType) {
    return { asset, contentType: fixedType };
  }
  // 仅测试用的本地合成回放文件（纯 JSON 关键点，不含任何摄像头画面）
  if (/^\/gesture\/qa\/replays\/[A-Za-z0-9_-]+\.json$/.test(asset)) {
    return { asset, contentType: 'application/json; charset=utf-8' };
  }
  return null;
}

/* ==========================================================================
   本地静态服务（原有入口、Range 播放与 MIME 保持不变）
   手势识别已改为纯浏览器实现，页面不再请求任何 Python/SSE 接口。
   ========================================================================== */
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }

    const resolved = resolveAsset(pathname);
    if (!resolved) {
      response.writeHead(404).end();
      return;
    }
    const { asset, contentType } = resolved;
    const file = new URL(`.${asset}`, import.meta.url);
    try {
      const info = await stat(file);
      let start = 0;
      let end = info.size - 1;
      let status = 200;
      const range = request.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (!match || (match[1] === '' && match[2] === '')) {
          response.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
          return;
        }
        if (match[1] === '') {
          const suffix = Number(match[2]);
          if (!suffix) {
            response.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
            return;
          }
          start = Math.max(0, info.size - suffix);
        } else {
          start = Number(match[1]);
          if (match[2] !== '') end = Math.min(Number(match[2]), info.size - 1);
        }
        if (start > end || start >= info.size) {
          response.writeHead(416, { 'Content-Range': `bytes */${info.size}` }).end();
          return;
        }
        status = 206;
      }
      const headers = {
        'Content-Type': contentType,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
      };
      if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
      response.writeHead(status, headers);
      if (request.method === 'HEAD') {
        response.end();
        return;
      }

      const stream = createReadStream(file, { start, end });
      response.once('close', () => stream.destroy());
      stream.once('error', () => response.destroy());
      stream.pipe(response);
    } catch (error) {
      response.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
    }
  } catch (error) {
    try {
      if (!response.headersSent) sendJson(response, 500, { ok: false, code: 'server_error', message: '服务器内部错误' });
      else response.destroy();
    } catch { /* 忽略 */ }
    console.error(error);
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => process.exit(0));
  const fallback = setTimeout(() => process.exit(0), 800);
  fallback.unref?.();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
process.once('SIGBREAK', shutdown);

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE' && error.port === preferredPort) {
    server.listen(0, address);
    return;
  }

  console.error(error.message);
  process.exitCode = 1;
});

server.once('listening', () => {
  const url = `http://${address}:${server.address().port}/`;
  console.log(`ASCII Christmas Tree: ${url}`);
  console.log('Press Ctrl+C to stop the local server.');

  if (process.argv.includes('--open') && process.platform === 'win32') {
    const browser = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
      stdio: 'ignore',
      windowsHide: true,
    });
    browser.on('error', () => console.log(`Open ${url} in your browser.`));
    browser.unref();
  }
});

server.listen(preferredPort, address);
