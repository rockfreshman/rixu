#!/usr/bin/env node
'use strict';

/*
 * 日序 · 本地服务（零依赖，只监听 127.0.0.1）
 * - 静态页面服务：让浏览器把日序当作本地应用运行在固定地址上
 * - 本机数据镜像 + 自动轮转备份：rixu-data/data.json 与 rixu-data/backups/
 * - 提醒调度：关闭窗口后仍由后端扫描到期提醒，事件排队给页面显示；睡眠/关机后醒来补发
 *
 * 正式分发请使用安装版（desktop/RixuDesktop.cs，功能与这里一致并带托盘通知）；
 * Node 服务是开发/备用入口，通知用 PowerShell 气泡尽力而为。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = __dirname;
const HOST = '127.0.0.1';
const PORT = Number(process.env.RIXU_PORT || 47821);
const PROFILE_DIR = path.resolve(process.env.RIXU_PROFILE_DIR || path.join(ROOT, '.profile'));
const DATA_DIR = path.resolve(process.env.RIXU_DATA_DIR || path.join(ROOT, 'rixu-data'));
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_KEEP = Math.max(3, Math.min(200, Number(process.env.RIXU_BACKUP_KEEP || 30)));
const BACKUP_MIN_INTERVAL_MS = Math.max(0, Number(process.env.RIXU_BACKUP_INTERVAL_MS || 30000));
const STATE_FILE = path.join(DATA_DIR, 'data.json');
const RUNTIME_FILE = path.join(DATA_DIR, 'runtime.json');
const APP_VERSION = '1.0.2';
const ENGINE_ENABLED = process.env.RIXU_DISABLE_REMINDERS !== '1';
const TOAST_ENABLED = process.env.RIXU_NO_TOAST !== '1';
const FAKE_NOW_MS = process.env.RIXU_FAKE_NOW ? Date.parse(process.env.RIXU_FAKE_NOW) : NaN;
const CATCHUP_MS = 24 * 60 * 60 * 1000;
const MAX_BODY = 20 * 1024 * 1024;

let floatHeartbeatAt = 0;
let floatOpening = false;

/* ------------------------------------------------------------------ *
 * 时间、日志
 * ------------------------------------------------------------------ */

const startedAt = new Date().toISOString();
const fakeNowActive = Number.isFinite(FAKE_NOW_MS);

function nowMs() {
  return fakeNowActive ? FAKE_NOW_MS : Date.now();
}
function nowDate() {
  return new Date(nowMs());
}
function iso(ms) {
  return new Date(ms).toISOString();
}
function log(message) {
  try {
    console.log(`[${new Date().toISOString()}] ${message}`);
  } catch (err) { /* ignore */ }
}

/* ------------------------------------------------------------------ *
 * 文件工具
 * ------------------------------------------------------------------ */

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function atomicWrite(file, text) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function stampForName(ms) {
  const d = new Date(ms);
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

function safeReason(reason) {
  return String(reason || 'auto').toLowerCase().replace(/[^a-z-]/g, '').slice(0, 24) || 'auto';
}

/* ------------------------------------------------------------------ *
 * 数据模型
 * ------------------------------------------------------------------ */

const emptyRuntime = () => ({
  version: 1,
  reminders: {},
  events: [],
  nextEventId: 0,
  lastScanAt: null,
  lastWakeAt: null,
});

const store = {
  data: null,
  revision: 0,
  savedAt: null,
  lastHash: '',
};
let runtime = emptyRuntime();
let recoveryNotice = '';
let lastError = '';
let lastBackupMs = 0;
let lastBackupHash = '';
let backupTimer = null;
let lastTickAt = Date.now();

function canonicalDataHash(data) {
  try {
    return crypto.createHash('sha1').update(JSON.stringify({
      tasks: data.tasks, templates: data.templates, reminders: data.reminders, settings: data.settings,
    })).digest('hex');
  } catch (err) {
    return '';
  }
}

function cleanStateForStore(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.tasks)) {
    throw new Error('数据格式不正确：缺少 tasks 数组');
  }
  return {
    app: '日序',
    version: 1,
    tasks: raw.tasks,
    templates: Array.isArray(raw.templates) ? raw.templates : [],
    reminders: Array.isArray(raw.reminders) ? raw.reminders : [],
    settings: raw.settings && typeof raw.settings === 'object' && !Array.isArray(raw.settings) ? raw.settings : {},
  };
}

function countData(data) {
  if (!data) return { tasks: 0, templates: 0, reminders: 0 };
  return {
    tasks: Array.isArray(data.tasks) ? data.tasks.length : 0,
    templates: Array.isArray(data.templates) ? data.templates.length : 0,
    reminders: Array.isArray(data.reminders) ? data.reminders.length : 0,
  };
}

function loadRuntime() {
  try {
    if (!fs.existsSync(RUNTIME_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return;
    runtime = emptyRuntime();
    if (raw.reminders && typeof raw.reminders === 'object' && !Array.isArray(raw.reminders)) runtime.reminders = raw.reminders;
    if (Array.isArray(raw.events)) runtime.events = raw.events.filter((e) => e && typeof e === 'object' && typeof e.id === 'number').slice(-100);
    runtime.nextEventId = Number(raw.nextEventId) || (runtime.events.length ? Math.max(...runtime.events.map((e) => e.id)) : 0);
    runtime.lastScanAt = raw.lastScanAt || null;
    runtime.lastWakeAt = raw.lastWakeAt || null;
  } catch (err) {
    try {
      fs.copyFileSync(RUNTIME_FILE, `${RUNTIME_FILE}.corrupt-${Date.now()}`);
    } catch (e) { /* ignore */ }
    runtime = emptyRuntime();
    log('runtime.json 无法读取，已重置提醒运行状态（不影响任务数据）');
  }
}

function saveRuntime() {
  try {
    atomicWrite(RUNTIME_FILE, JSON.stringify(runtime));
  } catch (err) {
    lastError = `保存提醒运行状态失败：${err.message}`;
    log(lastError);
  }
}

/* ------------------------------------------------------------------ *
 * 自动轮转备份
 * ------------------------------------------------------------------ */

function listBackupNames() {
  try {
    return fs.readdirSync(BACKUP_DIR)
      .filter((name) => /^rixu-\d{8}-\d{6}-\d{3}-[a-z-]+\d*\.json$/.test(name))
      .sort();
  } catch (err) {
    return [];
  }
}

function readBackupFile(name) {
  return JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, name), 'utf8'));
}

function describeBackup(name) {
  const stat = fs.statSync(path.join(BACKUP_DIR, name));
  const info = { name, size: stat.size, mtime: stat.mtime.toISOString(), savedAt: null, reason: '', tasks: 0, templates: 0, reminders: 0, valid: false };
  try {
    const data = readBackupFile(name);
    if (!data || typeof data !== 'object' || !Array.isArray(data.tasks)) return info;
    const c = countData(data);
    info.valid = true;
    info.tasks = c.tasks;
    info.templates = c.templates;
    info.reminders = c.reminders;
    info.savedAt = typeof data.savedAt === 'string' ? data.savedAt : stat.mtime.toISOString();
    info.reason = typeof data.backupReason === 'string' ? data.backupReason : '';
    return info;
  } catch (err) {
    return info;
  }
}

function listBackups() {
  return listBackupNames().map(describeBackup).sort((a, b) => b.name.localeCompare(a.name));
}

function latestValidBackup() {
  const names = listBackupNames().reverse();
  for (const name of names) {
    try {
      const info = describeBackup(name);
      if (info.valid) return { name, info, data: readBackupFile(name) };
    } catch (err) { /* try older */ }
  }
  return null;
}

function pruneBackups() {
  let names = listBackupNames();
  while (names.length > BACKUP_KEEP) {
    const oldest = names.shift();
    try { fs.unlinkSync(path.join(BACKUP_DIR, oldest)); } catch (err) { /* ignore */ }
  }
}

function createBackup(reason) {
  if (!store.data) return null;
  ensureDir(BACKUP_DIR);
  let name = `rixu-${stampForName(nowMs())}-${safeReason(reason)}.json`;
  let n = 1;
  while (fs.existsSync(path.join(BACKUP_DIR, name))) {
    n += 1;
    name = `rixu-${stampForName(nowMs())}-${safeReason(reason)}${n}.json`;
  }
  const payload = Object.assign({}, store.data, {
    backupReason: safeReason(reason),
    savedAt: store.savedAt || iso(nowMs()),
    revision: store.revision,
  });
  atomicWrite(path.join(BACKUP_DIR, name), JSON.stringify(payload, null, 2));
  lastBackupMs = Date.now();
  lastBackupHash = canonicalDataHash(store.data);
  pruneBackups();
  log(`备份已写入 ${name}`);
  return name;
}

function maybeBackup(reason) {
  if (!store.data) return null;
  const hash = canonicalDataHash(store.data);
  if (reason !== 'manual' && hash === lastBackupHash) return null;
  if (reason !== 'auto') return createBackup(reason);
  const wait = BACKUP_MIN_INTERVAL_MS - (Date.now() - lastBackupMs);
  if (wait <= 0) return createBackup('auto');
  if (backupTimer) clearTimeout(backupTimer);
  backupTimer = setTimeout(() => {
    backupTimer = null;
    if (!store.data) return;
    if (canonicalDataHash(store.data) === lastBackupHash) return;
    try { createBackup('auto'); } catch (err) { lastError = `自动备份失败：${err.message}`; log(lastError); }
  }, wait + 30);
  if (backupTimer.unref) backupTimer.unref();
  return null;
}

function loadStore() {
  ensureDir(DATA_DIR);
  ensureDir(BACKUP_DIR);
  loadRuntime();
  const names = listBackupNames();
  if (names.length) {
    try {
      const latest = readBackupFile(names[names.length - 1]);
      lastBackupHash = canonicalDataHash(latest);
    } catch (err) { /* ignore */ }
  }
  if (fs.existsSync(STATE_FILE)) {
    let rawText = '';
    try {
      rawText = fs.readFileSync(STATE_FILE, 'utf8');
      const raw = JSON.parse(rawText);
      const data = cleanStateForStore(raw);
      store.data = data;
      store.revision = Number(raw.revision) || 0;
      store.savedAt = typeof raw.savedAt === 'string' ? raw.savedAt : null;
      store.lastHash = canonicalDataHash(data);
    } catch (err) {
      try { fs.renameSync(STATE_FILE, `${STATE_FILE}.corrupt-${Date.now()}.json`); } catch (e) { /* ignore */ }
      const rescued = restoreFromBackupData('数据文件损坏，已自动从本机最新备份恢复');
      if (!rescued) recoveryNotice = '本机数据文件读取失败，且没有可用备份；可以从浏览器本地存储继续使用。';
    }
  } else if (names.length) {
    restoreFromBackupData('本机数据文件缺失，已用最新自动备份恢复');
  }
  if (store.data) {
    // 启动时如果当前内容还没有对应的备份，尽快留一份
    if (canonicalDataHash(store.data) !== lastBackupHash) {
      try { createBackup('startup'); } catch (err) { lastError = `启动备份失败：${err.message}`; log(lastError); }
    }
  }
  runtime.lastScanAt = runtime.lastScanAt || null;
}

function restoreFromBackupData(notice) {
  const found = latestValidBackup();
  if (!found) return false;
  try {
    const data = cleanStateForStore(found.data);
    store.data = data;
    store.revision = Number(found.data.revision) || store.revision;
    store.savedAt = typeof found.data.savedAt === 'string' ? found.data.savedAt : iso(nowMs());
    store.lastHash = canonicalDataHash(data);
    atomicWrite(STATE_FILE, JSON.stringify(Object.assign({}, data, { savedAt: store.savedAt, revision: store.revision })));
    lastBackupHash = canonicalDataHash(data);
    recoveryNotice = `${notice}：${found.name}`;
    log(recoveryNotice);
    return true;
  } catch (err) {
    log(`从备份恢复失败：${err.message}`);
    return false;
  }
}

/* ------------------------------------------------------------------ *
 * 提醒调度
 * ------------------------------------------------------------------ */

function taskDueMs(t) {
  if (!t || typeof t.date !== 'string' || typeof t.time !== 'string') return NaN;
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t.date);
  const tm = /^(\d{2}):(\d{2})$/.exec(t.time);
  if (!dm || !tm) return NaN;
  const d = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2]), 0, 0);
  return d.getTime();
}

function eventActionable(event) {
  const ent = runtime.reminders[event.key];
  return !!(ent && ent.firedAt === event.firedAt && !ent.doneAt && !ent.dismissedAt && !ent.snoozedUntil);
}

function nextReminderAt() {
  if (!store.data || !Array.isArray(store.data.tasks) || (store.data.settings && store.data.settings.reminders === false)) return null;
  const now = nowMs();
  let next = null;
  for (const t of store.data.tasks) {
    if (!t || t.done || !t.remind || !t.time || !t.date) continue;
    const due = taskDueMs(t);
    if (!Number.isFinite(due)) continue;
    const key = `${t.id}|${t.date}|${t.time}`;
    const ent = runtime.reminders[key];
    if (ent && (ent.expiredAt || ent.dismissedAt || ent.doneAt)) continue;
    let at = due;
    if (ent && ent.snoozedUntil) at = Date.parse(ent.snoozedUntil);
    else if (ent && ent.firedAt) continue;
    if (at < now) at = now;
    if (next === null || at < next) next = at;
    const _ = key;
  }
  return next === null ? null : iso(next);
}

function notifyNative(event) {
  if (!TOAST_ENABLED || process.platform !== 'win32') return;
  try {
    const script = path.join(ROOT, 'notify-toast.ps1');
    if (!fs.existsSync(script)) return;
    const title = event.kind === 'catchup' ? '日序 · 到点提醒（补发）' : '日序 · 到点提醒';
    const bodyLines = [`${event.time}  ${event.title}`];
    if (event.note) bodyLines.push(String(event.note).split('\n')[0].slice(0, 80));
    if (event.kind === 'catchup') bodyLines.push('原定时间已过，恢复后补发；打开日序可完成或稍后提醒。');
    if (event.kind === 'snooze') bodyLines.push('这是你稍后提醒的事项。');
    const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');
    const child = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden',
      '-File', script, '-TitleB64', b64(title), '-BodyB64', b64(bodyLines.join('\n')),
    ], { windowsHide: true, detached: true, stdio: 'ignore' });
    child.on('error', () => { /* ignore */ });
    child.unref();
  } catch (err) { /* 通知失败不影响事件队列 */ }
}

function scanReminders() {
  if (!ENGINE_ENABLED) return false;
  const data = store.data;
  if (!data || !Array.isArray(data.tasks)) return false;
  if (data.settings && data.settings.reminders === false) return false;
  const catchUpEnabled = !(data.settings && data.settings.catchUp === false);
  const now = nowMs();
  let changed = false;
  const fired = [];
  for (const t of data.tasks) {
    if (!t || typeof t !== 'object' || t.done || !t.remind || !t.time || !t.date) continue;
    const due = taskDueMs(t);
    if (!Number.isFinite(due) || now < due) continue;
    const key = `${t.id}|${t.date}|${t.time}`;
    let ent = runtime.reminders[key];
    // 安排本身是在到点之后才新建的（例如 16:20 补记一条 15:00 的安排、导入过期计划）：
    // 不当作“错过的提醒”追着补发；只对到点前就存在、后来错过的安排补检。
    const createdMs = Date.parse(t.createdAt || '');
    const addedLate = Number.isFinite(createdMs) && createdMs > due + 60000;
    if (!ent) {
      // 旧版页面已经提醒过的任务（remindedAt）不重复轰炸
      if (typeof t.remindedAt === 'string' && t.remindedAt) {
        runtime.reminders[key] = { firedAt: t.remindedAt, inherited: true };
        changed = true;
        continue;
      }
      if (now - due > CATCHUP_MS) {
        runtime.reminders[key] = { expiredAt: iso(now) };
        changed = true;
        continue;
      }
      if (now - due > 60000 && (!catchUpEnabled || addedLate)) {
        runtime.reminders[key] = { expiredAt: iso(now) };
        changed = true;
        continue;
      }
      ent = runtime.reminders[key] = {};
    }
    if (ent.doneAt || ent.dismissedAt) continue;
    if (ent.snoozedUntil) {
      if (now < Date.parse(ent.snoozedUntil)) continue;
    } else if (ent.firedAt) continue;
    if (!ent.snoozedUntil && now - due > CATCHUP_MS) {
      ent.expiredAt = iso(now);
      changed = true;
      continue;
    }
    if (!ent.snoozedUntil && now - due > 60000 && (!catchUpEnabled || addedLate)) {
      ent.expiredAt = iso(now);
      changed = true;
      continue;
    }
    const lateMs = Math.max(0, now - due);
    const kind = ent.snoozedUntil ? 'snooze' : (lateMs > 60000 ? 'catchup' : 'due');
    delete ent.snoozedUntil;
    ent.firedAt = iso(now);
    ent.kind = kind;
    const event = {
      id: ++runtime.nextEventId,
      key,
      taskId: t.id,
      title: typeof t.title === 'string' ? t.title : '',
      time: t.time,
      endTime: typeof t.endTime === 'string' ? t.endTime : '',
      date: t.date,
      note: typeof t.note === 'string' ? t.note : '',
      priority: t.priority || 0,
      dueAt: iso(due),
      firedAt: ent.firedAt,
      lateMinutes: Math.max(0, Math.round(lateMs / 60000)),
      kind,
    };
    runtime.events.push(event);
    if (runtime.events.length > 100) runtime.events = runtime.events.slice(-100);
    fired.push(event);
    changed = true;
  }
  runtime.lastScanAt = iso(now);
  if (changed) {
    saveRuntime();
    for (const ev of fired) notifyNative(ev);
  }
  return fired.length > 0;
}

function applyReminderAction(body) {
  const key = String(body && body.key || '');
  const action = String(body && body.action || '');
  if (!key) return { status: 400, payload: { ok: false, error: '缺少 key' } };
  const ent = runtime.reminders[key];
  if (!ent) return { status: 404, payload: { ok: false, error: '没有找到这条提醒的运行状态' } };
  const now = iso(nowMs());
  if (action === 'snooze') {
    const minutes = Math.max(1, Math.min(1440, Number(body.minutes) || 10));
    ent.snoozedUntil = iso(nowMs() + minutes * 60000);
    ent.snoozeMinutes = minutes;
    delete ent.dismissedAt;
    delete ent.doneAt;
  } else if (action === 'dismiss') {
    ent.dismissedAt = now;
    delete ent.snoozedUntil;
  } else if (action === 'done') {
    ent.doneAt = now;
    ent.dismissedAt = now;
    delete ent.snoozedUntil;
  } else {
    return { status: 400, payload: { ok: false, error: '未知 action' } };
  }
  saveRuntime();
  scanReminders();
  return { status: 200, payload: { ok: true, key, action, state: ent } };
}

/* ------------------------------------------------------------------ *
 * HTTP 小工具
 * ------------------------------------------------------------------ */

function jsonReply(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new Error('请求内容太大'));
        try { req.destroy(); } catch (err) { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (err) => { if (!done) { done = true; reject(err); } });
  });
}

function allowedLocalRequest(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (host && host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return false;
  const origin = req.headers.origin;
  if (origin) {
    const o = String(origin).toLowerCase();
    if (o !== `http://127.0.0.1:${PORT}` && o !== `http://localhost:${PORT}`) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * API：/__api/*
 * ------------------------------------------------------------------ */

async function handleApi(req, res, pathname, url) {
  if (!allowedLocalRequest(req)) {
    jsonReply(res, 403, { ok: false, error: '只接受来自本机日序页面的请求' });
    return;
  }
  const method = req.method;
  if (method === 'OPTIONS') { res.writeHead(405, { 'Content-Type': 'text/plain' }); res.end(); return; }

  // GET ------------------------------------------------------------
  if (method === 'GET' || method === 'HEAD') {
    if (pathname === '/__api/health') {
      jsonReply(res, 200, {
        ok: true, app: '日序', backend: 'node', version: APP_VERSION,
        dataDir: DATA_DIR, backupDir: BACKUP_DIR, keepBackups: BACKUP_KEEP,
        autoStart: false, canAutoStart: false, canSystemNotify: true,
        engineEnabled: ENGINE_ENABLED,
        startedAt, now: iso(nowMs()), lastRevision: store.revision, hasData: !!store.data,
        recoveryNotice, lastError, nextReminderAt: nextReminderAt(),
        lastEventId: runtime.nextEventId, testClock: fakeNowActive,
      });
      return;
    }
    if (pathname === '/__api/state') {
      jsonReply(res, 200, {
        ok: true, exists: !!store.data, revision: store.revision, savedAt: store.savedAt, data: store.data,
      });
      return;
    }
    if (pathname === '/__api/backups') {
      jsonReply(res, 200, { ok: true, keep: BACKUP_KEEP, dir: BACKUP_DIR, backups: listBackups() });
      return;
    }
    if (pathname === '/__api/backups/item') {
      const name = url.searchParams.get('name') || '';
      if (!/^rixu-\d{8}-\d{6}-\d{3}-[a-z-]+\d*\.json$/.test(name)) {
        jsonReply(res, 400, { ok: false, error: '备份文件名不正确' });
        return;
      }
      try {
        const text = fs.readFileSync(path.join(BACKUP_DIR, name), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(text);
      } catch (err) {
        jsonReply(res, 404, { ok: false, error: '备份不存在或已轮转删除' });
      }
      return;
    }
    if (pathname === '/__api/reminder-events') {
      const after = Number(url.searchParams.get('after') || 0) || 0;
      const events = runtime.events
        .filter((e) => e.id > after)
        .map((e) => Object.assign({}, e, { actionable: eventActionable(e) }));
      jsonReply(res, 200, {
        ok: true, now: iso(nowMs()), lastEventId: runtime.nextEventId, events,
        nextReminderAt: nextReminderAt(), pending: events.filter((e) => e.actionable).length,
      });
      return;
    }
    jsonReply(res, 404, { ok: false, error: '未知 API' });
    return;
  }

  // POST -----------------------------------------------------------
  if (method !== 'POST') { jsonReply(res, 405, { ok: false, error: 'Method Not Allowed' }); return; }
  let body = null;
  try {
    const text = await readBody(req, MAX_BODY);
    body = text ? JSON.parse(text) : {};
  } catch (err) {
    jsonReply(res, 400, { ok: false, error: '请求内容不是有效的 JSON' });
    return;
  }

  if (pathname === '/__api/state') {
    try {
      const data = cleanStateForStore(body);
      const hash = canonicalDataHash(data);
      const changed = !store.data || hash !== store.lastHash;
      store.data = data;
      store.lastHash = hash;
      store.revision = (store.revision || 0) + 1;
      store.savedAt = iso(nowMs());
      try {
        atomicWrite(STATE_FILE, JSON.stringify(Object.assign({}, data, { savedAt: store.savedAt, revision: store.revision })));
      } catch (err) {
        lastError = `写入本机数据镜像失败：${err.message}`;
        jsonReply(res, 500, { ok: false, error: lastError });
        return;
      }
      lastError = '';
      let backup = null;
      if (changed) {
        try { backup = maybeBackup('auto'); } catch (err) { lastError = `自动备份失败：${err.message}`; log(lastError); }
      }
      scanReminders();
      jsonReply(res, 200, {
        ok: true, revision: store.revision, savedAt: store.savedAt, changed, backup,
        nextReminderAt: nextReminderAt(), lastEventId: runtime.nextEventId,
      });
    } catch (err) {
      jsonReply(res, 400, { ok: false, error: err.message || '数据格式不正确' });
    }
    return;
  }

  if (pathname === '/__api/backups/create') {
    if (!store.data) { jsonReply(res, 409, { ok: false, error: '还没有可备份的数据' }); return; }
    try {
      const reason = body && body.reason === 'pre-restore' ? 'pre-restore' : 'manual';
      const name = createBackup(reason);
      jsonReply(res, 200, { ok: true, name, backups: listBackups(), keep: BACKUP_KEEP, dir: BACKUP_DIR });
    } catch (err) {
      jsonReply(res, 500, { ok: false, error: `备份失败：${err.message}` });
    }
    return;
  }

  if (pathname === '/__api/backups/open') {
    try {
      ensureDir(BACKUP_DIR);
      if (process.platform === 'win32') {
        const child = spawn('explorer.exe', [BACKUP_DIR], { detached: true, stdio: 'ignore' });
        child.on('error', () => {});
        child.unref();
        jsonReply(res, 200, { ok: true });
      } else {
        jsonReply(res, 200, { ok: false, error: '只有 Windows 桌面版可以直接打开文件夹' });
      }
    } catch (err) {
      jsonReply(res, 500, { ok: false, error: '打开文件夹失败' });
    }
    return;
  }

  if (pathname === '/__api/reminders/action') {
    const result = applyReminderAction(body);
    jsonReply(res, result.status, result.payload);
    return;
  }

  if (pathname === '/__api/autostart') {
    jsonReply(res, 200, { ok: false, canAutoStart: false, enabled: false, error: '开机自启由安装版的托盘程序提供；当前 Node 服务模式不支持。' });
    return;
  }

  jsonReply(res, 404, { ok: false, error: '未知 API' });
}

/* ------------------------------------------------------------------ *
 * 悬浮窗辅助（既有功能）
 * ------------------------------------------------------------------ */

function runFloatHelper(action, timeoutMs) {
  return new Promise((resolve) => {
    const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    let child;
    try {
      child = spawn(psExe, [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(ROOT, 'float-top.ps1'),
        '-Action', action,
        '-Title', '日序 · 今日悬浮窗',
        '-MainTitle', '日序 · 每日安排备忘录',
        '-Width', '500', '-Height', '360', '-Margin', '24',
      ], { windowsHide: true, stdio: 'ignore' });
    } catch (err) { resolve(-1); return; }
    let done = false;
    const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve(code); } };
    const timer = setTimeout(() => { try { child.kill(); } catch (err) { /* ignore */ } finish(-1); }, timeoutMs);
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code));
  });
}

function findBrowserExe() {
  const env = process.env;
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || '';
  const candidates = [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  return candidates.find((item) => fs.existsSync(item)) || null;
}

function launchFloatWindow() {
  const browser = findBrowserExe();
  if (!browser) return false;
  const args = [
    `--app=http://127.0.0.1:${PORT}/float.html`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run', '--no-default-browser-check',
    '--window-size=500,360',
    '--disable-features=msEdgeFirstRunExperience,msEdgeSidebarV2',
    '--disable-background-networking',
  ];
  try {
    const child = spawn(browser, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch (err) { return false; }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, `http://${HOST}:${PORT}`);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  if (pathname === '/__ping') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end('rixu-ok');
    return;
  }
  if (pathname.startsWith('/__api/')) {
    handleApi(req, res, pathname, url).catch((err) => {
      lastError = err && err.message ? err.message : String(err);
      log(`API 错误：${lastError}`);
      try { jsonReply(res, 500, { ok: false, error: '本地服务内部错误' }); } catch (e) { /* ignore */ }
    });
    return;
  }
  // 今日悬浮窗
  if (pathname.startsWith('/__float/')) {
    if (pathname === '/__float/status') {
      if (req.method !== 'GET' && req.method !== 'HEAD') { jsonReply(res, 405, { ok: false }); return; }
      jsonReply(res, 200, { ok: true, open: floatHeartbeatAt > 0 && Date.now() - floatHeartbeatAt < 8000 });
      return;
    }
    if (req.method !== 'POST') { jsonReply(res, 405, { ok: false }); return; }
    if (pathname === '/__float/heartbeat') {
      floatHeartbeatAt = Date.now();
      jsonReply(res, 200, { ok: true });
      return;
    }
    if (pathname === '/__float/closed') {
      floatHeartbeatAt = 0;
      jsonReply(res, 200, { ok: true });
      return;
    }
    if (pathname === '/__float/close') {
      runFloatHelper('close', 3500).then((code) => { floatHeartbeatAt = 0; jsonReply(res, 200, { ok: code === 0 }); });
      return;
    }
    if (pathname === '/__float/focus-main') {
      runFloatHelper('focusmain', 3500).then((code) => jsonReply(res, 200, { ok: code === 0 }));
      return;
    }
    if (pathname === '/__float/open') {
      if (floatOpening) { jsonReply(res, 200, { ok: true, pending: true }); return; }
      floatOpening = true;
      (async () => {
        let existing = false;
        let code = await runFloatHelper('focus', 1500);
        if (code !== 0) {
          if (!launchFloatWindow()) {
            jsonReply(res, 200, { ok: false, error: '没有找到 Edge 或 Chrome 浏览器' });
            return;
          }
          code = await runFloatHelper('place', 9500);
        } else {
          existing = true;
        }
        if (code === 0) {
          floatHeartbeatAt = Date.now();
          jsonReply(res, 200, { ok: true, existing });
        } else {
          jsonReply(res, 200, { ok: false, error: '悬浮窗没有出现，请确认浏览器窗口可以正常弹出' });
        }
      })().catch(() => {
        try { jsonReply(res, 200, { ok: false, error: '打开悬浮窗失败' }); } catch (err) { /* ignore */ }
      }).finally(() => { floatOpening = false; });
      return;
    }
    jsonReply(res, 404, { ok: false });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  if (pathname === '/') pathname = '/index.html';

  // 不提供任何隐藏文件 / 隐藏目录（例如浏览器配置目录 .profile）
  const segments = pathname.split('/').filter(Boolean);
  if (segments.some((seg) => seg.startsWith('.'))) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  const filePath = path.normalize(path.join(ROOT, pathname));
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  // 数据和备份目录不能被当作静态文件下载
  if (isInside(DATA_DIR, filePath)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  if (!MIME[ext]) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[ext],
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(filePath).on('error', () => res.destroy()).pipe(res);
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用`);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
});

function startEngineLoop() {
  if (!ENGINE_ENABLED) return;
  const timer = setInterval(() => {
    const tick = Date.now();
    if (tick - lastTickAt > 15000) {
      runtime.lastWakeAt = iso(nowMs());
      log(`检测到时间跳变（约 ${Math.round((tick - lastTickAt) / 1000)} 秒），执行唤醒补检`);
      saveRuntime();
    }
    lastTickAt = tick;
    try { scanReminders(); } catch (err) { lastError = `提醒扫描失败：${err.message}`; log(lastError); }
  }, 1000);
  timer.unref();
}

if (require.main === module) {
  loadStore();
  log(`数据目录 ${DATA_DIR}`);
  if (recoveryNotice) log(recoveryNotice);
  server.listen(PORT, HOST, () => {
    console.log(`日序已启动: http://${HOST}:${PORT}/`);
    startEngineLoop();
    try { scanReminders(); } catch (err) { lastError = `启动提醒扫描失败：${err.message}`; log(lastError); }
  });
}

module.exports = { server, loadStore, scanReminders, createBackup, listBackups, runtime, store };
