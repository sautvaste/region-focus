#!/usr/bin/env node
/* 通过 Chrome DevTools Protocol 做端到端验证：
 *   node tools/cdp-test.mjs plain       # 直接加载 content.js 的拾取 / 聚焦 / 还原 / 缩放
 *   node tools/cdp-test.mjs extension   # 加载真实扩展，经 service worker 注入并聚焦
 *
 * 截图与结果写入 test/out/。
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.join(ROOT, 'test', 'out');
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE_URL = 'http://127.0.0.1:8123/test/fixture.html?mode=none';

fs.mkdirSync(OUT, { recursive: true });

let failures = 0;
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : '  ' + JSON.stringify(detail)}`);
}

/* ------------------------------ 静态服务器 ------------------------------ */

function startServer(port) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let p = decodeURIComponent(url.pathname);
    if (p.endsWith('/')) p += 'index.html';
    let file = path.join(ROOT, p);
    if (!file.startsWith(ROOT)) {
      res.writeHead(403).end();
      return;
    }
    // 论坛帖子页：把同一测试页挂到不同的数字 ID 路径上，用来验证「按页面路径类型记忆」。
    if (/^\/test\/thread-\d+\.html$/.test(p)) {
      file = path.join(ROOT, 'test', 'fixture.html');
    }
    fs.readFile(file, (err, buf) => {
      if (err) {
        res.writeHead(404).end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': types[path.extname(file)] || 'application/octet-stream' });
      res.end(buf);
    });
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

/* ------------------------------ CDP 客户端 ------------------------------ */

class Client {
  constructor(url) {
    this.url = url;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.logs = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.onopen = () => resolve(this);
      ws.onerror = () => reject(new Error('WebSocket error: ' + this.url));
      ws.onmessage = (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch (_) {
          return;
        }
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (!p) return;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.method + ': ' + msg.error.message));
          else p.resolve(msg.result);
          return;
        }
        if (msg.method === 'Runtime.consoleAPICalled') {
          this.logs.push(msg.params.args.map((a) => a.value ?? a.description).join(' '));
        }
        if (msg.method === 'Runtime.exceptionThrown') {
          this.logs.push('EXCEPTION ' + (msg.params.exceptionDetails?.exception?.description || ''));
        }
        const arr = this.listeners.get(msg.method);
        if (arr) for (const fn of arr.slice()) fn(msg.params);
      };
    });
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  waitFor(method, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const list = this.listeners.get(method) || [];
      const timer = setTimeout(() => {
        this.listeners.set(method, (this.listeners.get(method) || []).filter((f) => f !== handler));
        reject(new Error('timeout waiting for ' + method));
      }, timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        this.listeners.set(method, (this.listeners.get(method) || []).filter((f) => f !== handler));
        resolve(params);
      };
      this.listeners.set(method, [...list, handler]);
    });
  }

  on(method, fn) {
    this.listeners.set(method, [...(this.listeners.get(method) || []), fn]);
  }

  close() {
    try {
      this.ws.close();
    } catch (_) {}
  }
}

async function waitForJson(port, route, tries = 100) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}${route}`);
      if (res.ok) return await res.json();
    } catch (_) {}
    await sleep(150);
  }
  throw new Error('Chrome DevTools endpoint not ready on port ' + port);
}

function launchChrome({ port, extraArgs = [] }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-profile-'));
  const args = [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    ...extraArgs,
    'about:blank',
  ];
  const proc = spawn(CHROME, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  const errLog = [];
  proc.stderr.on('data', (d) => {
    errLog.push(d.toString());
    if (process.env.RF_DEBUG) process.stderr.write(d);
  });
  const cleanup = () => {
    try {
      proc.kill('SIGKILL');
    } catch (_) {}
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch (_) {}
  };
  return { proc, cleanup, errLog };
}

/* ------------------------------ 页面辅助 ------------------------------ */

async function connectPage(port) {
  const list = await waitForJson(port, '/json/list');
  const page = list.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  const client = new Client(page.webSocketDebuggerUrl);
  await client.connect();
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  client.on('Page.javascriptDialogOpening', () => client.send('Page.handleJavaScriptDialog', { accept: true }));
  return client;
}

async function setViewport(client, width, height) {
  await client.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });
}

async function navigate(client, url) {
  const loaded = client.waitFor('Page.loadEventFired');
  await client.send('Page.navigate', { url });
  await loaded;
  await sleep(120);
}

async function evaluate(client, expression, sessionId) {
  const res = await client.send(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true, userGesture: true },
    sessionId
  );
  if (res.exceptionDetails) {
    throw new Error('evaluate failed: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
  }
  return res.result.value;
}

async function screenshot(client, name) {
  const { data } = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const file = path.join(OUT, name);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  console.log('screenshot ->', path.relative(ROOT, file));
}

async function mouseMove(client, x, y) {
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 });
}

async function mouseClick(client, x, y) {
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved', x, y, button: 'none', buttons: 0,
  });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1,
  });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1,
  });
}

async function mouseWheel(client, x, y, deltaY) {
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel', x, y, deltaX: 0, deltaY, button: 'none', buttons: 0,
  });
}

async function pressEscape(client) {
  const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await client.send('Input.dispatchKeyEvent', { type: 'keyDown', ...key });
  await client.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
}

const TARGET_POINT = `(() => {
  const el = document.querySelector('#target-card');
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.right - 9), y: Math.round(r.top + 9), rect: { left:r.left, top:r.top, width:r.width, height:r.height } };
})()`;

const FOCUS_STATE = `(() => {
  const t = document.querySelector('#target-card');
  const r = t.getBoundingClientRect();
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const header = document.querySelector('.top');
  const cs = getComputedStyle(t);
  return {
    active: document.documentElement.classList.contains('rf-active'),
    isTarget: t.hasAttribute('data-rf-target'),
    overflow: t.hasAttribute('data-rf-overflow'),
    scrollbar: !!document.querySelector('[data-rf-ui="scrollbar"]'),
    position: cs.position,
    headerDisplay: getComputedStyle(header).display,
    htmlOverflow: getComputedStyle(document.documentElement).overflow,
    offset: { w: t.offsetWidth, h: t.offsetHeight },
    rect: { left:r.left, top:r.top, right:r.right, bottom:r.bottom, width:r.width, height:r.height },
    vw, vh,
    scrollY,
  };
})()`;

/** #target-section 的内边距区域：点在这里选中的是 section 本身。 */
const SECTION_POINT = `(() => {
  const el = document.querySelector('#target-section');
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + 6), y: Math.round(r.top + 6) };
})()`;

const FOCUSED_ID = `(() => {
  const el = document.querySelector('[data-rf-target]');
  return el ? el.id || el.tagName.toLowerCase() : null;
})()`;

function assertFit(state, label) {
  const { rect, vw, vh, offset } = state;
  const k = (vw * 0.8) / offset.w;
  const expW = vw * 0.8;
  const expH = offset.h * k;
  check(`${label}: 目标为 fixed 定位`, state.position === 'fixed', state.position);
  check(`${label}: 其余元素被隐藏`, state.headerDisplay === 'none', state.headerDisplay);
  check(`${label}: 页面禁止滚动`, state.htmlOverflow === 'hidden', state.htmlOverflow);
  check(`${label}: 宽度为窗口 80%`, Math.abs(rect.width - expW) <= 1.5, { got: rect.width, expW });
  check(`${label}: 高度缩放正确`, Math.abs(rect.height - expH) <= 1.5, { got: rect.height, expH });
  check(`${label}: 水平居中`, Math.abs(rect.left + rect.width / 2 - vw / 2) <= 1.5, rect.left);
  if (state.overflow) {
    check(
      `${label}: 竖版内容顶部对齐且可滚动`,
      Math.abs(rect.top - 16) <= 1.5 && rect.bottom > vh,
      { top: rect.top, bottom: rect.bottom, vh }
    );
  } else {
    check(`${label}: 垂直居中`, Math.abs(rect.top + rect.height / 2 - vh / 2) <= 1.5, rect.top);
    check(
      `${label}: 完整落在视口内`,
      rect.left >= -0.5 && rect.top >= -0.5 && rect.right <= vw + 0.5 && rect.bottom <= vh + 0.5,
      { rect, vw, vh }
    );
  }
}

/* ------------------------------ 场景：纯页面 ------------------------------ */

async function runPlain() {
  const server = await startServer(8123);
  const chrome = launchChrome({ port: 9333 });
  let client;
  try {
    client = await connectPage(9333);
    await setViewport(client, 1280, 800);
    await navigate(client, PAGE_URL);

    const start = await evaluate(client, TARGET_POINT);

    const started = await evaluate(
      client,
      `(() => {
        const api = window.__regionFocus__;
        if (!api) return false;
        api.toggle();
        return api.mode;
      })()`
    );
    check('拾取: 进入拾取模式', started === 'selecting', started);

    // 1. 拾取模式：hover 高亮
    await mouseMove(client, start.x, start.y);
    await sleep(350);
    await screenshot(client, 'plain-01-picker.png');
    const picker = await evaluate(
      client,
      `(() => {
        const host = document.querySelector('[data-rf-ui="picker"]');
        const box = host && host.shadowRoot.querySelector('.box');
        return {
          host: !!host,
          boxShown: !!box && box.style.display === 'block',
          boxRect: box ? { left: box.style.left, top: box.style.top, width: box.style.width, height: box.style.height } : null,
          cursor: getComputedStyle(document.documentElement).cursor,
        };
      })()`
    );
    check('拾取: 出现高亮层', picker.host);
    check('拾取: 高亮框显示', picker.boxShown, picker.boxRect);

    // 2. 点击进入聚焦
    await mouseClick(client, start.x, start.y);
    await sleep(450);
    await screenshot(client, 'plain-02-focus-card.png');

    const focus = await evaluate(client, FOCUS_STATE);
    check('聚焦: rf-active 生效', focus.active);
    check('聚焦: 目标元素标记', focus.isTarget);
    assertFit(focus, '聚焦卡片');
    check('聚焦: 滚动位置未改变', focus.scrollY === 0, focus.scrollY);

    const pickerGone = await evaluate(client, `!document.querySelector('[data-rf-ui="picker"]')`);
    check('聚焦: 拾取层已移除', pickerGone);

    // 3. Esc 还原
    await pressEscape(client);
    await sleep(350);
    await screenshot(client, 'plain-03-restored.png');
    const restored = await evaluate(
      client,
      `(() => {
        const t = document.querySelector('#target-card');
        const r = t.getBoundingClientRect();
        return {
          active: document.documentElement.classList.contains('rf-active'),
          isTarget: t.hasAttribute('data-rf-target'),
          headerDisplay: getComputedStyle(document.querySelector('.top')).display,
          rect: { left:r.left, top:r.top, width:r.width, height:r.height },
          htmlOverflow: getComputedStyle(document.documentElement).overflow,
        };
      })()`
    );
    check('还原: 去除 rf-active', !restored.active);
    check('还原: 去除目标标记', !restored.isTarget);
    check('还原: 头部恢复显示', restored.headerDisplay !== 'none', restored.headerDisplay);
    check(
      '还原: 卡片位置恢复',
      Math.abs(restored.rect.left - start.rect.left) <= 1.5 &&
        Math.abs(restored.rect.top - start.rect.top) <= 1.5 &&
        Math.abs(restored.rect.width - start.rect.width) <= 1.5,
      { before: start.rect, after: restored.rect }
    );

    // 3.5 键盘：悬停子元素 → ↑ 选父级 → Enter 确认
    await evaluate(client, `window.__regionFocus__.toggle()`);
    await sleep(120);
    const childPoint = await evaluate(
      client,
      `(() => {
        const el = document.querySelector('#target-card canvas');
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      })()`
    );
    await mouseMove(client, childPoint.x, childPoint.y);
    await sleep(250);
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38,
    });
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38, nativeVirtualKeyCode: 38,
    });
    await sleep(150);
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    });
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    });
    await sleep(450);
    const kbFocused = await evaluate(
      client,
      `document.querySelector('#target-card').hasAttribute('data-rf-target')`
    );
    check('键盘: 悬停子元素后 ↑ + Enter 选中父级卡片', kbFocused);
    await screenshot(client, 'plain-03b-keyboard-focus.png');
    await pressEscape(client);
    await sleep(300);

    // 3.6 页面已滚动时聚焦 / 还原，滚动位置应恢复
    await evaluate(client, `window.scrollTo(0, 160)`);
    await sleep(250);
    const scrolled = await evaluate(client, `window.scrollY`);
    check('滚动: 页面已向下滚动', Math.abs(scrolled - 160) <= 1, scrolled);
    await evaluate(client, `window.__regionFocus__.toggle()`);
    await sleep(120);
    const scrolledPoint = await evaluate(client, TARGET_POINT);
    await mouseClick(client, scrolledPoint.x, scrolledPoint.y);
    await sleep(450);
    const scrolledFocus = await evaluate(
      client,
      `({ scrollY, focused: document.querySelector('#target-card').hasAttribute('data-rf-target') })`
    );
    check('滚动: 聚焦成功', scrolledFocus.focused, scrolledFocus.scrollY);
    await pressEscape(client);
    await sleep(400);
    const scrollRestored = await evaluate(client, `window.scrollY`);
    check('滚动: 还原后滚动位置恢复', Math.abs(scrollRestored - 160) <= 1, {
      before: 160,
      after: scrollRestored,
    });

    // 4. 透明容器 + 窗口尺寸变化
    await evaluate(client, 'window.__regionFocus__.toggle()');
    await sleep(120);
    const sectionPoint = await evaluate(
      client,
      `(() => {
        const el = document.querySelector('#target-section');
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.right - 9), y: Math.round(r.top + 9) };
      })()`
    );
    await mouseClick(client, sectionPoint.x, sectionPoint.y);
    await sleep(400);
    await screenshot(client, 'plain-04-focus-section.png');
    const sectionState = await evaluate(
      client,
      `(() => {
        const t = document.querySelector('#target-section');
        const r = t.getBoundingClientRect();
        return {
          position: getComputedStyle(t).position,
          offset: { w: t.offsetWidth, h: t.offsetHeight },
          rect: { left:r.left, top:r.top, right:r.right, bottom:r.bottom, width:r.width, height:r.height },
          vw: document.documentElement.clientWidth,
          vh: document.documentElement.clientHeight,
          target: t.hasAttribute('data-rf-target'),
          bg: getComputedStyle(document.documentElement).backgroundColor,
          headerDisplay: getComputedStyle(document.querySelector('.top')).display,
          htmlOverflow: getComputedStyle(document.documentElement).overflow,
        };
      })()`
    );
    check('透明区域: 进入聚焦', sectionState.target);
    assertFit(sectionState, '聚焦区域');

    // 窗口缩小后应重新适配
    await setViewport(client, 900, 600);
    await sleep(400);
    const resized = await evaluate(
      client,
      `(() => {
        const t = document.querySelector('#target-section');
        const r = t.getBoundingClientRect();
        return {
          position: getComputedStyle(t).position,
          offset: { w: t.offsetWidth, h: t.offsetHeight },
          rect: { left:r.left, top:r.top, right:r.right, bottom:r.bottom, width:r.width, height:r.height },
          vw: document.documentElement.clientWidth,
          vh: document.documentElement.clientHeight,
          headerDisplay: getComputedStyle(document.querySelector('.top')).display,
          htmlOverflow: getComputedStyle(document.documentElement).overflow,
        };
      })()`
    );
    assertFit(resized, '窗口 resize 后');
    await screenshot(client, 'plain-05-focus-section-900x600.png');

    await pressEscape(client);
    await sleep(300);
    const afterResize = await evaluate(
      client,
      `(() => {
        const t = document.querySelector('#target-section');
        const r = t.getBoundingClientRect();
        return {
          target: t.hasAttribute('data-rf-target'),
          active: document.documentElement.classList.contains('rf-active'),
          rect: { left:r.left, top:r.top, width:r.width, height:r.height },
          vw: document.documentElement.clientWidth,
          vh: document.documentElement.clientHeight,
        };
      })()`
    );
    check('resize: 还原后无聚焦标记', !afterResize.target && !afterResize.active);
    await screenshot(client, 'plain-06-restored-900x600.png');

    // 5. 竖版长内容：宽度 80% + 纵向滚动
    await setViewport(client, 1280, 800);
    await sleep(250);
    await evaluate(client, `document.querySelector('#target-tall').scrollIntoView({ block: 'center' })`);
    await sleep(350);

    const tallPoint = await evaluate(
      client,
      `(() => {
        const el = document.querySelector('#target-tall');
        const r = el.getBoundingClientRect();
        const vh = window.innerHeight;
        const y = Math.round(Math.min(Math.max(r.top + 80, 120), Math.min(r.bottom - 60, vh - 120)));
        return { x: Math.round(r.right - 10), y };
      })()`
    );
    const tallPageScroll = await evaluate(client, 'window.scrollY');
    await evaluate(client, `window.__regionFocus__.toggle()`);
    await sleep(150);
    await mouseClick(client, tallPoint.x, tallPoint.y);
    await sleep(500);
    await screenshot(client, 'plain-07-focus-tall.png');

    const tallState = await evaluate(
      client,
      `(() => {
        const t = document.querySelector('#target-tall');
        const r = t.getBoundingClientRect();
        const vw = document.documentElement.clientWidth;
        const vh = document.documentElement.clientHeight;
        return {
          active: document.documentElement.classList.contains('rf-active'),
          isTarget: t.hasAttribute('data-rf-target'),
          overflow: t.hasAttribute('data-rf-overflow'),
          scrollbar: !!document.querySelector('[data-rf-ui="scrollbar"]'),
          position: getComputedStyle(t).position,
          headerDisplay: getComputedStyle(document.querySelector('.top')).display,
          htmlOverflow: getComputedStyle(document.documentElement).overflow,
          offset: { w: t.offsetWidth, h: t.offsetHeight },
          rect: { left:r.left, top:r.top, right:r.right, bottom:r.bottom, width:r.width, height:r.height },
          vw, vh,
        };
      })()`
    );
    check('竖版: 进入聚焦', tallState.active && tallState.isTarget);
    check('竖版: 判定为可滚动', tallState.overflow);
    assertFit(tallState, '竖版');
    check('竖版: 显示右侧滚动条', tallState.scrollbar);

    const tallCx = Math.round(tallState.rect.left + tallState.rect.width / 2);
    const tallCy = Math.round(tallState.vh / 2);
    await mouseWheel(client, tallCx, tallCy, 520);
    await sleep(300);
    const afterWheel = await evaluate(
      client,
      `(() => {
        const r = document.querySelector('#target-tall').getBoundingClientRect();
        const thumb = document.querySelector('[data-rf-ui="scrollbar"]').shadowRoot.querySelector('.thumb');
        return { top: r.top, bottom: r.bottom, thumb: thumb.style.transform };
      })()`
    );
    check('竖版: 滚轮向下滚动内容', afterWheel.top < tallState.rect.top - 400, {
      before: tallState.rect.top,
      after: afterWheel.top,
    });

    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36,
    });
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'Home', code: 'Home', windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36,
    });
    await sleep(250);
    const atHome = await evaluate(client, `document.querySelector('#target-tall').getBoundingClientRect().top`);
    check('竖版: Home 回到顶部', Math.abs(atHome - 16) <= 1.5, atHome);

    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35,
    });
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35, nativeVirtualKeyCode: 35,
    });
    await sleep(300);
    const atEnd = await evaluate(
      client,
      `(() => {
        const r = document.querySelector('#target-tall').getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, vh: document.documentElement.clientHeight };
      })()`
    );
    check('竖版: End 到达底部（保留 16px 边距）', Math.abs(atEnd.bottom - (atEnd.vh - 16)) <= 2.5, atEnd);
    await screenshot(client, 'plain-08-focus-tall-end.png');

    await pressEscape(client);
    await sleep(450);
    const tallRestored = await evaluate(
      client,
      `(() => {
        const t = document.querySelector('#target-tall');
        return {
          active: document.documentElement.classList.contains('rf-active'),
          target: t.hasAttribute('data-rf-target'),
          overflow: t.hasAttribute('data-rf-overflow'),
          scrollbar: !!document.querySelector('[data-rf-ui="scrollbar"]'),
          scrollY: window.scrollY,
        };
      })()`
    );
    check(
      '竖版: 退出后清理标记与滚动条',
      !tallRestored.active && !tallRestored.target && !tallRestored.overflow && !tallRestored.scrollbar,
      tallRestored
    );
    check('竖版: 退出后页面滚动位置恢复', Math.abs(tallRestored.scrollY - tallPageScroll) <= 1, {
      before: tallPageScroll,
      after: tallRestored.scrollY,
    });

    const logs = client.logs;
    if (logs.length) console.log('--- page console ---\n' + logs.join('\n'));
  } finally {
    if (client) client.close();
    chrome.cleanup();
    server.close();
  }
}

/* ------------------------------ 场景：真实扩展 ------------------------------ */

async function waitForCondition(client, expression, timeout = 8000, interval = 200, sessionId) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      if (await evaluate(client, expression, sessionId)) return true;
    } catch (_) {}
    await sleep(interval);
  }
  return false;
}

// 真实扩展用 optional_host_permissions：首次记住时弹出站点授权。
// headless 无法应答授权弹窗，所以测试加载一份预先授予 host_permissions 的副本，
// 其余 manifest / 代码与仓库中的真实扩展完全一致。
function makeTestExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-ext-'));
  for (const file of ['background.js', 'content.js', 'options.html', 'options.css', 'options.js']) {
    fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
  }
  fs.cpSync(path.join(ROOT, 'icons'), path.join(dir, 'icons'), { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  manifest.name += ' (test)';
  manifest.host_permissions = ['http://*/*', 'https://*/*'];
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

const MEMORY_CARD = `(() => {
  const host = document.querySelector('[data-rf-ui="memory"]');
  if (!host) return null;
  const root = host.shadowRoot;
  const text = root.querySelector('[data-role="text"]');
  const primary = root.querySelector('[data-role="primary"]');
  const r = primary ? primary.getBoundingClientRect() : null;
  return {
    text: text ? text.textContent : '',
    primary: primary ? primary.textContent : '',
    x: r ? Math.round(r.left + r.width / 2) : 0,
    y: r ? Math.round(r.top + r.height / 2) : 0,
  };
})()`;

const MEMORY_CHIP = `(() => {
  const host = document.querySelector('[data-rf-ui="pill"]');
  if (!host) return null;
  const mem = host.shadowRoot.querySelector('[data-role="mem"]');
  if (!mem) return null;
  const r = mem.getBoundingClientRect();
  return {
    text: mem.textContent,
    on: mem.dataset.on,
    x: Math.round(r.left + r.width / 2),
    y: Math.round(r.top + r.height / 2),
  };
})()`;

async function runExtension() {
  const server = await startServer(8123);
  const extDir = makeTestExtension();
  const chrome = launchChrome({
    port: 9334,
    extraArgs: ['--enable-unsafe-extension-debugging'],
  });
  let page;
  let browser;
  try {
    page = await connectPage(9334);
    await setViewport(page, 1280, 800);
    await navigate(page, PAGE_URL);

    const version = await waitForJson(9334, '/json/version');
    browser = new Client(version.webSocketDebuggerUrl);
    await browser.connect();

    const { id } = await browser.send('Extensions.loadUnpacked', { path: extDir });
    check('扩展: 加载未打包扩展', !!id, id);

    const { targetInfos } = await browser.send('Target.getTargets', {
      filter: [
        { type: 'tab', exclude: false },
        { type: 'page', exclude: false },
        { type: 'service_worker', exclude: false },
      ],
    });
    const tabInfo = targetInfos.find((t) => t.type === 'tab' && t.url.includes('fixture.html'));
    check('扩展: 找到标签页 target', !!tabInfo, tabInfo && tabInfo.targetId);
    if (!tabInfo) return;

    let swTarget = null;
    for (let i = 0; i < 25 && !swTarget; i++) {
      const targets = (await browser.send('Target.getTargets')).targetInfos;
      swTarget = targets.find((t) => t.type === 'service_worker' && t.url.includes(id));
      if (!swTarget) await sleep(200);
    }
    check('扩展: service worker 正在运行', !!swTarget, swTarget && swTarget.url);

    let sessionId = null;
    let tabId = null;
    if (swTarget) {
      ({ sessionId } = await browser.send('Target.attachToTarget', {
        targetId: swTarget.targetId,
        flatten: true,
      }));
      await browser.send('Runtime.enable', {}, sessionId);
      await sleep(150);
      tabId = await evaluate(
        browser,
        `(async () => {
          const tabs = await chrome.tabs.query({ active: true });
          return tabs.length ? tabs[0].id : null;
        })()`,
        sessionId
      );
      check('扩展: 读取活动标签页 id', tabId != null, tabId);
    }

    // 第一次点击图标：注入 content.js 并进入拾取模式
    await browser.send('Extensions.triggerAction', { id, targetId: tabInfo.targetId });
    await sleep(800);
    const injected = await evaluate(
      page,
      `(() => {
        const host = document.querySelector('[data-rf-ui="picker"]');
        return {
          picker: !!host,
          hint: host ? host.shadowRoot.querySelector('.hint').textContent.replace(/\\s+/g, ' ').trim() : '',
        };
      })()`
    );
    check('扩展: 点击图标进入拾取模式', injected.picker, injected.hint);
    await screenshot(page, 'ext-01-picker.png');

    // 拾取模式下再次点击图标应取消（走 sendMessage 复用已注入的 content script）
    await browser.send('Extensions.triggerAction', { id, targetId: tabInfo.targetId });
    await sleep(450);
    check(
      '扩展: 拾取模式下再次点击图标取消',
      await evaluate(page, `!document.querySelector('[data-rf-ui="picker"]')`)
    );
    await browser.send('Extensions.triggerAction', { id, targetId: tabInfo.targetId });
    await sleep(600);

    const pt = await evaluate(page, TARGET_POINT);
    await mouseMove(page, pt.x, pt.y);
    await sleep(300);
    await screenshot(page, 'ext-02-hover.png');
    await mouseClick(page, pt.x, pt.y);
    await sleep(700);
    await screenshot(page, 'ext-03-focus.png');

    const st = await evaluate(page, FOCUS_STATE);
    check('扩展: 选中后完成聚焦', st.active && st.isTarget);
    assertFit(st, '扩展聚焦');

    if (sessionId && tabId != null) {
      const badge = await evaluate(browser, `chrome.action.getBadgeText({ tabId: ${tabId} })`, sessionId);
      check('扩展: 聚焦时角标为 ON', badge === 'ON', badge);
    }

    // 记住提示
    const prompt = await evaluate(page, MEMORY_CARD);
    check('记忆: 聚焦后出现记住提示', !!prompt && /记住/.test(prompt.text), prompt && prompt.text);
    check('记忆: 提示按钮文案', !!prompt && prompt.primary === '记住此页', prompt && prompt.primary);
    await screenshot(page, 'ext-04-remember-prompt.png');

    if (prompt) await mouseClick(page, prompt.x, prompt.y);
    await sleep(1500);

    if (sessionId && tabId != null) {
      const sites = await evaluate(
        browser,
        `(async () => { const d = await chrome.storage.local.get('rf.sites.v2'); return d['rf.sites.v2'] || null; })()`,
        sessionId
      );
      const record = sites && sites['http://127.0.0.1/*'];
      const rules = record && Array.isArray(record.rules) ? record.rules : [];
      const cfg = rules[0];
      check(
        '记忆: 按站点 + 页面路径写入 storage',
        !!cfg && cfg.scope === '/test/fixture.html' && cfg.selectors.length > 0,
        cfg && { scope: cfg.scope, selectors: cfg.selectors }
      );
      const legacy = await evaluate(
        browser,
        `(async () => { const d = await chrome.storage.local.get('rf.pages.v1'); return d['rf.pages.v1'] || null; })()`,
        sessionId
      );
      check('记忆: 不再写入按 URL 的旧 key', !legacy, legacy && Object.keys(legacy));
      const regs = await evaluate(
        browser,
        `(async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => ({ id: s.id, matches: s.matches, runAt: s.runAt })))()`,
        sessionId
      );
      check(
        '记忆: 注册了 document_start 自动注入脚本',
        Array.isArray(regs) && regs.some((r) => r.id.startsWith('rf-auto-') && r.runAt === 'document_start'),
        regs
      );
    }

    const savedChip = await evaluate(page, MEMORY_CHIP);
    check('记忆: 提示变为已记住', !!savedChip && savedChip.text === '已记住', savedChip && savedChip.text);

    // 设置页：展示规则、删除规则、页面记忆按钮同步
    if (sessionId) {
      const gearPoint = await evaluate(
        page,
        `(() => {
          const h = document.querySelector('[data-rf-ui="pill"]');
          const b = h && h.shadowRoot.querySelector('[data-role="gear"]');
          if (!b) return null;
          const r = b.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`
      );
      check('设置页: 聚焦条上有设置入口', !!gearPoint);
      if (gearPoint) await mouseClick(page, gearPoint.x, gearPoint.y);
      let optionsInfo = null;
      for (let i = 0; i < 40 && !optionsInfo; i++) {
        const list = await waitForJson(9334, '/json/list');
        optionsInfo = list.find((t) => t.type === 'page' && t.url.includes('/options.html'));
        if (!optionsInfo) await sleep(200);
      }
      check('设置页: 可以打开', !!optionsInfo, optionsInfo && optionsInfo.url);

      if (optionsInfo) {
        const opt = new Client(optionsInfo.webSocketDebuggerUrl);
        await opt.connect();
        await opt.send('Page.enable');
        await opt.send('Runtime.enable');
        await opt.send('Emulation.setDeviceMetricsOverride', {
          width: 1280,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
        });
        opt.on('Page.javascriptDialogOpening', () => {
          opt.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
        });

        const rendered = await waitForCondition(
          opt,
          `document.querySelectorAll('[data-rule]').length === 1`,
          6000
        );
        check('设置页: 显示已配置规则', rendered);
        if (rendered) {
          const view = await evaluate(
            opt,
            `(() => ({
              count: document.querySelector('#count').textContent,
              auto: document.querySelector('#autoCount').textContent,
              perm: document.querySelector('#permState').textContent,
              text: document.body.innerText,
              status: document.querySelector('[data-status]') ? document.querySelector('[data-status]').textContent : '',
            }))()`
          );
          check('设置页: 规则数量与摘要', view.count === '1' && view.auto === '1', {
            count: view.count,
            auto: view.auto,
          });
          check(
            '设置页: 显示站点与区域信息',
            /127\.0\.0\.1/.test(view.text) && /#target-card/.test(view.text),
            view.text.slice(0, 120)
          );
          check('设置页: 自动应用状态', view.status === '自动应用已启用', view.status);
          check('设置页: 显示授权状态', /已授权/.test(view.perm), view.perm);
          await screenshot(opt, 'ext-06-options.png');
        }

        const del = await evaluate(
          opt,
          `(() => {
            const b = document.querySelector('[data-delete]');
            if (!b) return null;
            const r = b.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`
        );
        if (del) {
          await mouseClick(opt, del.x, del.y);
          await sleep(1300);
          const emptyState = await waitForCondition(
            opt,
            `document.querySelectorAll('[data-rule]').length === 0 && !document.querySelector('#empty').hidden`,
            6000
          );
          check('设置页: 删除规则后显示空状态', emptyState);
        }

        if (sessionId) {
          const sites = await evaluate(
            browser,
            `(async () => { const d = await chrome.storage.local.get('rf.sites.v2'); return d['rf.sites.v2'] || null; })()`,
            sessionId
          );
          check('设置页: 删除后 storage 清空', !sites || !Object.keys(sites).length, sites && Object.keys(sites));
        }

        const chipAfterDelete = await waitForCondition(
          page,
          `(() => {
            const h = document.querySelector('[data-rf-ui="pill"]');
            const m = h && h.shadowRoot.querySelector('[data-role="mem"]');
            return !!m && m.textContent === '记住此页';
          })()`,
          6000
        );
        check('设置页: 页面记忆按钮同步为未记住', chipAfterDelete);

        // 关闭设置页，回到原标签后重新记住，继续后续自动应用测试
        try {
          const targets = (await browser.send('Target.getTargets')).targetInfos;
          const optTarget = targets.find((t) => t.type === 'page' && t.url.includes('/options.html'));
          if (optTarget) await browser.send('Target.closeTarget', { targetId: optTarget.targetId });
        } catch (_) {}
        opt.close();
        try {
          await browser.send('Target.activateTarget', { targetId: tabInfo.targetId });
        } catch (_) {}
        await sleep(400);

        const chipPoint = await evaluate(page, MEMORY_CHIP);
        if (chipPoint) await mouseClick(page, chipPoint.x, chipPoint.y);
        await sleep(1600);
        const reSaved = await waitForCondition(
          page,
          `(() => {
            const h = document.querySelector('[data-rf-ui="pill"]');
            const m = h && h.shadowRoot.querySelector('[data-role="mem"]');
            return !!m && m.textContent === '已记住';
          })()`,
          6000
        );
        check('设置页: 可重新记住该站点', reSaved);
      }
    }

    // 首页（/test/fixture.html）与帖子页（/test/thread-11.html）属于不同路径类型：
    // 帖子页不会套用首页区域，手动保存也只新增自己的记忆，不覆盖首页。
    await navigate(page, 'http://127.0.0.1:8123/test/thread-11.html');
    await sleep(1200);
    const threadAuto = await evaluate(
      page,
      `({ focused: !!document.querySelector('#target-card[data-rf-target]'), ui: !!document.querySelector('[data-rf-ui]') })`
    );
    check('记忆: 其他路径类型不会套用首页区域', !threadAuto.focused && !threadAuto.ui, threadAuto);

    await browser.send('Extensions.triggerAction', { id, targetId: tabInfo.targetId });
    await sleep(700);
    const sectionPoint = await evaluate(page, SECTION_POINT);
    await mouseMove(page, sectionPoint.x, sectionPoint.y);
    await sleep(300);
    await mouseClick(page, sectionPoint.x, sectionPoint.y);
    await sleep(700);
    check(
      '记忆: 帖子页可手动聚焦另一个区域',
      (await evaluate(page, FOCUSED_ID)) === 'target-section'
    );

    const threadPrompt = await evaluate(page, MEMORY_CARD);
    check(
      '记忆: 其他路径类型提示新增而非覆盖',
      !!threadPrompt && threadPrompt.primary === '记住此页',
      threadPrompt && threadPrompt.primary
    );
    if (threadPrompt) await mouseClick(page, threadPrompt.x, threadPrompt.y);
    await sleep(1500);

    if (sessionId) {
      const sites = await evaluate(
        browser,
        `(async () => { const d = await chrome.storage.local.get('rf.sites.v2'); return d['rf.sites.v2'] || null; })()`,
        sessionId
      );
      const rules = (((sites || {})['http://127.0.0.1/*'] || {}).rules || []);
      const scopes = rules.map((r) => r.scope).sort();
      check(
        '记忆: 首页与帖子页各存一条规则',
        rules.length === 2 &&
          scopes.includes('/test/fixture.html') &&
          scopes.includes('/test/thread-:n.html'),
        scopes
      );
      const homeRule = rules.find((r) => r.scope === '/test/fixture.html');
      check(
        '记忆: 首页原规则未被覆盖',
        !!homeRule && homeRule.selectors.includes('#target-card'),
        homeRule && homeRule.selectors
      );
    }

    await navigate(page, 'http://127.0.0.1:8123/test/thread-22.html');
    const threadFocused = await waitForCondition(
      page,
      `!!document.querySelector('#target-section[data-rf-target]')`,
      10000
    );
    check('记忆: 同类帖子页自动应用帖子页区域', threadFocused);
    if (threadFocused) {
      check(
        '记忆: 帖子页没有套用首页区域',
        (await evaluate(page, `!document.querySelector('#target-card[data-rf-target]')`)) === true
      );
    }

    await navigate(page, PAGE_URL);
    check(
      '记忆: 回首页仍应用首页区域',
      await waitForCondition(page, `!!document.querySelector('#target-card[data-rf-target]')`, 10000)
    );

    // 同一站点的另一个帖子 / 路径：应自动应用（论坛场景）
    await navigate(page, PAGE_URL + '&thread=2');
    const autoFocused = await waitForCondition(
      page,
      `!!document.querySelector('#target-card[data-rf-target]')`,
      10000
    );
    check('记忆: 同站点不同路径自动聚焦', autoFocused);
    if (autoFocused) {
      const autoState = await evaluate(page, FOCUS_STATE);
      assertFit(autoState, '自动聚焦');
      await screenshot(page, 'ext-05-auto-focus.png');

      const autoPrompt = await evaluate(page, MEMORY_CARD);
      check('记忆: 自动聚焦不再弹提示', !autoPrompt);
      const bootStyle = await evaluate(
        page,
        `({ opacity: document.documentElement.style.opacity, pointer: document.documentElement.style.pointerEvents, active: document.documentElement.classList.contains('rf-active') })`
      );
      check(
        '记忆: 聚焦后恢复页面可见性',
        bootStyle.opacity === '' && bootStyle.pointer === '' && bootStyle.active,
        bootStyle
      );

      const chip = await evaluate(page, MEMORY_CHIP);
      check('记忆: 自动聚焦时显示已记住', !!chip && chip.text === '已记住', chip && chip.text);

      if (sessionId && tabId != null) {
        const badge = await evaluate(browser, `chrome.action.getBadgeText({ tabId: ${tabId} })`, sessionId);
        check('记忆: 自动聚焦时角标为 ON', badge === 'ON', badge);
      }

      // 取消记忆（点「已记住」后需要二次确认）
      if (chip) await mouseClick(page, chip.x, chip.y);
      await sleep(400);
      const confirmCard = await evaluate(page, MEMORY_CARD);
      check(
        '记忆: 取消前有二次确认',
        !!confirmCard && confirmCard.primary === '取消记忆',
        confirmCard && confirmCard.primary
      );
      if (confirmCard) await mouseClick(page, confirmCard.x, confirmCard.y);
      await sleep(1200);

      if (sessionId && tabId != null) {
        const sites = await evaluate(
          browser,
          `(async () => { const d = await chrome.storage.local.get('rf.sites.v2'); return d['rf.sites.v2'] || null; })()`,
          sessionId
        );
        const remaining = (((sites || {})['http://127.0.0.1/*'] || {}).rules || []);
        check(
          '记忆: 取消本页记忆只删除本页规则',
          remaining.length === 1 && remaining[0].scope === '/test/thread-:n.html',
          remaining.map((r) => r.scope)
        );
        const regs = await evaluate(
          browser,
          `(async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id))()`,
          sessionId
        );
        check(
          '记忆: 其他页面记忆仍保留自动注入脚本',
          Array.isArray(regs) && regs.some((r) => r.startsWith('rf-auto-')),
          regs
        );
      }

      const afterForgetChip = await evaluate(page, MEMORY_CHIP);
      check('记忆: 取消后按钮变回记住此页', !!afterForgetChip && afterForgetChip.text === '记住此页', afterForgetChip && afterForgetChip.text);

      // 再打开同站点另一个路径：不再自动聚焦
      await navigate(page, PAGE_URL + '&thread=3');
      await sleep(1800);
      const stillFocused = await evaluate(page, `!!document.querySelector('#target-card[data-rf-target]')`);
      check('记忆: 取消后其他路径不再自动聚焦', !stillFocused);
      check(
        '记忆: 取消后页面不再注入 UI',
        await evaluate(page, `!document.querySelector('[data-rf-ui]')`)
      );

      // 忘记后仍能通过图标手动拾取
      await browser.send('Extensions.triggerAction', { id, targetId: tabInfo.targetId });
      await sleep(900);
      check(
        '记忆: 取消后仍可手动拾取',
        await evaluate(page, `!!document.querySelector('[data-rf-ui="picker"]')`)
      );
      await pressEscape(page);
      await sleep(300);
      check(
        '记忆: Esc 关闭拾取层',
        await evaluate(page, `!document.querySelector('[data-rf-ui="picker"]')`)
      );

      // 删除最后一条记忆：storage 清空、自动注入脚本注销
      await navigate(page, 'http://127.0.0.1:8123/test/thread-33.html');
      const lastFocused = await waitForCondition(
        page,
        `!!document.querySelector('#target-section[data-rf-target]')`,
        10000
      );
      check('记忆: 最后一条记忆仍能自动应用', lastFocused);
      if (lastFocused) {
        const lastChip = await evaluate(page, MEMORY_CHIP);
        if (lastChip) await mouseClick(page, lastChip.x, lastChip.y);
        await sleep(400);
        const lastConfirm = await evaluate(page, MEMORY_CARD);
        if (lastConfirm) await mouseClick(page, lastConfirm.x, lastConfirm.y);
        await sleep(1200);
        if (sessionId) {
          const sites = await evaluate(
            browser,
            `(async () => { const d = await chrome.storage.local.get('rf.sites.v2'); return d['rf.sites.v2'] || null; })()`,
            sessionId
          );
          check(
            '记忆: 删除最后一条后 storage 清空',
            !sites || !Object.keys(sites).length,
            sites && Object.keys(sites)
          );
          const regs = await evaluate(
            browser,
            `(async () => (await chrome.scripting.getRegisteredContentScripts()).map((s) => s.id))()`,
            sessionId
          );
          check(
            '记忆: 删除最后一条后移除自动注入脚本',
            Array.isArray(regs) && !regs.some((r) => r.startsWith('rf-auto-')),
            regs
          );
        }
      }
    }

    // 旧数据迁移：wf.sites.v1（更早的项目名）→ rf.sites.v1 → rf.sites.v2 兜底规则
    if (sessionId) {
      await evaluate(
        browser,
        `(async () => {
          await chrome.storage.local.remove(['rf.sites.v2', 'rf.sites.v1']);
          await chrome.storage.local.set({
            'wf.sites.v1': {
              'https://legacy.example/*': {
                origin: 'https://legacy.example/*',
                title: '旧规则',
                selectors: ['#old-target'],
                tag: 'div',
                label: '旧区域',
                savedAt: 1234567890,
              },
            },
          });
          return true;
        })()`,
        sessionId
      );
      await evaluate(browser, `chrome.runtime.openOptionsPage()`, sessionId);

      let legacyInfo = null;
      for (let i = 0; i < 40 && !legacyInfo; i++) {
        const list = await waitForJson(9334, '/json/list');
        legacyInfo = list.find((t) => t.type === 'page' && t.url.includes('/options.html'));
        if (!legacyInfo) await sleep(200);
      }
      check('迁移: 可以打开设置页', !!legacyInfo, legacyInfo && legacyInfo.url);
      if (legacyInfo) {
        const opt = new Client(legacyInfo.webSocketDebuggerUrl);
        await opt.connect();
        await opt.send('Page.enable');
        await opt.send('Runtime.enable');
        const migratedView = await waitForCondition(
          opt,
          `document.querySelectorAll('[data-rule]').length === 1`,
          6000
        );
        const text = await evaluate(opt, `document.body.innerText`);
        check(
          '迁移: 旧版按站点记忆转为全站兜底规则',
          migratedView && /legacy\.example/.test(text) && /整个站点（旧版规则）/.test(text),
          text.slice(0, 80)
        );
        if (sessionId) {
          const migrated = await evaluate(
            browser,
            `(async () => { const d = await chrome.storage.local.get('rf.sites.v2'); return d['rf.sites.v2'] || null; })()`,
            sessionId
          );
          const record = (migrated || {})['https://legacy.example/*'];
          check(
            '迁移: v2 中保留 selectors 且 scope 为空',
            !!record && record.rules.length === 1 && record.rules[0].scope === null && record.rules[0].selectors[0] === '#old-target',
            record && record.rules
          );
          const v1 = await evaluate(
            browser,
            `(async () => { const d = await chrome.storage.local.get(['rf.sites.v1', 'wf.sites.v1']); return d; })()`,
            sessionId
          );
          check('迁移: 旧 key 已清理', !v1 || (!v1['rf.sites.v1'] && !v1['wf.sites.v1']), v1);
        }
        try {
          const targets = (await browser.send('Target.getTargets')).targetInfos;
          const optTarget = targets.find((t) => t.type === 'page' && t.url.includes('/options.html'));
          if (optTarget) await browser.send('Target.closeTarget', { targetId: optTarget.targetId });
        } catch (_) {}
        opt.close();
      }
    }

    if (page.logs.length) console.log('--- page console ---\n' + page.logs.join('\n'));
  } finally {
    if (page) page.close();
    if (browser) browser.close();
    chrome.cleanup();
    try {
      fs.rmSync(extDir, { recursive: true, force: true });
    } catch (_) {}
    server.close();
  }
}

/* ------------------------------ main ------------------------------ */

const scenario = process.argv[2] || 'plain';
try {
  if (scenario === 'plain') await runPlain();
  else if (scenario === 'extension') await runExtension();
  else throw new Error('unknown scenario: ' + scenario);
} catch (err) {
  failures++;
  console.error('ERROR', err && err.stack ? err.stack : err);
}

await sleep(200);
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} checks passed, ${failures} failure(s)`);
process.exit(failures ? 1 : 0);
