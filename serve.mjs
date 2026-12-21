import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';

const mimeTypes = new Map([
  ['/index.html', 'text/html; charset=utf-8'],
  ['/classic.html', 'text/html; charset=utf-8'],
  ['/app.js', 'text/javascript; charset=utf-8'],
  ['/rose-aurora.js', 'text/javascript; charset=utf-8'],
  ['/autoplay.js', 'text/javascript; charset=utf-8'],
  ['/winter-music.wav', 'audio/wav'],
  ['/style.css', 'text/css; charset=utf-8'],
]);

const address = '127.0.0.1';
const preferredPort = 4175;

const server = createServer(async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.writeHead(405, { Allow: 'GET, HEAD' }).end();
    return;
  }

  const path = request.url.split('?')[0];
  const asset = path === '/' ? '/index.html' : path;
  const contentType = mimeTypes.get(asset);
  if (!contentType) {
    response.writeHead(404).end();
    return;
  }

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
});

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
