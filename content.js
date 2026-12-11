/* 区域聚焦 — content script
 *
 * 拾取模式：鼠标悬停高亮元素，点击选中；↑ 选父级，↓ 选子级，Esc / 右键取消。
 * 聚焦模式：只保留目标元素本身，隐藏它的所有兄弟节点与祖先的兄弟节点，
 *          再把目标元素缩放到刚好铺满窗口（保持宽高比，居中）。
 *
 * 实现要点：
 *  - 不复制 DOM，只对原元素做 CSS 变换，视频 / 画布 / 输入框等仍然可用。
 *  - 页面级样式走 constructable stylesheet（CSSOM），不受页面 CSP style-src 限制。
 *  - 隐藏兄弟节点用 inline display:none !important，退出时逐项还原。
 */
(() => {
  'use strict';

  const NS = '__regionFocus__';
  // 已经注入过：background 会直接调用旧实例的 toggle()，这里不再重复注册。
  if (window[NS]) {
    try {
      delete window.__rfManualBoot;
    } catch (_) {}
    return;
  }

  // 扩展被重新加载时，旧 content script 留下的浮层要清掉。
  try {
    document.documentElement.classList.remove('rf-selecting');
    for (const el of Array.from(document.querySelectorAll('[data-rf-ui]'))) el.remove();
  } catch (_) {}

  const Z_TOP = 2147483647;
  const Z_FOCUS = 2147483646;
  // 聚焦后目标宽度固定为窗口宽度的 80%：竖长元素按宽度放大后可读，
  // 超出窗口的部分改为纵向滚动，不再为了塞进窗口而缩得很小。
  const WIDTH_RATIO = 0.8;
  const V_MARGIN = 16;
  const SITES_KEY = 'rf.sites.v2';
  // 上一版按站点记忆（全站共用一条），未迁移完成前作为兜底规则读取。
  const LEGACY_SITES_KEY = 'rf.sites.v1';
  const isExt = typeof chrome !== 'undefined' && !!(chrome.runtime && chrome.runtime.id);

  const state = {
    mode: 'idle', // idle | selecting | focused
    pointer: { x: 0, y: 0 },
    hover: null,
    lock: null,
    ui: null,
    focus: null,
    pill: null,
    scrollbar: null,
    siteRules: [],
    activeRule: null,
    memoryCard: null,
    memoryTimer: 0,
    memoryBusy: false,
    rafId: 0,
  };

  /* ------------------------------------------------------------------ *
   * 基础工具
   * ------------------------------------------------------------------ */

  function viewportSize() {
    const el = document.documentElement;
    return {
      w: el.clientWidth || window.innerWidth || 1,
      h: el.clientHeight || window.innerHeight || 1,
    };
  }

  function labelFor(el) {
    let s = el.tagName.toLowerCase();
    const id = el.getAttribute('id');
    if (id) {
      s += '#' + id;
    } else {
      const cls = el.getAttribute('class');
      if (cls) {
        const parts = cls.trim().split(/\s+/).filter(Boolean).slice(0, 2);
        if (parts.length) s += '.' + parts.join('.');
      }
    }
    if (s.length > 56) s = s.slice(0, 55) + '…';
    return s;
  }

  function escapeHTML(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[c]);
  }

  function pickAt(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el || el.nodeType !== 1) return null;
    if (el === document.documentElement || el === document.body) return null;
    return el;
  }

  function isTransparent(color) {
    if (!color) return true;
    return color === 'transparent' || /rgba\([^)]*,\s*0\s*\)$/.test(color);
  }

  function effectiveBackground(el) {
    for (let n = el; n; n = n.parentElement) {
      let bg = '';
      try {
        bg = getComputedStyle(n).backgroundColor;
      } catch (_) {}
      if (!isTransparent(bg)) return bg;
    }
    return '#ffffff';
  }

  function sendState(active) {
    if (!isExt) return;
    try {
      const p = chrome.runtime.sendMessage({ type: 'RF_STATE', active });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (_) {}
  }

  /* ------------------------------------------------------------------ *
   * 页面级样式：优先 constructable stylesheet，避免页面 CSP 拦截 <style>
   * ------------------------------------------------------------------ */

  const pageSheet = { sheet: null, fallback: null };

  function adoptPageCSS(text) {
    if (typeof CSSStyleSheet === 'function' && 'adoptedStyleSheets' in document) {
      try {
        if (!pageSheet.sheet) pageSheet.sheet = new CSSStyleSheet();
        pageSheet.sheet.replaceSync(text);
        document.adoptedStyleSheets = [
          ...Array.prototype.filter.call(
            document.adoptedStyleSheets,
            (s) => s !== pageSheet.sheet
          ),
          pageSheet.sheet,
        ];
        return;
      } catch (_) {
        pageSheet.sheet = null;
      }
    }
    if (!pageSheet.fallback) {
      pageSheet.fallback = document.createElement('style');
      pageSheet.fallback.setAttribute('data-rf-style', '');
      (document.head || document.documentElement).appendChild(pageSheet.fallback);
    }
    pageSheet.fallback.textContent = text;
  }

  function dropPageCSS() {
    if (pageSheet.sheet) {
      try {
        document.adoptedStyleSheets = Array.prototype.filter.call(
          document.adoptedStyleSheets,
          (s) => s !== pageSheet.sheet
        );
      } catch (_) {}
      pageSheet.sheet = null;
    }
    if (pageSheet.fallback) {
      pageSheet.fallback.remove();
      pageSheet.fallback = null;
    }
  }

  const SELECT_CSS =
    'html.rf-selecting, html.rf-selecting * { cursor: crosshair !important; }';

  /* ------------------------------------------------------------------ *
   * Shadow DOM UI（拾取高亮 / 提示条）
   * ------------------------------------------------------------------ */

  const PICKER_CSS = `
    .box {
      position: fixed; display: none; box-sizing: border-box;
      border: 2px solid #38bdf8; border-radius: 3px;
      background: rgba(56, 189, 248, 0.10);
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.35),
                  0 0 0 100vmax rgba(6, 10, 20, 0.52);
      pointer-events: none;
    }
    .tag {
      position: fixed; display: none; box-sizing: border-box;
      max-width: 70vw; padding: 5px 8px; border-radius: 6px;
      background: rgba(10, 18, 32, 0.95);
      border: 1px solid rgba(56, 189, 248, 0.55);
      color: #e0f2fe;
      font: 500 12px/1.3 ui-sans-serif, system-ui, -apple-system, "Segoe UI",
            "PingFang SC", "Microsoft YaHei", sans-serif;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
      pointer-events: none;
    }
    .hint {
      position: fixed; left: 50%; top: 14px; transform: translateX(-50%);
      display: flex; align-items: center; gap: 9px;
      padding: 9px 14px; border-radius: 999px;
      background: rgba(10, 18, 32, 0.92);
      border: 1px solid rgba(148, 163, 184, 0.30);
      color: #e2e8f0;
      font: 500 12.5px/1.2 ui-sans-serif, system-ui, -apple-system, "Segoe UI",
            "PingFang SC", "Microsoft YaHei", sans-serif;
      white-space: nowrap;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.4);
      backdrop-filter: blur(10px);
      pointer-events: none;
      user-select: none;
    }
    .hint .dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: #38bdf8; box-shadow: 0 0 10px #38bdf8;
    }
    .hint .sep { width: 1px; height: 14px; background: rgba(255, 255, 255, 0.14); }
    .hint kbd {
      display: inline-block; margin-right: 3px;
      font: 600 10.5px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #fff; background: rgba(255, 255, 255, 0.10);
      border: 1px solid rgba(255, 255, 255, 0.16);
      border-bottom-width: 2px; border-radius: 4px; padding: 3px 5px;
    }
  `;

  const PILL_CSS = `
    .pill {
      display: flex; align-items: center; gap: 10px;
      padding: 8px 10px 8px 14px; border-radius: 999px;
      background: rgba(10, 18, 32, 0.92);
      border: 1px solid rgba(148, 163, 184, 0.35);
      color: #e2e8f0;
      font: 500 12.5px/1.2 ui-sans-serif, system-ui, -apple-system, "Segoe UI",
            "PingFang SC", "Microsoft YaHei", sans-serif;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.35);
      backdrop-filter: blur(10px);
      pointer-events: auto;
      opacity: 1;
      transition: opacity 240ms ease;
      user-select: none;
      white-space: nowrap;
    }
    .pill.dim { opacity: 0.42; }
    .pill:hover { opacity: 1; }
    .pill .dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: #38bdf8; box-shadow: 0 0 10px #38bdf8; flex: none;
    }
    .pill .txt b {
      display: inline-block; max-width: 34vw; overflow: hidden;
      text-overflow: ellipsis; vertical-align: bottom;
      color: #fff; font-weight: 600;
    }
    .pill .btn {
      display: inline-flex; align-items: center; gap: 6px;
      font-family: inherit; font-size: 12px; font-weight: 600; line-height: 1;
      color: #0b1220;
      background: #e2e8f0; border: 0; border-radius: 999px;
      padding: 6px 10px; cursor: pointer;
    }
    .pill .btn:hover { background: #ffffff; }
    .pill kbd {
      font: 600 10px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #334155; background: rgba(15, 23, 42, 0.10);
      border-radius: 4px; padding: 3px 4px;
    }
    .pill .chip {
      display: inline-flex; align-items: center;
      padding: 3px 8px; border-radius: 999px;
      font-family: inherit; font-size: 10.5px; font-weight: 600; line-height: 1;
      letter-spacing: .02em;
      color: #7dd3fc; background: rgba(56, 189, 248, 0.14);
      border: 1px solid rgba(56, 189, 248, 0.35);
      flex: none;
    }
    .pill .mem {
      display: inline-flex; align-items: center;
      font-family: inherit; font-size: 11.5px; font-weight: 600; line-height: 1;
      padding: 6px 9px; border-radius: 999px; flex: none;
      border: 1px solid transparent;
      background: rgba(255, 255, 255, 0.08); color: #cbd5e1;
      cursor: pointer;
    }
    .pill .mem:hover { background: rgba(255, 255, 255, 0.15); color: #fff; }
    .pill .mem[data-on="1"] {
      color: #86efac; background: rgba(34, 197, 94, 0.13);
      border-color: rgba(34, 197, 94, 0.32);
    }
    .pill .mem:disabled { opacity: .6; cursor: default; }
    .pill .gear {
      display: inline-flex; align-items: center; justify-content: center;
      width: 26px; height: 26px; padding: 0; flex: none;
      border-radius: 50%; border: 1px solid rgba(148, 163, 184, 0.28);
      background: rgba(255, 255, 255, 0.06); color: #cbd5e1;
      cursor: pointer;
    }
    .pill .gear:hover { background: rgba(255, 255, 255, 0.15); color: #fff; }
    .pill .gear svg { width: 14px; height: 14px; display: block; }
  `;

  const SCROLLBAR_CSS = `
    .track {
      position: fixed; right: 9px; top: 50%; transform: translateY(-50%);
      width: 3px; height: 44vh; border-radius: 3px;
      background: rgba(100, 116, 139, 0.30);
      pointer-events: none;
    }
    .thumb {
      position: absolute; left: 0; top: 0; width: 100%; height: 40px;
      border-radius: 3px; background: #38bdf8;
      box-shadow: 0 0 8px rgba(56, 189, 248, 0.45);
      will-change: transform;
    }
  `;

  const MEMORY_CSS = `
    .card {
      display: flex; align-items: center; gap: 10px;
      max-width: min(620px, 88vw);
      padding: 10px 12px 10px 14px; border-radius: 14px;
      background: rgba(10, 18, 32, 0.94);
      border: 1px solid rgba(148, 163, 184, 0.35);
      color: #e2e8f0;
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI",
                   "PingFang SC", "Microsoft YaHei", sans-serif;
      font-size: 12.5px; line-height: 1.4;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.4);
      backdrop-filter: blur(10px);
      pointer-events: auto;
    }
    .card.toast { border-color: rgba(56, 189, 248, 0.4); }
    .icon { flex: none; font-size: 14px; line-height: 1; }
    .card:not(.toast) .icon { color: #fbbf24; }
    .card.toast .icon { color: #38bdf8; }
    .text { flex: 1; min-width: 0; }
    .btn {
      flex: none;
      font-family: inherit; font-size: 12px; font-weight: 600;
      line-height: 1; padding: 7px 11px; border-radius: 999px;
      border: 0; cursor: pointer;
    }
    .btn.primary { background: #38bdf8; color: #082f49; }
    .btn.primary:hover { background: #7dd3fc; }
    .btn.ghost { background: rgba(255, 255, 255, 0.08); color: #cbd5e1; }
    .btn.ghost:hover { background: rgba(255, 255, 255, 0.15); }
    .btn:disabled { opacity: .6; cursor: default; }
  `;

  function attachShadow(host, cssText, html) {
    const shadow = host.attachShadow({ mode: 'open' });
    let styled = false;
    if (typeof CSSStyleSheet === 'function') {
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(cssText);
        shadow.adoptedStyleSheets = [sheet];
        styled = true;
      } catch (_) {}
    }
    if (!styled) {
      const st = document.createElement('style');
      st.textContent = cssText;
      shadow.appendChild(st);
    }
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    shadow.appendChild(tpl.content);
    return shadow;
  }

  function openPicker() {
    const host = document.createElement('div');
    host.setAttribute('data-rf-ui', 'picker');
    host.style.cssText = [
      'all: initial !important',
      'position: fixed !important',
      'inset: 0 !important',
      'display: block !important',
      'width: 100% !important',
      'height: 100% !important',
      'z-index: ' + Z_TOP + ' !important',
      'pointer-events: none !important',
    ].join(';');

    const shadow = attachShadow(
      host,
      PICKER_CSS,
      `<div class="box" data-role="box"></div>
       <div class="tag" data-role="tag"></div>
       <div class="hint" data-role="hint">
         <span class="dot"></span>
         <span class="hint-main">点击选择区域</span>
         <span class="sep"></span>
         <span class="hint-keys"><kbd>↑</kbd>父级</span>
         <span class="hint-keys"><kbd>↓</kbd>子级</span>
         <span class="sep"></span>
         <span class="hint-keys"><kbd>Esc</kbd>取消</span>
       </div>`
    );

    document.documentElement.appendChild(host);
    state.ui = {
      host,
      box: shadow.querySelector('[data-role="box"]'),
      tag: shadow.querySelector('[data-role="tag"]'),
      hint: shadow.querySelector('[data-role="hint"]'),
    };
    updateHover(null, true);
  }

  function updateHover(el, force) {
    if (!state.ui) return;
    if (!force && el === state.hover) return;
    state.hover = el;

    const { box, tag } = state.ui;
    if (!el || !el.isConnected) {
      box.style.display = 'none';
      tag.style.display = 'none';
      return;
    }

    let r;
    try {
      r = el.getBoundingClientRect();
    } catch (_) {
      r = null;
    }
    if (!r || r.width < 1 || r.height < 1) {
      box.style.display = 'none';
      tag.style.display = 'none';
      return;
    }

    box.style.display = 'block';
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';

    tag.style.display = 'block';
    tag.textContent = `${labelFor(el)}  ${Math.round(r.width)}×${Math.round(r.height)}`;

    const vp = viewportSize();
    const tw = tag.offsetWidth;
    const th = tag.offsetHeight;
    let top = r.top - th - 8;
    if (top < 8) top = r.top + r.height + 8;
    const left = Math.max(8, Math.min(r.left, vp.w - tw - 8));
    top = Math.max(8, Math.min(top, vp.h - th - 8));
    tag.style.left = left + 'px';
    tag.style.top = top + 'px';
  }

  /* ------------------------------------------------------------------ *
   * 拾取模式
   * ------------------------------------------------------------------ */

  function startSelecting() {
    if (state.mode !== 'idle') return;
    state.mode = 'selecting';
    openPicker();
    document.documentElement.classList.add('rf-selecting');
    adoptPageCSS(SELECT_CSS);

    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onSelectKey, true);
    window.addEventListener('contextmenu', onContextMenu, true);
    window.addEventListener('scroll', onSelectScroll, true);
    window.addEventListener('resize', onSelectScroll, true);
  }

  function onMove(e) {
    if (state.mode !== 'selecting') return;
    state.pointer.x = e.clientX;
    state.pointer.y = e.clientY;

    if (state.lock) {
      if (Math.hypot(e.clientX - state.lock.x, e.clientY - state.lock.y) <= 8) return;
      state.lock = null;
    }
    if (state.rafId) return;
    state.rafId = window.requestAnimationFrame(() => {
      state.rafId = 0;
      if (state.mode !== 'selecting' || state.lock) return;
      updateHover(pickAt(state.pointer.x, state.pointer.y));
    });
  }

  function onMouseDown(e) {
    if (state.mode !== 'selecting') return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onMouseUp(e) {
    if (state.mode !== 'selecting') return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  function onClick(e) {
    if (state.mode !== 'selecting') return;
    e.preventDefault();
    e.stopImmediatePropagation();

    const locked =
      state.lock &&
      Math.hypot(e.clientX - state.lock.x, e.clientY - state.lock.y) <= 8 &&
      state.hover;
    const target = locked ? state.hover : pickAt(e.clientX, e.clientY);
    if (target && target.isConnected) confirm(target);
  }

  function onContextMenu(e) {
    if (state.mode !== 'selecting') return;
    e.preventDefault();
    e.stopImmediatePropagation();
    cancelSelecting();
  }

  function onSelectKey(e) {
    if (state.mode !== 'selecting') return;
    const key = e.key;

    if (key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      cancelSelecting();
      return;
    }
    if (key === 'ArrowUp') {
      e.preventDefault();
      e.stopImmediatePropagation();
      chooseParent();
      return;
    }
    if (key === 'ArrowDown') {
      e.preventDefault();
      e.stopImmediatePropagation();
      chooseDeepest();
      return;
    }
    if (key === 'Enter') {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (state.hover && state.hover.isConnected) confirm(state.hover);
    }
  }

  function chooseParent() {
    const el = state.hover;
    if (!el || !el.parentElement) return;
    const p = el.parentElement;
    if (p === document.body || p === document.documentElement) return;
    state.lock = { x: state.pointer.x, y: state.pointer.y };
    updateHover(p, true);
  }

  function chooseDeepest() {
    const el = pickAt(state.pointer.x, state.pointer.y);
    state.lock = null;
    if (el) updateHover(el, true);
  }

  function onSelectScroll() {
    if (state.mode === 'selecting') updateHover(state.hover, true);
  }

  function teardownSelecting() {
    window.removeEventListener('mousemove', onMove, true);
    window.removeEventListener('mousedown', onMouseDown, true);
    window.removeEventListener('mouseup', onMouseUp, true);
    window.removeEventListener('click', onClick, true);
    window.removeEventListener('keydown', onSelectKey, true);
    window.removeEventListener('contextmenu', onContextMenu, true);
    window.removeEventListener('scroll', onSelectScroll, true);
    window.removeEventListener('resize', onSelectScroll, true);

    if (state.rafId) {
      window.cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    document.documentElement.classList.remove('rf-selecting');
    dropPageCSS();
    if (state.ui) {
      state.ui.host.remove();
      state.ui = null;
    }
    state.hover = null;
    state.lock = null;
    if (state.mode === 'selecting') state.mode = 'idle';
  }

  function cancelSelecting() {
    if (state.mode !== 'selecting') return;
    teardownSelecting();
    state.mode = 'idle';
  }

  function confirm(el) {
    if (state.mode !== 'selecting' || !el) return;
    teardownSelecting();
    enterFocus(el);
  }

  /* ------------------------------------------------------------------ *
   * 聚焦模式
   * ------------------------------------------------------------------ */

  const BASE_FOCUS_CSS = (rec) =>
    [
      'html.rf-active, html.rf-active body { overflow: hidden !important; }',
      `html.rf-active { background-color: ${rec.pageBg} !important; background-image: none !important; ` +
        'transform: none !important; translate: none !important; rotate: none !important; scale: none !important; ' +
        'filter: none !important; perspective: none !important; contain: none !important; }',
      'html.rf-active body { background: transparent !important; }',
      'html.rf-active::before, html.rf-active::after { content: none !important; }',
      '[data-rf-anc] { background: transparent !important; background-image: none !important; ' +
        'box-shadow: none !important; border-color: transparent !important; outline: none !important; ' +
        'transform: none !important; translate: none !important; rotate: none !important; scale: none !important; ' +
        'filter: none !important; perspective: none !important; ' +
        'contain: none !important; will-change: auto !important; backdrop-filter: none !important; ' +
        'opacity: 1 !important; clip-path: none !important; -webkit-mask: none !important; mask: none !important; ' +
        'zoom: 1 !important; }',
      '[data-rf-anc]::before, [data-rf-anc]::after { content: none !important; display: none !important; }',
    ].join('\n');

  function focusCSS(rec) {
    return (
      BASE_FOCUS_CSS(rec) +
      '\n' +
      [
        '[data-rf-target] {',
        'position: fixed !important; inset: auto !important; left: 0 !important; top: 0 !important;',
        'margin: 0 !important;',
        `width: ${rec.w}px !important; height: ${rec.h}px !important;`,
        'min-width: 0 !important; min-height: 0 !important;',
        'max-width: none !important; max-height: none !important;',
        'box-sizing: border-box !important;',
        'translate: none !important; rotate: none !important; scale: none !important; zoom: 1 !important;',
        'transform-origin: 0 0 !important;',
        'transform: translate(var(--rf-tx, 0px), var(--rf-ty, 0px)) scale(var(--rf-k, 1)) !important;',
        `z-index: ${Z_FOCUS} !important;`,
        'transition: none !important; animation: none !important;',
        rec.forceBlock ? 'display: block !important;' : '',
        '}',
      ].join(' ')
    );
  }

  /** 目标宽 80vw；高度放不下时进入纵向滚动模式，否则垂直居中。 */
  function computeLayout(rec) {
    const vp = viewportSize();
    rec.k = (vp.w * WIDTH_RATIO) / rec.w;
    rec.dispW = rec.w * rec.k;
    rec.dispH = rec.h * rec.k;
    rec.tx = (vp.w - rec.dispW) / 2;

    const room = Math.max(40, vp.h - V_MARGIN * 2);
    if (rec.dispH <= room) {
      rec.overflow = false;
      rec.maxScroll = 0;
      rec.scrollPos = 0;
      rec.ty = (vp.h - rec.dispH) / 2;
    } else {
      rec.overflow = true;
      rec.maxScroll = rec.dispH - room;
      rec.scrollPos = Math.max(0, Math.min(rec.scrollPos || 0, rec.maxScroll));
      rec.ty = V_MARGIN - rec.scrollPos;
    }
  }

  function applyFocusVars(rec) {
    const style = rec.target.style;
    style.setProperty('--rf-tx', rec.tx.toFixed(2) + 'px');
    style.setProperty('--rf-ty', rec.ty.toFixed(2) + 'px');
    style.setProperty('--rf-k', rec.k.toFixed(5));
    if (rec.overflow) rec.target.setAttribute('data-rf-overflow', '');
    else rec.target.removeAttribute('data-rf-overflow');
  }

  function clearFocusVars(rec) {
    if (!rec || !rec.target) return;
    for (const [name, value, priority] of rec.vars || []) {
      try {
        if (value) rec.target.style.setProperty(name, value, priority);
        else rec.target.style.removeProperty(name);
      } catch (_) {}
    }
    try {
      rec.target.removeAttribute('data-rf-overflow');
    } catch (_) {}
  }

  function enterFocus(target, opts) {
    if (!target || !target.isConnected) return;

    const path = [];
    for (let n = target; n; n = n.parentElement) {
      path.push(n);
      if (n === document.body) break;
    }
    if (path[path.length - 1] !== document.body) return;

    let display = '';
    try {
      display = getComputedStyle(target).display;
    } catch (_) {}

    const rec = {
      target,
      path,
      auto: !!(opts && opts.auto),
      hidden: [],
      pageBg: effectiveBackground(target.parentElement || target),
      forceBlock: display === 'inline',
      w: 0,
      h: 0,
      k: 1,
      tx: 0,
      ty: 0,
      dispW: 0,
      dispH: 0,
      overflow: false,
      maxScroll: 0,
      scrollPos: 0,
      selectors: buildSelectors(target),
      vars: ['--rf-tx', '--rf-ty', '--rf-k'].map((name) => [
        name,
        target.style.getPropertyValue(name),
        target.style.getPropertyPriority(name),
      ]),
      // 记录滚动位置：隐藏兄弟节点会让页面变短，浏览器可能把滚动位置夹紧。
      scrolls: path
        .filter((el) => el !== document.documentElement)
        .map((el) => [el, el.scrollTop, el.scrollLeft]),
      winScroll: { x: window.scrollX, y: window.scrollY },
    };
    rec.selector = rec.selectors[0] || '';

    try {
      // 1. 隐藏路径上的所有兄弟节点
      for (let i = 0; i < path.length - 1; i++) {
        const parent = path[i + 1];
        const keep = path[i];
        for (const child of Array.from(parent.children)) {
          if (child === keep) continue;
          rec.hidden.push({
            el: child,
            display: child.style.getPropertyValue('display'),
            priority: child.style.getPropertyPriority('display'),
          });
          child.style.setProperty('display', 'none', 'important');
        }
      }
      for (let i = 1; i < path.length; i++) path[i].setAttribute('data-rf-anc', '');
      target.setAttribute('data-rf-target', '');
      document.documentElement.classList.add('rf-active');

      // 2. 先应用基础样式（取消祖先 transform/overflow 裁剪等），再测量真实尺寸
      adoptPageCSS(BASE_FOCUS_CSS(rec));

      const rect = target.getBoundingClientRect();
      rec.w = Math.round(rect.width * 100) / 100;
      rec.h = Math.round(rect.height * 100) / 100;
      if (!(rec.w > 0 && rec.h > 0)) throw new Error('zero size');

      // 3. 宽度固定为窗口 80%，高度按比例；放不下时纵向滚动
      computeLayout(rec);
      state.focus = rec;
      state.mode = 'focused';
      adoptPageCSS(focusCSS(rec));
      applyFocusVars(rec);

      document.addEventListener('keydown', onFocusKey, true);
      window.addEventListener('resize', onResize);
      window.addEventListener('wheel', onFocusWheel, { capture: true, passive: false });
      showPill(target);
      updateOverflowUI();
      syncMemoryChip();
      if (!rec.auto) maybeShowRememberPrompt(rec);
      sendState(true);
    } catch (_) {
      document.removeEventListener('keydown', onFocusKey, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('wheel', onFocusWheel, { capture: true });
      removeScrollbar();
      dismissMemoryCard();
      removePill();
      undoFocus(rec);
      restoreScroll(rec);
      state.focus = null;
      state.mode = 'idle';
      sendState(false);
    }
  }

  function undoFocus(rec) {
    if (!rec) return;
    clearFocusVars(rec);
    for (let i = rec.hidden.length - 1; i >= 0; i--) {
      const h = rec.hidden[i];
      try {
        if (!h.el.isConnected) continue;
        if (h.display) h.el.style.setProperty('display', h.display, h.priority);
        else h.el.style.removeProperty('display');
      } catch (_) {}
    }
    for (const el of rec.path) {
      try {
        if (el && el !== document.documentElement) el.removeAttribute('data-rf-anc');
      } catch (_) {}
    }
    try {
      if (rec.target) rec.target.removeAttribute('data-rf-target');
    } catch (_) {}
    document.documentElement.classList.remove('rf-active');
    dropPageCSS();
  }

  function exitFocus() {
    const rec = state.focus;
    if (!rec) {
      state.mode = 'idle';
      return;
    }
    state.focus = null;
    state.mode = 'idle';
    document.removeEventListener('keydown', onFocusKey, true);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('wheel', onFocusWheel, { capture: true });
    dismissMemoryCard();
    removeScrollbar();
    removePill();
    undoFocus(rec);
    restoreScroll(rec);
    sendState(false);
  }

  function restoreScroll(rec) {
    for (const [el, top, left] of rec.scrolls) {
      try {
        if (!el.isConnected) continue;
        el.scrollTop = top;
        el.scrollLeft = left;
      } catch (_) {}
    }
    try {
      window.scrollTo({ left: rec.winScroll.x, top: rec.winScroll.y, behavior: 'instant' });
    } catch (_) {}
  }

  function onFocusKey(e) {
    if (state.mode !== 'focused') return;
    const rec = state.focus;
    if (!rec) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      exitFocus();
      return;
    }

    if (!rec.overflow) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (isEditable(e.target)) return;

    const pageStep = Math.max(120, viewportSize().h * 0.85);
    let next;
    switch (e.key) {
      case 'ArrowDown':
        next = rec.scrollPos + 64;
        break;
      case 'ArrowUp':
        next = rec.scrollPos - 64;
        break;
      case 'PageDown':
        next = rec.scrollPos + pageStep;
        break;
      case 'PageUp':
        next = rec.scrollPos - pageStep;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = rec.maxScroll;
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
    scrollFocusTo(next);
  }

  function onResize() {
    const rec = state.focus;
    if (state.mode !== 'focused' || !rec) return;
    computeLayout(rec);
    applyFocusVars(rec);
    updateOverflowUI();
  }

  function isEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    return !!el.isContentEditable || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  }

  /** 聚焦内容内部若还有可继续滚动的容器，就交给原生滚动处理，避免劫持。 */
  function canScrollInside(start, deltaY) {
    const rec = state.focus;
    if (!rec || !start || start.nodeType !== 1) return false;
    const stop = rec.target.parentElement;
    for (let n = start; n && n !== stop; n = n.parentElement) {
      let overflowY = '';
      try {
        overflowY = getComputedStyle(n).overflowY;
      } catch (_) {}
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
        const max = n.scrollHeight - n.clientHeight;
        if (max > 1) {
          if (deltaY > 0 && n.scrollTop < max - 1) return true;
          if (deltaY < 0 && n.scrollTop > 1) return true;
        }
      }
    }
    return false;
  }

  function normalizeWheelDelta(e) {
    let delta = e.deltaY;
    if (e.deltaMode === 1) delta *= 16;
    else if (e.deltaMode === 2) delta *= viewportSize().h;
    return delta;
  }

  function onFocusWheel(e) {
    const rec = state.focus;
    if (state.mode !== 'focused' || !rec || !rec.overflow) return;
    if (e.ctrlKey) return; // 保留浏览器缩放
    if (canScrollInside(e.target, e.deltaY)) return;
    const delta = normalizeWheelDelta(e);
    if (!delta) return;
    e.preventDefault();
    scrollFocusTo(rec.scrollPos + delta);
  }

  function scrollFocusTo(pos) {
    const rec = state.focus;
    if (!rec || !rec.overflow) return;
    const next = Math.max(0, Math.min(rec.maxScroll, pos));
    if (Math.abs(next - rec.scrollPos) < 0.5) return;
    rec.scrollPos = next;
    rec.ty = V_MARGIN - next;
    applyFocusVars(rec);
    updateScrollbar();
  }

  function createScrollbar() {
    if (state.scrollbar) return;
    const host = document.createElement('div');
    host.setAttribute('data-rf-ui', 'scrollbar');
    host.style.cssText = [
      'all: initial !important',
      'position: fixed !important',
      'inset: 0 !important',
      'z-index: ' + Z_TOP + ' !important',
      'display: block !important',
      'pointer-events: none !important',
    ].join(';');

    const shadow = attachShadow(
      host,
      SCROLLBAR_CSS,
      '<div class="track" data-role="track"><div class="thumb" data-role="thumb"></div></div>'
    );
    document.documentElement.appendChild(host);
    state.scrollbar = {
      host,
      track: shadow.querySelector('[data-role="track"]'),
      thumb: shadow.querySelector('[data-role="thumb"]'),
    };
    updateScrollbar();
  }

  function updateScrollbar() {
    const sb = state.scrollbar;
    const rec = state.focus;
    if (!sb || !rec || !rec.overflow) return;

    let trackH = 0;
    try {
      trackH = sb.track.getBoundingClientRect().height;
    } catch (_) {}
    if (!trackH) return;

    const vp = viewportSize();
    const visible = Math.min(1, Math.max(0.08, (vp.h - V_MARGIN * 2) / rec.dispH));
    const thumbH = Math.max(28, Math.round(trackH * visible));
    const progress = rec.maxScroll > 0 ? rec.scrollPos / rec.maxScroll : 0;
    sb.thumb.style.height = thumbH + 'px';
    sb.thumb.style.transform = `translateY(${(progress * (trackH - thumbH)).toFixed(1)}px)`;
  }

  function removeScrollbar() {
    if (!state.scrollbar) return;
    state.scrollbar.host.remove();
    state.scrollbar = null;
  }

  function updateOverflowUI() {
    const rec = state.focus;
    const on = !!(rec && rec.overflow && state.mode === 'focused');
    if (state.pill && state.pill.chip) {
      state.pill.chip.style.display = on ? 'inline-flex' : 'none';
    }
    if (on) createScrollbar();
    else removeScrollbar();
    if (on) updateScrollbar();
  }

  /* ------------------------------------------------------------------ *
   * 页面记忆：按「站点 + 页面路径类型」保存，同类页面共享、不同页面互不覆盖
   * ------------------------------------------------------------------ */

  function sitePatternFor(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      return `${u.protocol}//${u.hostname}/*`;
    } catch (_) {
      return null;
    }
  }

  function normalizePathname(pathname) {
    let path = String(pathname || '/');
    if (path.length > 1) path = path.replace(/\/+$/, '');
    return path || '/';
  }

  function patternSegment(segment) {
    if (!segment) return segment;
    if (/^\d+$/.test(segment)) return ':n';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return ':id';
    if (/^[0-9a-f]{16,}$/i.test(segment)) return ':id';
    // 百分号编码（中文等）保持原样，避免把编码里的十六进制数字也替换掉。
    if (segment.indexOf('%') !== -1) return segment;
    return segment.replace(/\d+/g, ':n');
  }

  /** 页面路径类型：/thread/123.html 与 /thread/456.html 视为同一类页面。 */
  function pageScopeFor(url) {
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      const path = normalizePathname(u.pathname);
      if (path === '/') return '/';
      return path.split('/').map(patternSegment).join('/');
    } catch (_) {
      return null;
    }
  }

  function canAutoRemember() {
    return isExt && !!sitePatternFor(location.href) && !!pageScopeFor(location.href);
  }

  function legacyRulesFor(cfg) {
    const selectors = Array.isArray(cfg.selectors) ? cfg.selectors : cfg.selector ? [cfg.selector] : [];
    if (!selectors.length) return [];
    return [
      {
        id: 'legacy',
        scope: null,
        selectors,
        tag: cfg.tag,
        label: cfg.label,
        title: cfg.title,
        savedAt: cfg.savedAt || 0,
      },
    ];
  }

  /** 当前页面适用的规则：同类页面规则优先，旧版全站规则兜底。 */
  function applicableRules(record) {
    const scope = pageScopeFor(location.href);
    if (!scope || !record || !Array.isArray(record.rules)) return [];
    const rules = record.rules.filter(
      (rule) => rule && Array.isArray(rule.selectors) && rule.selectors.length
    );
    const scoped = rules.filter((rule) => rule.scope === scope);
    const legacy = rules.filter((rule) => !rule.scope);
    scoped.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    legacy.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0));
    return scoped.concat(legacy);
  }

  function loadApplicableRules() {
    return new Promise((resolve) => {
      const origin = sitePatternFor(location.href);
      if (!origin || !isExt || !chrome.storage || !chrome.storage.local) {
        resolve([]);
        return;
      }
      try {
        chrome.storage.local.get([SITES_KEY, LEGACY_SITES_KEY], (data) => {
          if (chrome.runtime.lastError) {
            resolve([]);
            return;
          }
          const origins = data && data[SITES_KEY];
          let record = origins && origins[origin];
          if (!record && data && data[LEGACY_SITES_KEY]) {
            const legacy = data[LEGACY_SITES_KEY][origin];
            if (legacy) record = { origin, rules: legacyRulesFor(legacy) };
          }
          resolve(applicableRules(record));
        });
      } catch (_) {
        resolve([]);
      }
    });
  }

  /** 重新读取当前页面适用的规则，并尽量保留/恢复当前生效的那条。 */
  async function refreshSiteRules() {
    const rules = await loadApplicableRules();
    state.siteRules = rules;
    const prevId = state.activeRule && state.activeRule.id;
    let next = prevId ? rules.find((rule) => rule.id === prevId) : null;
    if (!next && state.focus) {
      for (const rule of rules) {
        try {
          if (findTarget(rule) === state.focus.target) {
            next = rule;
            break;
          }
        } catch (_) {}
      }
    }
    state.activeRule = next;
    return rules;
  }

  function cssEscape(value) {
    try {
      if (window.CSS && typeof CSS.escape === 'function') return CSS.escape(value);
    } catch (_) {}
    return String(value).replace(/[^a-zA-Z0-9_\u00a0-\uffff-]/g, '\\$&');
  }

  function buildPathSelector(el) {
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1) {
      if (node === document.documentElement) break;
      if (node === document.body) {
        parts.unshift('body');
        break;
      }
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        let index = 0;
        let total = 0;
        for (const child of parent.children) {
          if (child.tagName === node.tagName) {
            total++;
            if (child === node) index = total;
          }
        }
        if (total > 1) part += `:nth-of-type(${index})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  }

  function buildSelectors(el) {
    const out = [];
    const id = el.getAttribute('id');
    if (id && id.length < 120) {
      try {
        const sel = '#' + cssEscape(id);
        if (document.querySelectorAll(sel).length === 1) out.push(sel);
      } catch (_) {}
    }
    const path = buildPathSelector(el);
    if (path) out.push(path);
    return Array.from(new Set(out.filter(Boolean))).slice(0, 3);
  }

  function findTarget(cfg) {
    if (!cfg) return null;
    const selectors = Array.isArray(cfg.selectors) ? cfg.selectors : cfg.selector ? [cfg.selector] : [];
    const tag = (cfg.tag || '').toLowerCase();
    for (const sel of selectors) {
      if (!sel) continue;
      let el = null;
      try {
        el = document.querySelector(sel);
      } catch (_) {
        continue;
      }
      if (!el || !el.isConnected) continue;
      if (tag && el.tagName.toLowerCase() !== tag) continue;
      let rect = null;
      try {
        rect = el.getBoundingClientRect();
      } catch (_) {}
      if (!rect || rect.width < 1 || rect.height < 1) continue;
      return el;
    }
    return null;
  }

  function findRuleTarget(rules) {
    for (const rule of rules) {
      const el = findTarget(rule);
      if (el) return { el, rule };
    }
    return null;
  }

  function waitForRule(rules, timeout) {
    return new Promise((resolve) => {
      const deadline = Date.now() + timeout;
      const tick = () => {
        if (state.mode !== 'idle') {
          resolve(null);
          return;
        }
        const match = findRuleTarget(rules);
        if (match) {
          resolve(match);
          return;
        }
        if (Date.now() >= deadline) {
          resolve(null);
          return;
        }
        window.setTimeout(tick, 250);
      };
      tick();
    });
  }

  function sendRuntimeMessage(msg) {
    return new Promise((resolve) => {
      if (!isExt) {
        resolve(null);
        return;
      }
      try {
        const p = chrome.runtime.sendMessage(msg);
        if (p && typeof p.then === 'function') p.then(resolve).catch(() => resolve(null));
        else resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  }

  function syncMemoryChip() {
    const mem = state.pill && state.pill.mem;
    if (!mem) return;
    if (!canAutoRemember()) {
      mem.style.display = 'none';
      return;
    }
    const remembered = !!state.activeRule;
    mem.style.display = 'inline-flex';
    mem.disabled = state.memoryBusy;
    mem.dataset.on = remembered ? '1' : '0';
    mem.textContent = state.memoryBusy ? '处理中…' : remembered ? '已记住' : '记住此页';
    mem.title = remembered
      ? '点击取消这一页的记忆，下次打开同类页面不再自动显示该区域'
      : '记住这一页，下次打开同类页面自动只显示这个区域';
  }

  function setMemoryButtonsDisabled(disabled) {
    const card = state.memoryCard;
    if (!card) return;
    for (const btn of card.buttons) btn.disabled = disabled;
  }

  async function saveSiteMemory() {
    const rec = state.focus;
    if (!rec || state.memoryBusy) return;
    if (!canAutoRemember()) {
      showMemoryToast('当前页面类型不支持自动记忆');
      return;
    }
    const selectors =
      rec.selectors && rec.selectors.length ? rec.selectors : buildSelectors(rec.target);
    if (!selectors.length) {
      showMemoryToast('无法为当前区域生成选择器');
      return;
    }

    state.memoryBusy = true;
    syncMemoryChip();
    setMemoryButtonsDisabled(true);

    const res = await sendRuntimeMessage({
      type: 'RF_SAVE_SITE',
      url: location.href,
      title: document.title,
      selectors,
      tag: rec.target.tagName.toLowerCase(),
      label: labelFor(rec.target),
    });

    state.memoryBusy = false;
    syncMemoryChip();
    dismissMemoryCard();

    if (res && res.ok) {
      state.activeRule = res.config || null;
      await refreshSiteRules();
      syncMemoryChip();
      showMemoryToast('已记住这一页，下次打开同类页面自动只显示该区域');
      return;
    }
    const error = res && res.error;
    showMemoryToast(
      error === 'denied'
        ? '未获得该站点的访问权限，无法自动应用'
        : error === 'unsupported'
          ? '当前页面类型不支持自动记忆'
          : '保存失败，请稍后再试'
    );
  }

  async function forgetSiteMemory(rule) {
    if (state.memoryBusy) return;
    state.memoryBusy = true;
    syncMemoryChip();
    const res = await sendRuntimeMessage({
      type: 'RF_FORGET_SITE',
      url: location.href,
      scope: rule && rule.scope != null ? rule.scope : null,
    });
    state.memoryBusy = false;
    if (res && res.ok) {
      state.activeRule = null;
      await refreshSiteRules();
      syncMemoryChip();
      dismissMemoryCard();
      showMemoryToast(
        rule && rule.scope
          ? '已取消这一页的记忆，下次打开同类页面不再自动显示'
          : '已取消该站点的记忆，下次打开不再自动显示'
      );
      return;
    }
    syncMemoryChip();
    showMemoryToast('取消记忆失败，请稍后再试');
  }

  function dismissMemoryCard() {
    if (state.memoryTimer) {
      window.clearTimeout(state.memoryTimer);
      state.memoryTimer = 0;
    }
    if (state.memoryCard) {
      state.memoryCard.host.remove();
      state.memoryCard = null;
    }
  }

  function showMemoryCard(opts) {
    dismissMemoryCard();
    const host = document.createElement('div');
    host.setAttribute('data-rf-ui', 'memory');
    host.style.cssText = [
      'all: initial !important',
      'position: fixed !important',
      'left: 50% !important',
      'bottom: 84px !important',
      'transform: translateX(-50%) !important',
      'z-index: ' + Z_TOP + ' !important',
      'display: block !important',
      'pointer-events: none !important',
    ].join(';');

    let actions = '';
    if (!opts.toast) {
      if (opts.primary) actions += '<button type="button" class="btn primary" data-role="primary"></button>';
      if (opts.secondary) actions += '<button type="button" class="btn ghost" data-role="secondary"></button>';
    }
    const shadow = attachShadow(
      host,
      MEMORY_CSS,
      `<div class="card${opts.toast ? ' toast' : ''}">
         <span class="icon" aria-hidden="true">${opts.toast ? '✓' : '★'}</span>
         <span class="text" data-role="text"></span>
         ${actions}
       </div>`
    );
    shadow.querySelector('[data-role="text"]').textContent = opts.text || '';

    const buttons = [];
    if (!opts.toast) {
      const primary = shadow.querySelector('[data-role="primary"]');
      const secondary = shadow.querySelector('[data-role="secondary"]');
      if (primary) {
        primary.textContent = opts.primary;
        buttons.push(primary);
        primary.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (opts.onPrimary) opts.onPrimary();
        });
      }
      if (secondary) {
        secondary.textContent = opts.secondary;
        buttons.push(secondary);
        secondary.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (opts.onSecondary) opts.onSecondary();
        });
      }
    }
    host.addEventListener('click', (e) => e.stopPropagation());
    document.documentElement.appendChild(host);
    state.memoryCard = { host, buttons };
    state.memoryTimer = window.setTimeout(
      () => dismissMemoryCard(),
      opts.toast ? 2600 : opts.timeout || 12000
    );
  }

  function showMemoryToast(text) {
    showMemoryCard({ text, toast: true });
  }

  function maybeShowRememberPrompt(rec) {
    if (!canAutoRemember() || state.memoryBusy) return;
    const scope = pageScopeFor(location.href);
    // 同一页面类型已有一条记忆时是「更新」；只有全站兜底规则时是「新增」，绝不覆盖旧规则。
    const scopedRule = state.siteRules.find((rule) => rule && rule.scope === scope);
    const fallbackRule = scopedRule || state.siteRules.find((rule) => rule && !rule.scope);
    const same =
      fallbackRule &&
      Array.isArray(fallbackRule.selectors) &&
      Array.isArray(rec.selectors) &&
      fallbackRule.selectors.some((sel) => rec.selectors.includes(sel));
    if (same) return;
    const update = !!scopedRule;

    window.setTimeout(() => {
      if (state.mode !== 'focused' || state.focus !== rec) return;
      if (state.memoryBusy) return;
      showMemoryCard({
        text: update
          ? '这一页已记住另一个区域，更新本页记忆？'
          : '记住这个页面？下次打开同类页面自动只显示这个区域，不影响该站点的其他页面（首次需授权一次）',
        primary: update ? '更新记忆' : '记住此页',
        secondary: '不用',
        onPrimary: () => saveSiteMemory(),
        onSecondary: () => dismissMemoryCard(),
        timeout: 12000,
      });
    }, 380);
  }

  /* ------------------------------------------------------------------ *
   * 聚焦态提示 / 还原按钮
   * ------------------------------------------------------------------ */

  function showPill(target) {
    removePill();
    const host = document.createElement('div');
    host.setAttribute('data-rf-ui', 'pill');
    host.style.cssText = [
      'all: initial !important',
      'position: fixed !important',
      'left: 50% !important',
      'bottom: 20px !important',
      'transform: translateX(-50%) !important',
      'z-index: ' + Z_TOP + ' !important',
      'display: block !important',
      'pointer-events: none !important',
    ].join(';');

    const shadow = attachShadow(
      host,
      PILL_CSS,
      `<div class="pill" data-role="pill">
         <span class="dot"></span>
         <span class="txt">仅显示 <b>${escapeHTML(labelFor(target))}</b></span>
         <button type="button" class="mem" data-role="mem" style="display:none"></button>
         <span class="chip" data-role="chip" style="display:none">可滚动</span>
         <button type="button" class="gear" data-role="gear" title="管理已记住的规则" aria-label="设置">
           <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
             <path d="M5 6h14M5 12h14M5 18h14"></path>
             <circle cx="9" cy="6" r="2" fill="currentColor" stroke="none"></circle>
             <circle cx="15" cy="12" r="2" fill="currentColor" stroke="none"></circle>
             <circle cx="7" cy="18" r="2" fill="currentColor" stroke="none"></circle>
           </svg>
         </button>
         <button type="button" class="btn" data-role="btn">还原 <kbd>Esc</kbd></button>
       </div>`
    );

    const pill = shadow.querySelector('[data-role="pill"]');
    const chip = shadow.querySelector('[data-role="chip"]');
    const mem = shadow.querySelector('[data-role="mem"]');
    const gear = shadow.querySelector('[data-role="gear"]');
    const btn = shadow.querySelector('[data-role="btn"]');
    gear.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      sendRuntimeMessage({ type: 'RF_OPEN_OPTIONS' });
    });
    mem.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (state.memoryBusy) return;
      if (state.activeRule) {
        const rule = state.activeRule;
        showMemoryCard({
          text: rule.scope
            ? '取消这一页的记忆？下次打开同类页面不再自动显示该区域'
            : '取消该站点的记忆？下次打开该站点页面不再自动显示该区域',
          primary: '取消记忆',
          secondary: '保留',
          onPrimary: () => forgetSiteMemory(rule),
          onSecondary: () => dismissMemoryCard(),
          timeout: 12000,
        });
      } else {
        saveSiteMemory();
      }
    });
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      exitFocus();
    });
    host.addEventListener('click', (e) => e.stopPropagation());

    document.documentElement.appendChild(host);
    state.pill = { host, pill, chip, mem };
    syncMemoryChip();
    window.setTimeout(() => {
      if (pill.isConnected) pill.classList.add('dim');
    }, 2800);
  }

  function removePill() {
    if (!state.pill) return;
    state.pill.host.remove();
    state.pill = null;
  }

  /* ------------------------------------------------------------------ *
   * 对外 API / 消息
   * ------------------------------------------------------------------ */

  const api = {
    toggle() {
      if (state.mode === 'selecting') cancelSelecting();
      else if (state.mode === 'focused') exitFocus();
      else startSelecting();
    },
    cancel: cancelSelecting,
    exit: exitFocus,
    get mode() {
      return state.mode;
    },
  };

  try {
    Object.defineProperty(window, NS, { value: api, configurable: true });
  } catch (_) {
    window[NS] = api;
  }

  if (isExt) {
    try {
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (!msg || msg.type !== 'RF_TOGGLE') return;
        api.toggle();
        sendResponse({ ok: true });
      });
    } catch (_) {}
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes) return;
        if (!changes[SITES_KEY] && !changes[LEGACY_SITES_KEY]) return;
        refreshSiteRules()
          .then(() => syncMemoryChip())
          .catch(() => {});
      });
    } catch (_) {}
  }

  /* ------------------------------------------------------------------ *
   * 启动
   * ------------------------------------------------------------------ *
   * background 手动注入时会先设置 __rfManualBoot：
   *  - 自动注入（记住过的站点）：只在有站点记忆时聚焦，否则保持静默。
   *  - 手动注入（点击图标）：有站点记忆则直接聚焦，否则进入拾取模式。
   */

  const bootHide = {
    active: false,
    el: null,
    opacity: '',
    opacityPriority: '',
    pointer: '',
    pointerPriority: '',
  };

  /** 自动注入时先整体隐藏页面，等聚焦应用完再显示，避免先闪一下完整页面。 */
  function hideBooting() {
    const el = document.documentElement;
    if (!el) return;
    bootHide.el = el;
    bootHide.opacity = el.style.getPropertyValue('opacity');
    bootHide.opacityPriority = el.style.getPropertyPriority('opacity');
    bootHide.pointer = el.style.getPropertyValue('pointer-events');
    bootHide.pointerPriority = el.style.getPropertyPriority('pointer-events');
    el.style.setProperty('opacity', '0', 'important');
    el.style.setProperty('pointer-events', 'none', 'important');
    bootHide.active = true;
  }

  function revealBooting() {
    if (!bootHide.active) return;
    bootHide.active = false;
    const el = bootHide.el || document.documentElement;
    if (!el) return;
    try {
      if (bootHide.opacity) el.style.setProperty('opacity', bootHide.opacity, bootHide.opacityPriority);
      else el.style.removeProperty('opacity');
      if (bootHide.pointer) el.style.setProperty('pointer-events', bootHide.pointer, bootHide.pointerPriority);
      else el.style.removeProperty('pointer-events');
    } catch (_) {}
  }

  function waitDomReady(timeout) {
    if (document.readyState !== 'loading') return Promise.resolve();
    return new Promise((resolve) => {
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        window.clearTimeout(timer);
        document.removeEventListener('DOMContentLoaded', done);
        resolve();
      };
      const timer = window.setTimeout(done, timeout);
      document.addEventListener('DOMContentLoaded', done, { once: true });
    });
  }

  (async function boot() {
    let manual = false;
    try {
      manual = window.__rfManualBoot === true;
      delete window.__rfManualBoot;
    } catch (_) {}

    if (!isExt) return;

    // 自动注入发生在 document_start：先遮住页面，等焦点应用完再显示。
    if (!manual && document.readyState === 'loading') hideBooting();

    try {
      state.siteRules = await loadApplicableRules();
      if (!state.siteRules.length) {
        if (manual && state.mode === 'idle') startSelecting();
        return;
      }

      await waitDomReady(3000);
      const match = await waitForRule(state.siteRules, manual ? 1500 : 1000);
      if (match && state.mode === 'idle') {
        state.activeRule = match.rule;
        enterFocus(match.el, { auto: true });
        return;
      }
      if (manual && state.mode === 'idle') startSelecting();
    } finally {
      revealBooting();
    }
  })();
})();
