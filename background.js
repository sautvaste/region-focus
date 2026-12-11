/* 区域聚焦 — background service worker
 *
 *  - 点击工具栏图标（或快捷键）时，向当前标签页注入 content.js 并切换拾取/聚焦状态。
 *  - 记住某个页面区域后，申请一次全站可选主机权限，并为该站点注册自动注入的 content script；
 *    之后打开该站点中同一「页面路径类型」的页面会尝试自动聚焦记忆的区域。
 *    首页、帖子页等不同路径类型的页面各自保存一条记忆，互不覆盖（如 / 与 /123456.html）。
 */
'use strict';

const BADGE_ON_TEXT = 'ON';
const BADGE_ON_COLOR = '#2563eb';
const BADGE_ERR_TEXT = '×';
const BADGE_ERR_COLOR = '#dc2626';

const SITES_KEY = 'rf.sites.v2';
// 旧版按站点记忆（全站共用一条），启动时迁移成 scope=null 的兜底规则。
const LEGACY_SITES_KEY = 'rf.sites.v1';
const LEGACY_PAGES_KEY = 'rf.pages.v1';
const SCRIPT_PREFIX = 'rf-auto-';
// 旧项目名（web-hidden）时期的存储键与脚本前缀，首次启动时迁移并清理。
const OLD_SITES_KEY = 'wf.sites.v1';
const OLD_PAGES_KEY = 'wf.pages.v1';
const OLD_SCRIPT_PREFIX = 'wf-auto-';
// 第一次记住时一次性申请所有 http(s) 站点权限，之后不再弹授权框。
const GLOBAL_ORIGINS = ['http://*/*', 'https://*/*'];

/** 吞掉 MV3 Promise 的拒绝，避免 unhandled rejection。 */
function settle(p) {
  if (p && typeof p.catch === 'function') p.catch(() => {});
}

/* ------------------------------------------------------------------ *
 * 存储 / 站点标识
 * ------------------------------------------------------------------ */

/** 只按 协议+主机名 申请权限（match pattern 不支持端口，端口会被忽略）。 */
function originPattern(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${u.protocol}//${u.hostname}/*`;
  } catch (_) {
    return null;
  }
}

function scriptIdFor(pattern) {
  let hash = 2166136261;
  for (let i = 0; i < pattern.length; i++) {
    hash ^= pattern.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return SCRIPT_PREFIX + (hash >>> 0).toString(36);
}

/** 新旧两代自动注入脚本都归本扩展管理，清理时要一并覆盖。 */
function isAutoScriptId(id) {
  return typeof id === 'string' && (id.startsWith(SCRIPT_PREFIX) || id.startsWith(OLD_SCRIPT_PREFIX));
}

/* ------------------------------------------------------------------ *
 * 页面路径类型
 * ------------------------------------------------------------------ */

const MAX_RULES_PER_ORIGIN = 50;

/** 去掉末尾斜杠，首页统一为 "/"。 */
function normalizePathname(pathname) {
  let path = String(pathname || '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return path || '/';
}

/** 把数字 ID / UUID 等易变片段换成占位符，让同类页面共享一条记忆。 */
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

function samplePathFor(url) {
  try {
    return normalizePathname(new URL(url).pathname);
  } catch (_) {
    return '';
  }
}

function ruleIdFor(origin, scope) {
  let hash = 2166136261;
  const key = origin + '|' + (scope || '');
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 'r' + (hash >>> 0).toString(36);
}

function cleanSelectors(cfg) {
  const list = Array.isArray(cfg && cfg.selectors)
    ? cfg.selectors
    : cfg && cfg.selector
      ? [cfg.selector]
      : [];
  return list
    .filter((s) => typeof s === 'string' && s.trim() && s.length <= 1200)
    .slice(0, 3);
}

/** 旧版按站点（全站一条）的配置，迁移成 scope=null 的兜底规则。 */
function legacyRuleFrom(cfg) {
  const selectors = cleanSelectors(cfg);
  if (!selectors.length) return null;
  return {
    id: 'legacy',
    scope: null,
    samplePath: '',
    title: String(cfg.title || '').slice(0, 200),
    selectors,
    tag: String(cfg.tag || '').slice(0, 40),
    label: String(cfg.label || '').slice(0, 120),
    savedAt: Number(cfg.savedAt) || Date.now(),
  };
}

async function getOrigins() {
  const data = await chrome.storage.local.get(SITES_KEY);
  const origins = data && data[SITES_KEY];
  return origins && typeof origins === 'object' && !Array.isArray(origins) ? origins : {};
}

/* ------------------------------------------------------------------ *
 * 自动注入：按站点注册 content script
 * ------------------------------------------------------------------ */

async function ensureAutoScript(pattern) {
  const id = scriptIdFor(pattern);
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
    if (existing && existing.length) {
      if (existing[0].runAt === 'document_start') return true;
      // 早期版本注册在 document_idle，升级为 document_start 以消除首屏闪烁。
      try {
        await chrome.scripting.unregisterContentScripts({ ids: [id] });
      } catch (_) {}
    }
  } catch (_) {}
  try {
    await chrome.scripting.registerContentScripts([
      {
        id,
        matches: [pattern],
        js: ['content.js'],
        runAt: 'document_start',
        allFrames: false,
        persistAcrossSessions: true,
      },
    ]);
    return true;
  } catch (err) {
    console.warn('[区域聚焦] 注册自动注入失败', pattern, err);
    return false;
  }
}

let syncing = null;

/** 旧项目名时期用 wf.* 存储键，这里整体迁到 rf.*，避免升级后规则丢失。 */
async function migrateLegacyKeys() {
  let data;
  try {
    data = await chrome.storage.local.get([
      LEGACY_SITES_KEY,
      LEGACY_PAGES_KEY,
      OLD_SITES_KEY,
      OLD_PAGES_KEY,
    ]);
  } catch (_) {
    return;
  }
  const patch = {};
  const remove = [];
  const sites = data && data[LEGACY_SITES_KEY];
  const oldSites = data && data[OLD_SITES_KEY];
  if ((!sites || !Object.keys(sites).length) && oldSites && typeof oldSites === 'object') {
    patch[LEGACY_SITES_KEY] = oldSites;
    remove.push(OLD_SITES_KEY);
  }
  const pages = data && data[LEGACY_PAGES_KEY];
  const oldPages = data && data[OLD_PAGES_KEY];
  if ((!pages || typeof pages !== 'object') && oldPages && typeof oldPages === 'object') {
    patch[LEGACY_PAGES_KEY] = oldPages;
    remove.push(OLD_PAGES_KEY);
  }
  if (Object.keys(patch).length) {
    try {
      await chrome.storage.local.set(patch);
    } catch (_) {}
  }
  if (remove.length) {
    try {
      await chrome.storage.local.remove(remove);
    } catch (_) {}
  }
}

/**
 * 把旧版「按完整 URL / 按站点」的记忆迁移成新版「按站点 + 页面路径类型」。
 * 旧配置统一变成 scope=null 的兜底规则：任何页面都还能用，但新保存的页面记忆优先。
 */
async function migrateLegacyMemory() {
  let data;
  try {
    data = await chrome.storage.local.get([SITES_KEY, LEGACY_SITES_KEY, LEGACY_PAGES_KEY]);
  } catch (_) {
    return;
  }
  const current = data && data[SITES_KEY];
  if (current && typeof current === 'object') {
    const hasRules = Object.values(current).some(
      (record) => record && Array.isArray(record.rules) && record.rules.length
    );
    if (hasRules) return;
  }

  const pages = data && data[LEGACY_PAGES_KEY];
  const sites = data && data[LEGACY_SITES_KEY];
  const origins = {};

  // 最早按完整 URL 的版本：同一站点只保留 savedAt 最新的一条。
  if (pages && typeof pages === 'object') {
    const latest = new Map();
    for (const cfg of Object.values(pages)) {
      if (!cfg || !cfg.origin) continue;
      const prev = latest.get(cfg.origin);
      if (!prev || (cfg.savedAt || 0) > (prev.savedAt || 0)) latest.set(cfg.origin, cfg);
    }
    for (const [origin, cfg] of latest) {
      const rule = legacyRuleFrom(cfg);
      if (rule) origins[origin] = { origin, rules: [rule] };
    }
  }

  // 上一版按站点的记忆。
  if (sites && typeof sites === 'object') {
    for (const [origin, cfg] of Object.entries(sites)) {
      if (!origin || !cfg || origins[origin]) continue;
      const rule = legacyRuleFrom(cfg);
      if (rule) origins[origin] = { origin, rules: [rule] };
    }
  }

  if (!Object.keys(origins).length) return;
  try {
    await chrome.storage.local.set({ [SITES_KEY]: origins });
    await chrome.storage.local.remove([LEGACY_SITES_KEY, LEGACY_PAGES_KEY]);
  } catch (_) {}
}

async function doSyncAutoScripts() {
  await migrateLegacyKeys();
  await migrateLegacyMemory();

  let origins = {};
  try {
    origins = await getOrigins();
  } catch (_) {
    return;
  }

  const desired = new Map(); // scriptId -> pattern
  for (const [origin, record] of Object.entries(origins)) {
    if (!origin || !record || !Array.isArray(record.rules) || !record.rules.length) continue;
    desired.set(scriptIdFor(origin), origin);
  }

  let existing = [];
  try {
    existing = await chrome.scripting.getRegisteredContentScripts();
  } catch (_) {
    return;
  }
  // 旧前缀的注册项和新前缀同时命中同一站点会重复注入，先统一清掉旧项。
  const legacyIds = existing
    .filter((s) => typeof s.id === 'string' && s.id.startsWith(OLD_SCRIPT_PREFIX))
    .map((s) => s.id);
  if (legacyIds.length) {
    try {
      await chrome.scripting.unregisterContentScripts({ ids: legacyIds });
    } catch (_) {}
  }
  const tracked = existing.filter((s) => typeof s.id === 'string' && s.id.startsWith(SCRIPT_PREFIX));
  const stale = tracked.filter((s) => !desired.has(s.id)).map((s) => s.id);
  if (stale.length) settle(chrome.scripting.unregisterContentScripts({ ids: stale }));

  for (const pattern of desired.values()) {
    try {
      const has = await chrome.permissions.contains({ origins: [pattern] });
      if (!has) continue;
    } catch (_) {
      continue;
    }
    await ensureAutoScript(pattern);
  }
}

function syncAutoScripts() {
  if (!syncing) {
    syncing = doSyncAutoScripts().finally(() => {
      syncing = null;
    });
  }
  return syncing;
}

/* ------------------------------------------------------------------ *
 * 角标
 * ------------------------------------------------------------------ */

function setBadge(tabId, on) {
  settle(chrome.action.setBadgeText({ tabId, text: on ? BADGE_ON_TEXT : '' }));
  if (on) settle(chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_ON_COLOR }));
  settle(
    chrome.action.setTitle({
      tabId,
      title: on ? '区域聚焦：点击退出聚焦' : '区域聚焦：选择页面区域',
    })
  );
}

function flashError(tabId) {
  settle(chrome.action.setBadgeText({ tabId, text: BADGE_ERR_TEXT }));
  settle(chrome.action.setBadgeBackgroundColor({ tabId, color: BADGE_ERR_COLOR }));
  settle(chrome.action.setTitle({ tabId, title: '区域聚焦：当前页面不支持' }));
  setTimeout(() => setBadge(tabId, false), 2000);
}

/* ------------------------------------------------------------------ *
 * 图标点击
 * ------------------------------------------------------------------ */

async function toggleOnTab(tabId) {
  // 已有 content script：直接切换（拾取 / 聚焦 / 退出）。
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'RF_TOGGLE' });
    return;
  } catch (_) {
    /* 还没有 content script，继续注入 */
  }

  try {
    // 标记为手动注入：content.js 启动时据此决定「直接进入拾取」还是仅按记忆自动聚焦。
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      func: () => {
        window.__rfManualBoot = true;
      },
    });
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: ['content.js'],
    });
  } catch (_) {
    // chrome:// 页面、Chrome 应用商店、PDF 查看器等无法注入。
    flashError(tabId);
  }
}

chrome.action.onClicked.addListener((tab) => {
  if (tab && tab.id != null) {
    syncAutoScripts();
    toggleOnTab(tab.id);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-focus') return;
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs && tabs[0];
  if (tab && tab.id != null) toggleOnTab(tab.id);
});

/* ------------------------------------------------------------------ *
 * 页面记忆（同一站点按页面路径类型分别保存，互不覆盖）
 * ------------------------------------------------------------------ */

/** 必须在消息回调的同步阶段调用 permissions.request，用户手势才有效。 */
function handleSavePage(msg, sender, sendResponse) {
  const tab = sender.tab;
  if (!tab || !tab.url) {
    sendResponse({ ok: false, error: 'unsupported' });
    return;
  }
  const pattern = originPattern(tab.url);
  if (!pattern) {
    sendResponse({ ok: false, error: 'unsupported' });
    return;
  }

  let request;
  try {
    // 一次性申请所有 http(s) 站点权限；已授权时不会再弹窗。
    request = chrome.permissions.request({ origins: GLOBAL_ORIGINS });
  } catch (_) {
    sendResponse({ ok: false, error: 'permission' });
    return;
  }

  Promise.resolve(request).then(
    (granted) => {
      if (!granted) {
        sendResponse({ ok: false, granted: false, error: 'denied' });
        return;
      }
      saveSiteConfig(msg, sender, pattern)
        .then((config) => sendResponse({ ok: true, granted: true, config }))
        .catch(() => sendResponse({ ok: false, error: 'storage' }));
    },
    () => sendResponse({ ok: false, error: 'permission' })
  );
}

async function saveSiteConfig(msg, sender, pattern) {
  const tab = sender.tab;
  const url = tab.url || msg.url;
  const scope = pageScopeFor(url);
  if (!scope) throw new Error('bad page');
  const selectors = cleanSelectors(msg);
  if (!selectors.length) throw new Error('bad config');

  const origins = await getOrigins();
  const record = origins[pattern] && Array.isArray(origins[pattern].rules)
    ? origins[pattern]
    : { origin: pattern, rules: [] };
  const rule = {
    id: ruleIdFor(pattern, scope),
    scope,
    samplePath: samplePathFor(url),
    title: String(msg.title || tab.title || '').trim().slice(0, 200),
    selectors,
    tag: String(msg.tag || '').slice(0, 40),
    label: String(msg.label || '').slice(0, 120),
    savedAt: Date.now(),
  };

  // 同一页面路径类型只保留一条：重新框选同一类页面就更新它，不会动其他页面。
  const index = record.rules.findIndex((item) => item && item.scope === scope);
  if (index >= 0) {
    rule.id = record.rules[index].id || rule.id;
    record.rules[index] = rule;
  } else {
    record.rules.push(rule);
  }
  if (record.rules.length > MAX_RULES_PER_ORIGIN) {
    record.rules = record.rules
      .slice()
      .sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0))
      .slice(-MAX_RULES_PER_ORIGIN);
  }
  origins[pattern] = record;
  await chrome.storage.local.set({ [SITES_KEY]: origins });
  await ensureAutoScript(pattern);
  return rule;
}

/** 删除当前页面对应的一条记忆；scope=null 表示旧版全站兜底规则。 */
async function handleForgetSite(sender, scope) {
  const tab = sender.tab;
  if (!tab || !tab.url) return { ok: false, error: 'unsupported' };
  const pattern = originPattern(tab.url);
  if (!pattern) return { ok: false, error: 'unsupported' };

  const origins = await getOrigins();
  const record = origins[pattern];
  if (!record || !Array.isArray(record.rules)) return { ok: true, removed: 0 };
  const target = scope === null || scope === undefined ? null : String(scope);
  const before = record.rules.length;
  record.rules = record.rules.filter((rule) =>
    target === null ? !rule || rule.scope != null : !rule || rule.scope !== target
  );
  const removed = before - record.rules.length;
  if (!removed) return { ok: true, removed: 0 };
  if (!record.rules.length) {
    delete origins[pattern];
    await chrome.storage.local.set({ [SITES_KEY]: origins });
    try {
      await chrome.scripting.unregisterContentScripts({ ids: [scriptIdFor(pattern)] });
    } catch (_) {}
  } else {
    origins[pattern] = record;
    await chrome.storage.local.set({ [SITES_KEY]: origins });
  }
  // 主机授权保留：用户只需授权一次，之后不再弹窗；可在扩展详情页手动收回。
  return { ok: true, removed };
}

async function handleDeleteRule(origin, ruleId) {
  if (typeof origin !== 'string' || !origin) return { ok: false, error: 'bad origin' };
  if (typeof ruleId !== 'string' || !ruleId) return { ok: false, error: 'bad rule' };
  const origins = await getOrigins();
  const record = origins[origin];
  if (!record || !Array.isArray(record.rules)) return { ok: true, removed: 0 };
  const before = record.rules.length;
  record.rules = record.rules.filter((rule) => !rule || rule.id !== ruleId);
  const removed = before - record.rules.length;
  if (!removed) return { ok: true, removed: 0 };
  if (!record.rules.length) {
    delete origins[origin];
    await chrome.storage.local.set({ [SITES_KEY]: origins });
    try {
      await chrome.scripting.unregisterContentScripts({ ids: [scriptIdFor(origin)] });
    } catch (_) {}
  } else {
    origins[origin] = record;
    await chrome.storage.local.set({ [SITES_KEY]: origins });
  }
  return { ok: true, removed };
}

async function handleClearSites() {
  await chrome.storage.local.set({ [SITES_KEY]: {} });
  try {
    await chrome.storage.local.remove([LEGACY_SITES_KEY, LEGACY_PAGES_KEY]);
  } catch (_) {}
  try {
    const list = await chrome.scripting.getRegisteredContentScripts();
    const ids = list
      .filter((s) => isAutoScriptId(s.id))
      .map((s) => s.id);
    if (ids.length) await chrome.scripting.unregisterContentScripts({ ids });
  } catch (_) {}
  return { ok: true };
}

/** 设置页读取：先完成迁移，再返回完整的站点/规则树。 */
async function handleGetSites() {
  await migrateLegacyKeys();
  await migrateLegacyMemory();
  return { ok: true, origins: await getOrigins() };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;
  if (msg.type === 'RF_STATE') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId != null) setBadge(tabId, !!msg.active);
    return;
  }
  if (msg.type === 'RF_SAVE_SITE') {
    handleSavePage(msg, sender, sendResponse);
    return true;
  }
  if (msg.type === 'RF_FORGET_SITE') {
    handleForgetSite(sender, msg.scope)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'RF_DELETE_RULE') {
    handleDeleteRule(msg.origin, msg.ruleId)
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'RF_CLEAR_SITES') {
    handleClearSites()
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'RF_GET_SITES') {
    handleGetSites()
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg.type === 'RF_OPEN_OPTIONS') {
    chrome.runtime
      .openOptionsPage()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
});

/* ------------------------------------------------------------------ *
 * 生命周期
 * ------------------------------------------------------------------ */

chrome.runtime.onInstalled.addListener(() => syncAutoScripts());
chrome.runtime.onStartup.addListener(() => syncAutoScripts());
syncAutoScripts();

chrome.permissions.onRemoved.addListener((removed) => {
  const origins = (removed && removed.origins) || [];
  if (!origins.length) return;
  const globalRevoked =
    origins.includes('http://*/*') ||
    origins.includes('https://*/*') ||
    origins.includes('*://*/*');
  chrome.scripting
    .getRegisteredContentScripts()
    .then((list) => {
      const ids = list
        .filter(
          (s) =>
            isAutoScriptId(s.id) &&
            (globalRevoked || (s.matches || []).some((m) => origins.includes(m)))
        )
        .map((s) => s.id);
      if (ids.length) settle(chrome.scripting.unregisterContentScripts({ ids }));
    })
    .catch(() => {});
});

// 新页面开始加载时旧的聚焦状态已不存在，清掉角标。
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading') setBadge(tabId, false);
});
