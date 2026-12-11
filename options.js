/* 区域聚焦 — 设置页：展示并管理按页面路径类型保存的记忆。 */
'use strict';

const SITES_KEY = 'rf.sites.v2';
const LEGACY_SITES_KEY = 'rf.sites.v1';
const $ = (id) => document.getElementById(id);

let loadToken = 0;
let toastTimer = 0;

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function send(msg) {
  return new Promise((resolve) => {
    try {
      const p = chrome.runtime.sendMessage(msg);
      if (p && typeof p.then === 'function') p.then(resolve).catch(() => resolve(null));
      else resolve(null);
    } catch (_) {
      resolve(null);
    }
  });
}

function parsePattern(pattern) {
  try {
    const url = new URL(String(pattern).replace(/\/\*$/, '/'));
    return {
      origin: url.origin,
      host: url.host,
      scheme: url.protocol.replace(':', ''),
    };
  } catch (_) {
    return { origin: String(pattern), host: String(pattern), scheme: '' };
  }
}

function formatTime(ts) {
  if (!ts) return '未知';
  try {
    return new Date(ts).toLocaleString('zh-CN', { hour12: false });
  } catch (_) {
    return '未知';
  }
}

function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  el.classList.add('show');
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.classList.remove('show');
    window.setTimeout(() => {
      if (!el.classList.contains('show')) el.hidden = true;
    }, 200);
  }, 2200);
}

/* ------------------------------------------------------------------ *
 * 数据
 * ------------------------------------------------------------------ */

/** 优先让 service worker 完成旧数据迁移后返回；失败时退回直接读 storage。 */
async function readOrigins() {
  const res = await send({ type: 'RF_GET_SITES' });
  if (res && res.ok && res.origins && typeof res.origins === 'object') return res.origins;

  const data = await chrome.storage.local.get(SITES_KEY);
  const origins = data && data[SITES_KEY];
  if (origins && typeof origins === 'object' && Object.keys(origins).length) return origins;

  const legacyData = await chrome.storage.local.get(LEGACY_SITES_KEY);
  const sites = legacyData && legacyData[LEGACY_SITES_KEY];
  const converted = {};
  if (sites && typeof sites === 'object') {
    for (const [pattern, cfg] of Object.entries(sites)) {
      if (!cfg) continue;
      const selectors = Array.isArray(cfg.selectors) ? cfg.selectors : cfg.selector ? [cfg.selector] : [];
      if (!selectors.length) continue;
      converted[pattern] = {
        origin: pattern,
        rules: [
          {
            id: 'legacy',
            scope: null,
            selectors,
            tag: cfg.tag,
            label: cfg.label,
            title: cfg.title,
            savedAt: cfg.savedAt,
          },
        ],
      };
    }
  }
  return converted;
}

async function readRegistrations() {
  const registered = new Set();
  try {
    const list = await chrome.scripting.getRegisteredContentScripts();
    for (const script of list) {
      if (!script || typeof script.id !== 'string') continue;
      // 兼容旧项目名时期注册的 wf-auto-*，迁移完成前也能正确显示。
      if (!script.id.startsWith('rf-auto-') && !script.id.startsWith('wf-auto-')) continue;
      for (const match of script.matches || []) registered.add(match);
    }
  } catch (_) {}
  return registered;
}

async function readGlobalPermission() {
  try {
    const [http, https] = await Promise.all([
      chrome.permissions.contains({ origins: ['http://*/*'] }),
      chrome.permissions.contains({ origins: ['https://*/*'] }),
    ]);
    if (http && https) return 'all';
    if (http || https) return 'partial';
    return 'none';
  } catch (_) {
    return 'none';
  }
}

function collectEntries(origins) {
  const entries = [];
  for (const [pattern, record] of Object.entries(origins || {})) {
    const rules = record && Array.isArray(record.rules) ? record.rules : [];
    for (const rule of rules) {
      if (!rule || !Array.isArray(rule.selectors) || !rule.selectors.length) continue;
      entries.push({ pattern, rule });
    }
  }
  entries.sort((a, b) => (b.rule.savedAt || 0) - (a.rule.savedAt || 0));
  return entries;
}

async function load() {
  const token = ++loadToken;
  let origins = {};
  let registered = new Set();
  let global = 'none';
  try {
    [origins, registered, global] = await Promise.all([
      readOrigins(),
      readRegistrations(),
      readGlobalPermission(),
    ]);
  } catch (err) {
    console.error('[区域聚焦] 读取规则失败', err);
    toast('读取规则失败，请刷新重试');
    return;
  }
  if (token !== loadToken) return;

  const entries = collectEntries(origins);

  const permissions = new Map();
  await Promise.all(
    entries.map(async ({ pattern }) => {
      if (permissions.has(pattern)) return;
      try {
        permissions.set(pattern, await chrome.permissions.contains({ origins: [pattern] }));
      } catch (_) {
        permissions.set(pattern, false);
      }
    })
  );
  if (token !== loadToken) return;

  render(entries, registered, permissions, global);
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

function makeText(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  el.textContent = text;
  return el;
}

function scopeText(rule) {
  return rule && rule.scope ? rule.scope : '整个站点（旧版规则）';
}

function renderRule(entry, registered, permissions) {
  const { pattern, rule } = entry;
  const info = parsePattern(pattern);
  const permitted = !!permissions.get(pattern);
  const auto = registered.has(pattern) && permitted;

  const card = document.createElement('article');
  card.className = 'rule';
  card.dataset.rule = pattern + '::' + rule.id;
  card.dataset.origin = pattern;
  card.dataset.ruleId = rule.id;
  card.dataset.scope = rule.scope || '';

  const main = document.createElement('div');
  main.className = 'rule-main';

  const head = document.createElement('div');
  head.className = 'rule-head';
  head.appendChild(makeText('h3', 'rule-host', info.host));
  if (info.scheme) head.appendChild(makeText('span', 'rule-scheme', info.scheme.toUpperCase()));

  const status = document.createElement('span');
  status.dataset.status = '';
  status.className = 'status ' + (auto ? 'ok' : permitted ? 'warn' : 'bad');
  status.textContent = auto ? '自动应用已启用' : permitted ? '未注册自动注入' : '缺少站点授权';
  head.appendChild(status);
  main.appendChild(head);

  const meta = document.createElement('div');
  meta.className = 'rule-meta';
  const label = makeText('span', '', '区域：');
  label.appendChild(makeText('b', '', rule.label || '未命名'));
  meta.appendChild(label);
  meta.appendChild(makeText('span', '', '更新于 ' + formatTime(rule.savedAt)));
  meta.appendChild(makeText('span', '', pattern));
  main.appendChild(meta);

  const scopeRow = document.createElement('div');
  scopeRow.className = 'rule-selector';
  scopeRow.appendChild(makeText('span', '', '页面路径'));
  const scopeCode = makeText('code', '', scopeText(rule));
  scopeCode.title = rule.samplePath ? '保存时页面：' + rule.samplePath : '旧版按站点记忆，对所有页面生效';
  scopeRow.appendChild(scopeCode);
  main.appendChild(scopeRow);

  const selectorRow = document.createElement('div');
  selectorRow.className = 'rule-selector';
  selectorRow.appendChild(makeText('span', '', '选择器'));
  const code = makeText('code', '', rule.selectors[0] || '');
  code.title = rule.selectors.join('\n');
  selectorRow.appendChild(code);
  main.appendChild(selectorRow);

  const actions = document.createElement('div');
  actions.className = 'rule-actions';
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'btn danger small';
  del.dataset.delete = '';
  del.textContent = '删除';
  actions.appendChild(del);

  card.appendChild(main);
  card.appendChild(actions);
  return card;
}

function render(entries, registered, permissions, global) {
  $('count').textContent = String(entries.length);

  const autoCount = entries.filter(
    ({ pattern }) => registered.has(pattern) && permissions.get(pattern)
  ).length;
  $('autoCount').textContent = String(autoCount);

  const permEl = $('permState');
  permEl.classList.toggle('warn', global !== 'all');
  permEl.textContent =
    global === 'all' ? '已授权全部站点' : global === 'partial' ? '部分授权' : '未授权';

  const list = $('rules');
  list.textContent = '';
  for (const entry of entries) {
    list.appendChild(renderRule(entry, registered, permissions));
  }

  $('empty').hidden = entries.length > 0;
  $('clear').disabled = entries.length === 0;
}

/* ------------------------------------------------------------------ *
 * 交互
 * ------------------------------------------------------------------ */

async function deleteRule(origin, ruleId, rule) {
  const info = parsePattern(origin);
  const scope = scopeText(rule);
  if (!window.confirm(`删除 ${info.host} 的这条记忆（${scope}）？该页面类型将不再自动应用。`)) return;
  const res = await send({ type: 'RF_DELETE_RULE', origin, ruleId });
  if (res && res.ok) {
    toast('已删除这条记忆');
    await load();
  } else {
    toast('删除失败，请稍后重试');
  }
}

async function clearAll() {
  if (!window.confirm('清空全部页面记忆？所有站点都不会再自动应用。')) return;
  const res = await send({ type: 'RF_CLEAR_SITES' });
  if (res && res.ok) {
    toast('已清空全部记忆');
    await load();
  } else {
    toast('清空失败，请稍后重试');
  }
}

$('rules').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-delete]');
  if (!btn) return;
  const card = btn.closest('[data-rule]');
  if (!card) return;
  deleteRule(card.dataset.origin, card.dataset.ruleId, { scope: card.dataset.scope || null });
});

$('clear').addEventListener('click', clearAll);
$('refresh').addEventListener('click', () => load());

let refreshTimer = 0;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes) return;
  if (!changes[SITES_KEY] && !changes[LEGACY_SITES_KEY]) return;
  window.clearTimeout(refreshTimer);
  refreshTimer = window.setTimeout(() => load(), 120);
});

load();
