import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const host = '127.0.0.1';
const port = Number(process.env.HANDNET_PORT ?? 43761);
const origin = `http://${host}:${port}`;
const token = randomUUID();
const files = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/landmarker.mjs', ['landmarker.mjs', 'text/javascript']],
  ['/tracking.mjs', ['tracking.mjs', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
]);

const cursor = spawn('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
  '-File', fileURLToPath(new URL('./cursor.ps1', import.meta.url)),
], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });

let ready = false;
let dwellAvailable = false;
let pending;
let owner;
createInterface({ input: cursor.stdout }).on('line', (line) => {
  if (line === 'ready' || line === 'motion-only') {
    ready = true;
    dwellAvailable = line === 'ready';
    return;
  }
  if (line === 'escaped') {
    owner = undefined;
    return;
  }
  if (line === 'paused' || line === 'stopped') owner = undefined;
  if (line === 'moved-no-ring') dwellAvailable = false;
  pending?.({ armed: 204, stopped: 204, moved: 204, 'moved-no-ring': 204, paused: 409 }[line] ?? 503);
});
function cursorUnavailable() {
  ready = false;
  owner = undefined;
  pending?.(503);
}
cursor.on('error', cursorUnavailable);
cursor.on('exit', cursorUnavailable);
cursor.stdin.on('error', cursorUnavailable);

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  if (request.headers.host !== `${host}:${port}`) {
    response.writeHead(403).end();
    return;
  }

  if (request.url === '/ready' && request.method === 'GET') {
    response.setHeader('X-HandNet-Dwell', dwellAvailable ? 'available' : 'unavailable');
    const isActive = owner && owner === request.headers['x-handnet-client'];
    response.setHeader('X-HandNet-Pointer', isActive ? 'active' : 'paused');
    response.writeHead(ready ? 204 : 503).end();
    return;
  }

  if (request.url === '/pointer' && request.method === 'POST') {
    if (request.headers.origin !== origin || request.headers['x-handnet-token'] !== token) {
      response.writeHead(403).end();
      return;
    }

    const client = request.headers['x-handnet-client'];
    const action = request.headers['x-handnet-action'] ?? 'move';
    if (!client || !['arm', 'pause', 'cancel', 'move'].includes(action)) {
      response.writeHead(400).end();
      return;
    }
    const coordinates = request.headers['x-handnet-position']?.split(',');
    if (action === 'move' && (coordinates?.length !== 2 || !coordinates.every((value) => value.trim() && Number(value) >= 0 && Number(value) <= 1))) {
      response.writeHead(400).end();
      return;
    }
    if (action !== 'arm' && client !== owner) {
      response.writeHead(action === 'move' ? 409 : 204).end();
      return;
    }
    if (!ready || pending) {
      response.writeHead(503).end();
      return;
    }

    pending = (status) => {
      pending = undefined;
      if (action === 'arm' && status === 204) owner = client;
      response.setHeader('X-HandNet-Dwell', dwellAvailable ? 'available' : 'unavailable');
      response.writeHead(status).end();
    };
    const command = action === 'move' ? `${Number(coordinates[0])} ${Number(coordinates[1])}` : action;
    cursor.stdin.write(`${command}\n`);
    return;
  }

  const asset = files.get(request.url);
  if (request.method !== 'GET' || !asset) {
    response.writeHead(404).end();
    return;
  }

  try {
    const [file, mime] = asset;
    const content = await readFile(new URL(file, import.meta.url), 'utf8');
    response.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "script-src 'self' 'wasm-unsafe-eval' https://cdn.jsdelivr.net",
      "connect-src 'self' https://cdn.jsdelivr.net https://storage.googleapis.com",
      "img-src 'self' data:",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; '));
    response.writeHead(200, { 'Content-Type': `${mime}; charset=utf-8` });
    response.end(file === 'index.html' ? content.replace('%POINTER_TOKEN%', token) : content);
  } catch (error) {
    console.error(error.message);
    response.writeHead(500).end();
  }
});

server.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
  cursor.kill();
});
server.listen(port, host, () => {
  console.log(`HandNet is running at ${origin}`);
  if (process.argv.includes('--no-open')) return;

  const locations = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  const browsers = ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'];
  const browser = browsers.flatMap((path) => locations.map((location) => join(location, path))).find(existsSync);
  const args = browser ? [
    `--app=${origin}`,
    `--user-data-dir=${join(tmpdir(), 'HandNet-Browser')}`,
    '--no-first-run',
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
  ] : ['url.dll,FileProtocolHandler', origin];
  spawn(browser ?? 'rundll32.exe', args, {
    detached: true, windowsHide: !browser, stdio: 'ignore',
  }).on('error', () => console.log(`Open ${origin} in Edge or Chrome.`)).unref();
});
