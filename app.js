/* 日序 · 每日安排备忘录 — 应用逻辑（无外部依赖，数据保存在本机 localStorage） */
(function () {
  'use strict';

  const P = window.RixuParser;
  if (!P) {
    console.error('RixuParser 未加载');
    return;
  }

  const STORE_KEY = 'rixu.memo.v1';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

  /* ------------------------------------------------------------------ *
   *  小工具
   * ------------------------------------------------------------------ */

  function icon(name, extraClass) {
    return `<svg class="icon${extraClass ? ' ' + extraClass : ''}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[ch]));
  }

  function uid(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function fmtMD(ds) {
    const p = P.parseDateStr(ds);
    return `${p.m}月${p.d}日`;
  }

  function fmtFull(ds) {
    return `${fmtMD(ds)} 周${P.weekdayCN(P.getWeekday(ds))}`;
  }

  function relLabel(ds, today) {
    const d = P.diffDays(today, ds);
    if (d === 0) return '今天';
    if (d === 1) return '明天';
    if (d === 2) return '后天';
    if (d >= 3 && d <= 7) return `${d} 天后`;
    if (d === -1) return '昨天';
    if (d === -2) return '前天';
    if (d < -2 && d >= -7) return `${-d} 天前`;
    return '';
  }

  function localDateFromISO(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return P.toDateStr(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }

  /* 时间线的时段划分（区间是约定，仅用于展示；具体时刻以任务上的 time 为准） */
  const CORE_TIMELINE_SLOTS = [
    { key: '全天', label: '全天', range: '任意时间' },
    { key: '凌晨', label: '凌晨', range: '00:00–06:00' },
    { key: '早上', label: '早上', range: '06:00–09:00' },
    { key: '上午', label: '上午', range: '09:00–12:00' },
    { key: '中午', label: '中午', range: '12:00–14:00' },
    { key: '下午', label: '下午', range: '14:00–18:00' },
    { key: '晚上', label: '晚上', range: '18:00–24:00' },
  ];
  const ALWAYS_TIMELINE_KEYS = ['早上', '上午', '中午', '下午', '晚上'];
  const SLOT_SORT_INDEX = { 全天: 0, 凌晨: 1, 早上: 2, 上午: 3, 中午: 4, 下午: 5, 晚上: 6 };
  const SLOT_START_MIN = { 全天: 0, 凌晨: 0, 早上: 360, 上午: 540, 中午: 720, 下午: 840, 晚上: 1080 };

  function timeToMinutes(time) {
    if (!isValidTimeStr(time)) return null;
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  }

  function slotKeyForHour(hour) {
    if (hour < 6) return '凌晨';
    if (hour < 9) return '早上';
    if (hour < 12) return '上午';
    if (hour < 14) return '中午';
    if (hour < 18) return '下午';
    return '晚上';
  }

  /** 一条安排放进时间线时属于哪些时段（有具体钟点时只看钟点） */
  function taskTimelineSlots(t) {
    if (t.time) {
      const mins = timeToMinutes(t.time);
      if (mins != null) return [slotKeyForHour(Math.floor(mins / 60))];
    }
    return P.normalizePeriods(t.periods || []);
  }

  function taskSortKey(t) {
    if (t.time) {
      const mins = timeToMinutes(t.time);
      if (mins != null) {
        return { slot: SLOT_SORT_INDEX[slotKeyForHour(Math.floor(mins / 60))], timed: 0, minutes: mins };
      }
    }
    const periods = P.normalizePeriods(t.periods || []);
    if (periods.length) {
      const slot = periods[0];
      return { slot: SLOT_SORT_INDEX[slot], timed: 1, minutes: SLOT_START_MIN[slot] || 0 };
    }
    return { slot: 99, timed: 2, minutes: 0 };
  }

  function isValidDateStr(s) {
    return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && P.isValidYMD(...s.split('-').map(Number));
  }

  function isValidTimeStr(s) {
    return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
  }

  function defaultSettings() {
    return { theme: 'auto', reminders: true, inputMode: 'structured', catchUp: true };
  }

  /**
   * 统一结束时间 / 时长的存储：结束时间优先；只有时长时按开始时间推算结束时间。
   * 跨午夜的区间（结束 < 开始）保留，durationMin 按加一天计算。
   */
  function normalizeEndTime(time, endTime, durationMin) {
    const out = { endTime: '', durationMin: 0 };
    if (!isValidTimeStr(time)) return out;
    const start = timeToMinutes(time);
    let dur = Number(durationMin);
    dur = Number.isFinite(dur) ? Math.round(dur) : 0;
    if (dur < 1 || dur > 1439) dur = 0;
    if (isValidTimeStr(endTime)) {
      const diff = (timeToMinutes(endTime) - start + 1440) % 1440;
      if (diff > 0) { out.endTime = endTime; out.durationMin = diff; return out; }
    }
    if (dur) {
      out.durationMin = dur;
      const endMins = start + dur;
      if (endMins < 1440) {
        out.endTime = `${String(Math.floor(endMins / 60)).padStart(2, '0')}:${String(endMins % 60).padStart(2, '0')}`;
      }
    }
    return out;
  }

  function formatDuration(minutes) {
    const m = Math.round(Number(minutes) || 0);
    if (m <= 0) return '';
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60);
    const rest = m % 60;
    return rest ? `${h} 小时 ${rest} 分钟` : `${h} 小时`;
  }

  function timeRangeLabel(t) {
    if (!t || !t.time) return '';
    return t.endTime ? `${t.time}–${t.endTime}` : t.time;
  }

  /* ------------------------------------------------------------------ *
   *  数据规范化与持久化
   * ------------------------------------------------------------------ */

  function normalizeTags(raw) {
    let arr = [];
    if (Array.isArray(raw)) arr = raw;
    else if (typeof raw === 'string') arr = raw.split(/[\s,，、;；]+/);
    const out = [];
    for (const v of arr) {
      if (typeof v !== 'string') continue;
      const s = v.trim().replace(/^#+/, '');
      if (!s) continue;
      const tag = s.slice(0, 24);
      if (!out.includes(tag)) out.push(tag);
      if (out.length >= 12) break;
    }
    return out;
  }

  function normalizeRule(r) {
    if (!r || typeof r !== 'object') return null;
    if (r.freq === 'daily') return { freq: 'daily' };
    if (r.freq === 'weekdays') return { freq: 'weekdays' };
    if (r.freq === 'weekly') {
      if (!Array.isArray(r.weekdays)) return null;
      const days = Array.from(new Set(r.weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)));
      if (!days.length || days.length > 7) return null;
      return { freq: 'weekly', weekdays: days };
    }
    if (r.freq === 'monthly') {
      const day = Number(r.day);
      if (!Number.isInteger(day) || day < 1 || day > 31) return null;
      return { freq: 'monthly', day };
    }
    return null;
  }

  /**
   * 校验并整理一份数据（用于读取本地存储与导入备份）
   * @throws {Error} 当数据结构明显不对时
   */
  function normalizeData(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.tasks)) {
      throw new Error('不是有效的日序备份文件');
    }
    const out = {
      tasks: [],
      templates: [],
      reminders: [],
      settings: defaultSettings(),
    };
    if (raw.settings && typeof raw.settings === 'object') {
      if (['auto', 'light', 'dark'].includes(raw.settings.theme)) out.settings.theme = raw.settings.theme;
      if (typeof raw.settings.reminders === 'boolean') out.settings.reminders = raw.settings.reminders;
      if (raw.settings.inputMode === 'quick' || raw.settings.inputMode === 'structured') out.settings.inputMode = raw.settings.inputMode;
      if (typeof raw.settings.catchUp === 'boolean') out.settings.catchUp = raw.settings.catchUp;
    }

    const isoOk = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v));
    const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
    const prio = (v) => (v === 2 ? 2 : v === 1 ? 1 : 0);

    const tplIds = new Set();
    const rawTemplates = Array.isArray(raw.templates) ? raw.templates : [];
    for (const rt of rawTemplates) {
      if (!rt || typeof rt !== 'object') continue;
      const rule = normalizeRule(rt.rule);
      if (!rule) continue;
      if (!isValidDateStr(rt.startDate)) continue;
      const title = str(rt.title, 200).trim();
      if (!title) continue;
      let id = typeof rt.id === 'string' && rt.id ? rt.id : uid('r');
      if (tplIds.has(id)) id = uid('r');
      tplIds.add(id);
      const time = isValidTimeStr(rt.time) ? rt.time : '';
      const ends = normalizeEndTime(time, rt.endTime, rt.durationMin);
      out.templates.push({
        id, title, time, endTime: ends.endTime, durationMin: ends.durationMin,
        priority: prio(rt.priority),
        tags: normalizeTags(rt.tags),
        periods: P.normalizePeriods(rt.periods || []),
        note: str(rt.note, 1000),
        remind: !!rt.remind && !!time,
        rule,
        startDate: rt.startDate,
        skipDates: Array.from(new Set((Array.isArray(rt.skipDates) ? rt.skipDates : []).filter(isValidDateStr))).slice(0, 366),
        createdAt: isoOk(rt.createdAt) ? rt.createdAt : nowIso(),
        updatedAt: isoOk(rt.updatedAt) ? rt.updatedAt : nowIso(),
      });
    }

    const taskIds = new Set();
    for (const rt of raw.tasks) {
      if (!rt || typeof rt !== 'object') continue;
      if (!isValidDateStr(rt.date)) continue;
      const title = str(rt.title, 200).trim();
      if (!title) continue;
      let id = typeof rt.id === 'string' && rt.id ? rt.id : uid('t');
      if (taskIds.has(id)) id = uid('t');
      taskIds.add(id);
      const templateId = typeof rt.templateId === 'string' && tplIds.has(rt.templateId) ? rt.templateId : null;
      const time = isValidTimeStr(rt.time) ? rt.time : '';
      const ends = normalizeEndTime(time, rt.endTime, rt.durationMin);
      const done = !!rt.done;
      out.tasks.push({
        id, templateId,
        date: rt.date,
        title, time, endTime: ends.endTime, durationMin: ends.durationMin,
        priority: prio(rt.priority),
        tags: normalizeTags(rt.tags),
        periods: P.normalizePeriods(rt.periods || []),
        note: str(rt.note, 1000),
        remind: !!rt.remind && !!time,
        remindedAt: typeof rt.remindedAt === 'string' && !Number.isNaN(Date.parse(rt.remindedAt)) ? rt.remindedAt : null,
        snoozedUntil: typeof rt.snoozedUntil === 'string' && !Number.isNaN(Date.parse(rt.snoozedUntil)) ? rt.snoozedUntil : null,
        done,
        completedAt: done ? (isoOk(rt.completedAt) ? rt.completedAt : nowIso()) : null,
        postponeLog: (Array.isArray(rt.postponeLog) ? rt.postponeLog : [])
          .filter((x) => typeof x === 'string' && !Number.isNaN(Date.parse(x))).slice(-60),
        createdAt: isoOk(rt.createdAt) ? rt.createdAt : nowIso(),
        updatedAt: isoOk(rt.updatedAt) ? rt.updatedAt : nowIso(),
        carriedFrom: isValidDateStr(rt.carriedFrom) ? rt.carriedFrom : null,
      });
    }

    // 个人提醒：独立清单，不属于任何日期，也不参与计划、时间线与统计
    const reminderIds = new Set();
    const rawReminders = Array.isArray(raw.reminders) ? raw.reminders : [];
    for (const rr of rawReminders) {
      if (!rr || typeof rr !== 'object') continue;
      const text = str(rr.text, 300).trim();
      if (!text) continue;
      let id = typeof rr.id === 'string' && rr.id ? rr.id : uid('rm');
      if (reminderIds.has(id)) id = uid('rm');
      reminderIds.add(id);
      const done = !!rr.done;
      out.reminders.push({
        id,
        text,
        done,
        completedAt: done ? (isoOk(rr.completedAt) ? rr.completedAt : nowIso()) : null,
        createdAt: isoOk(rr.createdAt) ? rr.createdAt : nowIso(),
        updatedAt: isoOk(rr.updatedAt) ? rr.updatedAt : nowIso(),
      });
    }
    return out;
  }

  let state = { tasks: [], templates: [], reminders: [], settings: defaultSettings() };
  let loadNotice = '';
  let localStateStatus = 'ok'; // ok | missing | corrupt

  function loadState() {
    let raw = null;
    try {
      raw = localStorage.getItem(STORE_KEY);
    } catch (err) {
      loadNotice = '无法读取浏览器本地存储，数据可能不会被保存。';
      return;
    }
    if (!raw) { localStateStatus = 'missing'; return; }
    try {
      state = normalizeData(JSON.parse(raw));
      localStateStatus = 'ok';
    } catch (err) {
      try {
        localStorage.setItem(`${STORE_KEY}.corrupt.${Date.now()}`, raw);
      } catch (e) { /* ignore */ }
      state = { tasks: [], templates: [], reminders: [], settings: defaultSettings() };
      localStateStatus = 'corrupt';
      loadNotice = '本地数据读取失败，已重新开始，并把损坏的原始数据另存了一份。';
    }
  }

  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        version: 1,
        tasks: state.tasks,
        templates: state.templates,
        reminders: state.reminders,
        settings: state.settings,
      }));
      queueSync();
      if (backend.checked && !backend.available) saveLocalSnapshot(false);
      return true;
    } catch (err) {
      showToast('保存失败：浏览器本地存储不可用或空间已满', { duration: 5200 });
      return false;
    }
  }

  /* ------------------------------------------------------------------ *
   *  本地后端：数据镜像、自动备份、托盘提醒事件
   * ------------------------------------------------------------------ */

  const backend = {
    checked: false,
    available: false,
    info: null,
    cursor: 0,
    syncTimer: null,
    syncInFlight: false,
    syncAgain: false,
    pollTimer: null,
    lastSyncError: '',
  };
  let pendingRemoteRestore = null;
  let backendNoticeShown = false;

  const LOCAL_SNAPSHOT_KEY = 'rixu.memo.autosnap.v1';
  const LOCAL_SNAPSHOT_AT_KEY = 'rixu.memo.autosnap.at';
  const LOCAL_SNAPSHOT_KEEP = 5;

  function readLocalSnapshots() {
    try {
      const raw = JSON.parse(localStorage.getItem(LOCAL_SNAPSHOT_KEY) || '[]');
      return Array.isArray(raw) ? raw.filter((x) => x && x.data && Array.isArray(x.data.tasks)) : [];
    } catch (err) { return []; }
  }

  function saveLocalSnapshot(force) {
    if (backend.available) return;
    try {
      const now = Date.now();
      const lastAt = Number(localStorage.getItem(LOCAL_SNAPSHOT_AT_KEY) || 0);
      if (!force && now - lastAt < 60000) return;
      const list = readLocalSnapshots();
      const data = {
        tasks: state.tasks, templates: state.templates, reminders: state.reminders, settings: state.settings,
      };
      const first = list[0];
      if (!first || JSON.stringify(first.data) !== JSON.stringify(data)) {
        list.unshift({ at: new Date(now).toISOString(), data });
        while (list.length > LOCAL_SNAPSHOT_KEEP) list.pop();
        localStorage.setItem(LOCAL_SNAPSHOT_KEY, JSON.stringify(list));
      }
      localStorage.setItem(LOCAL_SNAPSHOT_AT_KEY, String(now));
    } catch (err) { /* 快照只是兜底，存储满时不影响主保存 */ }
  }

  async function apiRequest(pathname, options) {
    const opts = Object.assign({ cache: 'no-store', headers: { 'Content-Type': 'application/json' } }, options || {});
    const res = await fetch(pathname, opts);
    let data = null;
    try { data = await res.json(); } catch (err) { /* ignore */ }
    if (!res.ok || !data || data.ok === false) {
      throw new Error((data && data.error) || `本地服务返回 ${res.status}`);
    }
    return data;
  }

  function statePayload() {
    return {
      app: '日序', version: 1,
      tasks: state.tasks, templates: state.templates, reminders: state.reminders, settings: state.settings,
    };
  }

  function queueSync() {
    if (!backend.checked || !backend.available) return;
    if (backend.syncTimer) clearTimeout(backend.syncTimer);
    backend.syncTimer = setTimeout(() => {
      backend.syncTimer = null;
      syncNow().catch(() => {});
    }, 60);
  }

  async function syncNow(opts) {
    if (!backend.available) return null;
    if (backend.syncInFlight) { backend.syncAgain = true; return null; }
    backend.syncInFlight = true;
    try {
      const r = await apiRequest('/__api/state', {
        method: 'POST', body: JSON.stringify(statePayload()), keepalive: !!(opts && opts.keepalive),
      });
      backend.lastSyncError = '';
      if (backend.info) { backend.info.lastRevision = r.revision; backend.info.hasData = true; }
      if (r.lastEventId > backend.cursor) pollBackendEvents(false);
      return r;
    } catch (err) {
      backend.lastSyncError = err && err.message ? err.message : String(err);
      return null;
    } finally {
      backend.syncInFlight = false;
      if (backend.syncAgain) { backend.syncAgain = false; syncNow().catch(() => {}); }
    }
  }

  function hasAnyContent(raw) {
    if (!raw || typeof raw !== 'object') return false;
    return (Array.isArray(raw.tasks) && raw.tasks.length > 0)
      || (Array.isArray(raw.templates) && raw.templates.length > 0)
      || (Array.isArray(raw.reminders) && raw.reminders.length > 0);
  }

  function showRestoreBanner(data) {
    pendingRemoteRestore = data;
    if (!els.restoreBanner) return;
    const c = countPayload(data);
    els.restoreBannerText.textContent = `发现本机磁盘上的自动保存数据：${c.tasks} 条安排、${c.templates} 个重复系列、${c.reminders} 条提醒。浏览器本地没有这份数据，要恢复吗？`;
    els.restoreBanner.hidden = false;
  }

  function hideRestoreBanner() {
    pendingRemoteRestore = null;
    if (els.restoreBanner) els.restoreBanner.hidden = true;
  }

  function countPayload(raw) {
    return {
      tasks: Array.isArray(raw && raw.tasks) ? raw.tasks.length : 0,
      templates: Array.isArray(raw && raw.templates) ? raw.templates.length : 0,
      reminders: Array.isArray(raw && raw.reminders) ? raw.reminders.length : 0,
    };
  }

  function countState() {
    return { tasks: state.tasks.length, templates: state.templates.length, reminders: state.reminders.length };
  }

  /** 用一份外部数据整体替换当前状态（恢复镜像/恢复备份用） */
  function adoptExternalData(raw, sourceLabel) {
    const data = normalizeData(raw);
    state.tasks = data.tasks;
    state.templates = data.templates;
    state.reminders = data.reminders;
    state.settings = Object.assign(defaultSettings(), data.settings);
    clearAlarmQueue();
    const today = P.todayStr();
    ensureForDate(today);
    ensureForDate(ui.selectedDate);
    save();
    applyTheme();
    applyInputMode(state.settings.inputMode || 'structured', false);
    resetDetailForm(true);
    renderAll();
    updatePreview();
    if (els.notifyDialog && els.notifyDialog.open) updateNotifyUI();
    const c = countState();
    showToast(`${sourceLabel}：${c.tasks} 条安排、${c.templates} 个重复系列、${c.reminders} 条提醒`, { duration: 4200, iconName: 'check' });
  }

  async function initBackend() {
    if (backend.checked) return;
    backend.checked = true;
    if (!/^https?:$/.test(location.protocol)) return;
    try {
      const res = await fetch('/__api/health', { cache: 'no-store' });
      if (!res.ok) return;
      const info = await res.json();
      if (!info || !info.ok) return;
      backend.available = true;
      backend.info = info;
      backend.cursor = 0;
      if (info.recoveryNotice && !backendNoticeShown) {
        backendNoticeShown = true;
        setTimeout(() => showToast(info.recoveryNotice, { duration: 9000, iconName: 'history' }), 450);
      }
      if (localStateStatus !== 'ok') {
        try {
          const st = await apiRequest('/__api/state');
          if (st.exists && hasAnyContent(st.data)) showRestoreBanner(st.data);
          else if (localStateStatus === 'ok') { /* unreachable */ }
        } catch (err) { /* ignore */ }
      } else {
        syncNow().catch(() => {});
      }
      startBackendPolling();
      updateBackendUi();
    } catch (err) {
      backend.available = false;
    }
  }

  function updateBackendUi() {
    if (!els.notifyBackendStatus) return;
    if (backend.available) {
      els.notifyBackendStatus.hidden = false;
      els.notifyBackendStatus.className = 'notify-status is-ok';
      els.notifyBackendStatus.innerHTML = '<span class="dot"></span><span>托盘守护已连接：关闭窗口后仍会按时提醒；睡眠唤醒或重新开机后自动补检。</span>';
    } else {
      els.notifyBackendStatus.hidden = false;
      els.notifyBackendStatus.className = 'notify-status is-warn';
      els.notifyBackendStatus.innerHTML = '<span class="dot"></span><span>当前是网页直开模式：只能在本页面打开时提醒。使用桌面版/本地服务可在关窗、睡眠后继续守护。</span>';
    }
    const row = els.autoStartRow;
    if (row) {
      if (backend.available && backend.info && backend.info.canAutoStart) {
        row.hidden = false;
        if (els.autoStartEnabled) els.autoStartEnabled.checked = !!backend.info.autoStart;
      } else {
        row.hidden = true;
      }
    }
  }

  /* ------------------------------------------------------------------ *
   *  后端提醒事件 → 应用内提醒卡片
   * ------------------------------------------------------------------ */

  const alarmSeen = new Set();
  const alarmQueue = [];
  let alarmCurrent = null;
  let alarmResolving = false;

  function startBackendPolling() {
    if (backend.pollTimer) return;
    backend.pollTimer = setInterval(() => { pollBackendEvents(false); }, 3000);
    setTimeout(() => pollBackendEvents(true), 120);
  }

  async function pollBackendEvents(initial) {
    if (!backend.available) return;
    try {
      const after = initial ? 0 : backend.cursor;
      const data = await apiRequest(`/__api/reminder-events?after=${after}`);
      if (data.lastEventId > backend.cursor) backend.cursor = data.lastEventId;
      if (backend.info) backend.info.nextReminderAt = data.nextReminderAt || null;
      for (const ev of data.events || []) {
        if (ev.id <= after) continue;
        handleBackendEvent(ev, initial);
      }
      if (els.notifyDialog && els.notifyDialog.open) refreshNotifyDialogDynamic();
    } catch (err) { /* 后端暂时不可达时，下一轮再试 */ }
  }

  function handleBackendEvent(ev, initial) {
    if (!ev || !ev.actionable) return;
    if (initial) {
      const fired = Date.parse(ev.firedAt);
      if (!Number.isFinite(fired) || Date.now() - fired > 24 * 60 * 60 * 1000) return;
    }
    const t = findTask(ev.taskId);
    if (!t || t.done) return;
    if (t.time !== ev.time || t.date !== ev.date) return;
    if (alarmSeen.has(ev.id) || (alarmCurrent && alarmCurrent.id === ev.id)) return;
    // 后端已发过：本地数据补记 remindedAt，保持字段一致并避免再次触发
    if (!t.remindedAt) {
      t.remindedAt = ev.firedAt;
      t.updatedAt = nowIso();
      save();
    }
    alarmSeen.add(ev.id);
    enqueueAlarm(ev);
  }

  function enqueueAlarm(ev) {
    if (!ev) return;
    if (alarmCurrent && alarmCurrent.id === ev.id) return;
    if (alarmQueue.some((x) => x.id === ev.id)) return;
    alarmQueue.push(ev);
    if (!alarmCurrent) showNextAlarm();
  }

  function alarmWhenLabel(ev) {
    const today = P.todayStr();
    return ev.date === today ? '' : `${fmtMD(ev.date)} `;
  }

  function renderAlarm(ev, t) {
    let kind = '到点提醒';
    if (ev.kind === 'snooze') kind = '稍后提醒';
    else if (ev.kind === 'catchup') kind = '补发提醒';
    if (ev.kind === 'catchup') {
      const lost = ev.lateMinutes >= 60
        ? `${Math.floor(ev.lateMinutes / 60)} 小时${ev.lateMinutes % 60 ? ` ${ev.lateMinutes % 60} 分钟` : ''}`
        : `${Math.max(1, ev.lateMinutes)} 分钟`;
      els.alarmKind.textContent = `补发提醒 · 原定 ${alarmWhenLabel(ev)}${ev.time}（晚了 ${lost}）`;
    } else if (ev.kind === 'snooze') {
      els.alarmKind.textContent = `稍后提醒 · ${alarmWhenLabel(ev)}${ev.time}`;
    } else {
      els.alarmKind.textContent = `到点提醒 · ${alarmWhenLabel(ev)}${ev.time}`;
    }
    els.alarmTime.textContent = timeRangeLabel(t);
    els.alarmTitle.textContent = t.title;
    els.alarmNote.textContent = t.note || '';
    els.alarmNote.hidden = !t.note;
    const meta = [];
    if (t.priority === 2) meta.push('紧急');
    else if (t.priority === 1) meta.push('重要');
    if (t.tags && t.tags.length) meta.push(t.tags.map((x) => `#${x}`).join(' '));
    if (t.endTime && t.durationMin) meta.push(`共 ${formatDuration(t.durationMin)}`);
    els.alarmMeta.textContent = meta.join(' · ');
    els.alarmMeta.hidden = !meta.length;
  }

  function showNextAlarm() {
    if (alarmCurrent) return;
    while (alarmQueue.length) {
      const ev = alarmQueue.shift();
      const t = findTask(ev.taskId);
      if (!t || t.done) continue;
      alarmCurrent = ev;
      renderAlarm(ev, t);
      if (els.alarmDialog && !els.alarmDialog.open) els.alarmDialog.showModal();
      return;
    }
  }

  function hideAlarmAndNext() {
    if (els.alarmDialog && els.alarmDialog.open) els.alarmDialog.close();
    alarmCurrent = null;
    setTimeout(showNextAlarm, 180);
  }

  function clearAlarmQueue() {
    alarmQueue.length = 0;
    alarmCurrent = null;
    alarmSeen.clear();
    if (els.alarmDialog && els.alarmDialog.open) els.alarmDialog.close();
  }

  async function handleAlarmAction(actionName, minutes) {
    const ev = alarmCurrent;
    if (!ev || alarmResolving) return;
    alarmResolving = true;
    try {
      const t = findTask(ev.taskId);
      if (backend.available) {
        if (actionName === 'snooze') {
          const mins = Number(minutes) || 10;
          await apiRequest('/__api/reminders/action', {
            method: 'POST', body: JSON.stringify({ key: ev.key, action: 'snooze', minutes: mins }),
          });
          showToast(`已稍后提醒 ${mins >= 60 ? `${Math.round(mins / 60)} 小时` : `${mins} 分钟`}：${ev.title}`, { duration: 3000, iconName: 'clock' });
        } else if (actionName === 'done') {
          try {
            await apiRequest('/__api/reminders/action', { method: 'POST', body: JSON.stringify({ key: ev.key, action: 'done' }) });
          } catch (err) { /* 本地仍可先完成；后端状态最多再提醒一次 */ }
          if (t && !t.done) toggleTask(t.id);
        } else {
          await apiRequest('/__api/reminders/action', { method: 'POST', body: JSON.stringify({ key: ev.key, action: 'dismiss' }) });
        }
      } else if (t) {
        if (actionName === 'done') {
          if (!t.done) toggleTask(t.id);
        } else if (actionName === 'snooze') {
          const mins = Number(minutes) || 10;
          t.snoozedUntil = new Date(Date.now() + mins * 60000).toISOString();
          t.remindedAt = null;
          t.updatedAt = nowIso();
          save();
          renderAll();
        } else {
          t.snoozedUntil = null;
          t.updatedAt = nowIso();
          save();
          renderAll();
        }
      }
      alarmResolving = false;
      hideAlarmAndNext();
    } catch (err) {
      alarmResolving = false;
      showToast(`提醒操作失败：${err && err.message ? err.message : '请稍后再试'}`, { duration: 4200 });
    }
  }

  /* ------------------------------------------------------------------ *
   *  界面状态
   * ------------------------------------------------------------------ */

  const ui = {
    view: 'plan',
    planMode: 'day',
    selectedDate: '',
    calYear: 0,
    calMonth: 0,
    lastToday: '',
    doneOpen: true,
    remindersDoneOpen: true,
    editingId: null,
    editingReminderId: null,
    editPriority: 0,
    editHasTime: false,
    postponeId: null,
    reachSig: '',
    detailPeriods: new Set(),
    detailPriority: 0,
    detailHasTime: false,
    search: { query: '', status: 'all', priority: 'all', tag: '', range: 'all' },
  };

  const els = {
    app: $('.app'), planView: $('#planView'), remindersView: $('#remindersView'),
    navPlan: $('#navPlan'), navReminders: $('#navReminders'), navReminderBadge: $('#navReminderBadge'),
    sideReminderNote: $('#sideReminderNote'),
    // 个人提醒
    reminderForm: $('#reminderForm'), reminderInput: $('#reminderInput'), reminderAddBtn: $('#reminderAddBtn'),
    reminderPendingNum: $('#reminderPendingNum'), reminderSummarySub: $('#reminderSummarySub'),
    reminderList: $('#reminderList'), reminderEmpty: $('#reminderEmpty'),
    reminderEmptyTitle: $('#reminderEmptyTitle'), reminderEmptySub: $('#reminderEmptySub'),
    reminderDoneSection: $('#reminderDoneSection'), reminderDoneToggle: $('#reminderDoneToggle'),
    reminderDoneCount: $('#reminderDoneCount'), reminderDoneList: $('#reminderDoneList'),
    reminderDialog: $('#reminderDialog'), reminderEditForm: $('#reminderEditForm'),
    reminderEditClose: $('#reminderEditClose'), reminderEditText: $('#reminderEditText'),
    reminderEditDelete: $('#reminderEditDelete'), reminderEditCancel: $('#reminderEditCancel'),
    // 侧栏
    calPrev: $('#calPrev'), calNext: $('#calNext'), calTitle: $('#calTitle'), calGrid: $('#calGrid'),
    statWeek: $('#statWeek'), statStreak: $('#statStreak'),
    // 顶栏
    prevDay: $('#prevDay'), nextDay: $('#nextDay'), todayBtn: $('#todayBtn'),
    exportBtn: $('#exportBtn'), importBtn: $('#importBtn'), importFile: $('#importFile'),
    searchBtn: $('#searchBtn'), backupBtn: $('#backupBtn'),
    viewDayBtn: $('#viewDayBtn'), viewWeekBtn: $('#viewWeekBtn'),
    notifyBtn: $('#notifyBtn'), notifyDot: $('#notifyDot'), themeBtn: $('#themeBtn'), themeIconUse: $('#themeIconUse'),
    helpBtn: $('#helpBtn'),
    restoreBanner: $('#restoreBanner'), restoreBannerText: $('#restoreBannerText'),
    restoreBannerAccept: $('#restoreBannerAccept'), restoreBannerDismiss: $('#restoreBannerDismiss'),
    pastDayNote: $('#pastDayNote'),
    // 大标题与进度
    heroDate: $('#heroDate'), heroWeekday: $('#heroWeekday'), heroRel: $('#heroRel'), heroEyebrow: $('#heroEyebrow'),
    ringFg: $('#ringFg'), progressNum: $('#progressNum'), progressMain: $('#progressMain'), progressSub: $('#progressSub'),
    // 快速添加
    addForm: $('#addForm'), quickInput: $('#quickInput'), addBtn: $('#addBtn'),
    parsePreview: $('#parsePreview'), examples: $('#examples'),
    modeDetailTab: $('#modeDetailTab'), modeQuickTab: $('#modeQuickTab'),
    quickPanel: $('#quickPanel'), detailPanel: $('#detailPanel'),
    detailForm: $('#detailForm'), detailDate: $('#detailDate'), detailPeriods: $('#detailPeriods'),
    detailTime: $('#detailTime'), detailEnd: $('#detailEnd'), detailRemind: $('#detailRemind'), detailTitle: $('#detailTitle'),
    detailRequirement: $('#detailRequirement'), detailTags: $('#detailTags'), detailRepeat: $('#detailRepeat'),
    detailPriority: $('#detailPriority'), detailClear: $('#detailClear'), detailSubmit: $('#detailSubmit'),
    // 列表
    overdueSection: $('#overdueSection'), listTitle: $('#listTitle'), listCount: $('#listCount'),
    dayList: $('#dayList'), emptyDay: $('#emptyDay'), doneSection: $('#doneSection'),
    doneToggle: $('#doneToggle'), doneCount: $('#doneCount'), doneList: $('#doneList'),
    timelineTitle: $('#timelineTitle'), timelineCount: $('#timelineCount'),
    timelineEmpty: $('#timelineEmpty'), timelineList: $('#timelineList'),
    timeBlocks: $('#timeBlocks'),
    quickAddSection: $('#quickAddSection'), tasksPanel: $('#tasksPanel'), timelineSection: $('#timelineSection'),
    // 周视图
    weekView: $('#weekView'), weekTitle: $('#weekTitle'), weekRange: $('#weekRange'), weekSummary: $('#weekSummary'),
    weekGrid: $('#weekGrid'), weekPrev: $('#weekPrev'), weekNext: $('#weekNext'), weekThis: $('#weekThis'),
    // 搜索
    searchDialog: $('#searchDialog'), searchInput: $('#searchInput'), searchResults: $('#searchResults'),
    searchSummary: $('#searchSummary'), searchTag: $('#searchTag'), searchRange: $('#searchRange'),
    searchStatus: $('#searchStatus'), searchPriority: $('#searchPriority'), searchExportBtn: $('#searchExportBtn'),
    searchClose: $('#searchClose'),
    // 备份
    backupDialog: $('#backupDialog'), backupStatus: $('#backupStatus'), backupList: $('#backupList'),
    backupNowBtn: $('#backupNowBtn'), backupOpenDirBtn: $('#backupOpenDirBtn'), backupRefreshBtn: $('#backupRefreshBtn'),
    backupClose: $('#backupClose'), backupRecoveryNotice: $('#backupRecoveryNotice'),
    // 提醒卡片
    alarmDialog: $('#alarmDialog'), alarmKind: $('#alarmKind'), alarmTime: $('#alarmTime'), alarmTitle: $('#alarmTitle'),
    alarmNote: $('#alarmNote'), alarmMeta: $('#alarmMeta'), alarmDoneBtn: $('#alarmDoneBtn'),
    alarmSnooze10Btn: $('#alarmSnooze10Btn'), alarmSnooze60Btn: $('#alarmSnooze60Btn'), alarmDismissBtn: $('#alarmDismissBtn'),
    // 延后安排
    postponeDialog: $('#postponeDialog'), postponeForm: $('#postponeForm'), postponeClose: $('#postponeClose'),
    postponeTaskTitle: $('#postponeTaskTitle'), postponeTaskMeta: $('#postponeTaskMeta'), postponeQuick: $('#postponeQuick'),
    postponeQuickHint: $('#postponeQuickHint'), postponeDate: $('#postponeDate'), postponeTime: $('#postponeTime'),
    postponeError: $('#postponeError'), postponeHint: $('#postponeHint'), postponeCancel: $('#postponeCancel'),
    // 近 7 天评分
    scoreCard: $('#scoreCard'), scoreNum: $('#scoreNum'), scoreGrade: $('#scoreGrade'), scoreCaption: $('#scoreCaption'),
    scoreBreakdown: $('#scoreBreakdown'), scoreDays: $('#scoreDays'), scoreRulesBtn: $('#scoreRulesBtn'), scoreRules: $('#scoreRules'),
    // toast
    toasts: $('#toasts'),
    dropOverlay: $('#dropOverlay'),
    // 弹窗
    editDialog: $('#editDialog'), editForm: $('#editForm'), editDialogTitle: $('#editDialogTitle'),
    editClose: $('#editClose'), editTaskTitle: $('#editTaskTitle'), editDate: $('#editDate'), editTime: $('#editTime'),
    editEnd: $('#editEnd'),
    editRepeatField: $('#editRepeatField'), editRepeat: $('#editRepeat'), editRepeatHint: $('#editRepeatHint'),
    editRepeatStatic: $('#editRepeatStatic'), editPriority: $('#editPriority'), editTags: $('#editTags'),
    editPeriods: $('#editPeriods'), editNote: $('#editNote'), editRemind: $('#editRemind'), editRemindHint: $('#editRemindHint'),
    editDelete: $('#editDelete'), editCancel: $('#editCancel'), editSave: $('#editSave'),
    confirmDialog: $('#confirmDialog'), confirmTitle: $('#confirmTitle'), confirmMsg: $('#confirmMsg'),
    confirmOk: $('#confirmOk'), confirmCancel: $('#confirmCancel'),
    notifyDialog: $('#notifyDialog'), notifyEnabled: $('#notifyEnabled'), notifyStatus: $('#notifyStatus'),
    requestNotifyBtn: $('#requestNotifyBtn'),
    notifyBackendStatus: $('#notifyBackendStatus'), autoStartRow: $('#autoStartRow'), autoStartEnabled: $('#autoStartEnabled'),
    catchUpEnabled: $('#catchUpEnabled'), notifyNext: $('#notifyNext'),
    helpDialog: $('#helpDialog'),
  };

  /* ------------------------------------------------------------------ *
   *  主题
   * ------------------------------------------------------------------ */

  const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

  function effectiveTheme() {
    if (state.settings.theme === 'dark' || state.settings.theme === 'light') return state.settings.theme;
    return mq && mq.matches ? 'dark' : 'light';
  }

  function applyTheme() {
    const eff = effectiveTheme();
    document.documentElement.dataset.theme = eff;
    if (els.themeIconUse) els.themeIconUse.setAttribute('href', eff === 'dark' ? '#i-sun' : '#i-moon');
    if (els.themeBtn) els.themeBtn.setAttribute('aria-label', eff === 'dark' ? '切换到浅色主题' : '切换到深色主题');
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', eff === 'dark' ? '#171512' : '#f4efe6');
  }

  function toggleTheme() {
    state.settings.theme = effectiveTheme() === 'dark' ? 'light' : 'dark';
    save();
    applyTheme();
  }

  /* ------------------------------------------------------------------ *
   *  添加方式：分项填写 / 一句话添加
   * ------------------------------------------------------------------ */

  function applyInputMode(mode, focus) {
    const quick = mode === 'quick';
    els.quickPanel.hidden = !quick;
    els.detailPanel.hidden = quick;
    els.modeQuickTab.setAttribute('aria-selected', String(quick));
    els.modeQuickTab.tabIndex = quick ? 0 : -1;
    els.modeDetailTab.setAttribute('aria-selected', String(!quick));
    els.modeDetailTab.tabIndex = quick ? -1 : 0;
    if (focus) {
      setTimeout(() => {
        try { (quick ? els.quickInput : els.detailTitle).focus(); } catch (err) { /* ignore */ }
      }, 20);
    }
  }

  function setInputMode(mode, focus) {
    const m = mode === 'quick' ? 'quick' : 'structured';
    state.settings.inputMode = m;
    save();
    applyInputMode(m, focus);
  }

  function updateDetailPeriodButtons() {
    for (const btn of $$('#detailPeriods [data-detail-period]')) {
      btn.setAttribute('aria-pressed', String(ui.detailPeriods.has(btn.dataset.detailPeriod)));
    }
  }

  function updateDetailPriorityUI() {
    for (const btn of $$('#detailPriority [data-detail-priority]')) {
      const active = Number(btn.dataset.detailPriority) === ui.detailPriority;
      btn.setAttribute('aria-checked', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
  }

  function resetDetailForm(resetDate) {
    els.detailTitle.value = '';
    els.detailRequirement.value = '';
    els.detailTags.value = '';
    els.detailTime.value = '';
    if (els.detailEnd) els.detailEnd.value = '';
    els.detailRepeat.value = 'none';
    ui.detailHasTime = false;
    els.detailRemind.checked = false;
    els.detailRemind.disabled = true;
    const wrap = els.detailRemind.closest('.check-field');
    if (wrap) wrap.classList.add('is-disabled');
    ui.detailPeriods = new Set();
    updateDetailPeriodButtons();
    ui.detailPriority = 0;
    updateDetailPriorityUI();
    const today = P.todayStr();
    els.detailDate.min = today;
    if (resetDate) els.detailDate.value = ui.selectedDate < today ? today : ui.selectedDate;
  }

  function handleDetailSubmit(e) {
    e.preventDefault();
    const title = els.detailTitle.value.trim();
    if (!title) {
      showToast('请填写任务内容');
      els.detailTitle.focus();
      return;
    }
    const date = els.detailDate.value;
    if (!isValidDateStr(date)) {
      showToast('请选择一个有效的日期');
      els.detailDate.focus();
      return;
    }
    const today = P.todayStr();
    if (date < today) {
      showToast(`过去的日子不能再添加安排，请选择今天（${fmtMD(today)}）或之后的日期`, { duration: 4200, iconName: 'calendar' });
      els.detailDate.focus();
      return;
    }
    const time = els.detailTime.value || '';
    if (time && !isValidTimeStr(time)) {
      showToast('时间格式不正确');
      return;
    }
    const endRaw = els.detailEnd ? (els.detailEnd.value || '') : '';
    if (endRaw && !isValidTimeStr(endRaw)) {
      showToast('结束时间格式不正确');
      return;
    }
    if (!time && endRaw) {
      showToast('先填写开始时间，再填写结束时间');
      els.detailTime.focus();
      return;
    }
    const ends = normalizeEndTime(time, endRaw, 0);
    if (time && endRaw && !ends.endTime) {
      showToast('结束时间不能和开始时间相同');
      els.detailEnd.focus();
      return;
    }
    const periods = P.normalizePeriods(Array.from(ui.detailPeriods));
    const priority = ui.detailPriority;
    const tags = normalizeTags(els.detailTags.value);
    const note = els.detailRequirement.value.trim().slice(0, 1000);
    const remind = !!time && els.detailRemind.checked;
    const repeatMode = els.detailRepeat.value;
    const rule = repeatMode === 'none' ? null : ruleFromMode(repeatMode, date);
    if (repeatMode !== 'none' && !rule) {
      showToast('重复规则无效');
      return;
    }
    const stamp = nowIso();
    const selected = ui.selectedDate;

    if (rule) {
      let startDate = P.alignRule(rule, date);
      if (startDate < today) startDate = P.alignRule(rule, today);
      const tpl = {
        id: uid('r'), title, time, endTime: ends.endTime, durationMin: ends.durationMin,
        priority, tags: tags.slice(), periods: periods.slice(), note, remind, rule, startDate,
        createdAt: stamp, updatedAt: stamp,
      };
      state.templates.push(tpl);
      ensureForDate(startDate);
      ensureForDate(today);
      ensureForDate(selected);
      save();
      renderAll();
      resetDetailForm(false);
      if (startDate !== selected) {
        showToast(`已创建${P.formatRule(rule)}的重复安排 · 首次 ${fmtFull(startDate)}`, {
          actionLabel: '查看', duration: 5600, onAction: () => selectDate(startDate),
        });
      } else {
        showToast(`已创建${P.formatRule(rule)}的重复安排`, { duration: 2400, iconName: 'repeat' });
      }
      checkReminders();
      setTimeout(() => { try { els.detailTitle.focus(); } catch (err) { /* ignore */ } }, 30);
      return;
    }

    state.tasks.push({
      id: uid('t'), templateId: null, date, title, time, endTime: ends.endTime, durationMin: ends.durationMin,
      priority, tags, periods, note, remind,
      remindedAt: null, snoozedUntil: null, done: false, completedAt: null, createdAt: stamp, updatedAt: stamp, carriedFrom: null,
    });
    save();
    renderAll();
    resetDetailForm(false);
    if (date !== selected) {
      showToast(`已添加到 ${fmtFull(date)}`, {
        actionLabel: '查看', duration: 5200, onAction: () => selectDate(date),
      });
    }
    checkReminders();
    setTimeout(() => { try { els.detailTitle.focus(); } catch (err) { /* ignore */ } }, 30);
  }

  /* ------------------------------------------------------------------ *
   *  重复任务：按需生成实例
   * ------------------------------------------------------------------ */

  function ensureForDate(dateStr) {
    let changed = false;
    const stamp = nowIso();
    for (const tpl of state.templates) {
      if (!(tpl.startDate <= dateStr)) continue;
      if (!P.matchesRule(tpl.rule, dateStr)) continue;
      if (Array.isArray(tpl.skipDates) && tpl.skipDates.includes(dateStr)) continue;
      let exists = false;
      for (const t of state.tasks) {
        if (t.templateId === tpl.id && t.date === dateStr) { exists = true; break; }
      }
      if (exists) continue;
      state.tasks.push({
        id: uid('t'),
        templateId: tpl.id,
        date: dateStr,
        title: tpl.title,
        time: tpl.time,
        endTime: tpl.endTime || '',
        durationMin: tpl.durationMin || 0,
        priority: tpl.priority,
        tags: tpl.tags.slice(),
        periods: Array.isArray(tpl.periods) ? tpl.periods.slice() : [],
        note: tpl.note,
        remind: !!tpl.remind,
        remindedAt: null,
        snoozedUntil: null,
        done: false,
        completedAt: null,
        postponeLog: [],
        createdAt: stamp,
        updatedAt: stamp,
        carriedFrom: null,
      });
      changed = true;
    }
    if (changed) save();
    return changed;
  }

  function findTask(id) {
    return state.tasks.find((t) => t.id === id) || null;
  }

  function ruleFromMode(mode, dateStr) {
    if (mode === 'daily') return { freq: 'daily' };
    if (mode === 'weekdays') return { freq: 'weekdays' };
    if (mode === 'weekly') return { freq: 'weekly', weekdays: [P.getWeekday(dateStr)] };
    if (mode === 'monthly') return { freq: 'monthly', day: P.parseDateStr(dateStr).d };
    return null;
  }

  /* ------------------------------------------------------------------ *
   *  Toast 与确认框
   * ------------------------------------------------------------------ */

  function showToast(message, opts) {
    const options = opts || {};
    const duration = typeof options.duration === 'number' ? options.duration : 3600;
    const el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');

    const text = document.createElement('div');
    text.className = 'toast-text';
    if (options.iconName) text.innerHTML = icon(options.iconName);
    const span = document.createElement('span');
    span.textContent = message;
    text.appendChild(span);
    el.appendChild(text);

    let closed = false;
    let timer = null;
    const dismiss = () => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      el.classList.add('is-leaving');
      setTimeout(() => el.remove(), 220);
    };

    if (options.actionLabel) {
      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'toast-action';
      actionBtn.textContent = options.actionLabel;
      actionBtn.addEventListener('click', () => {
        dismiss();
        if (typeof options.onAction === 'function') {
          try { options.onAction(); } catch (err) { console.error(err); }
        }
      });
      el.appendChild(actionBtn);
    }

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'toast-close';
    closeBtn.setAttribute('aria-label', '关闭提示');
    closeBtn.innerHTML = icon('x');
    closeBtn.addEventListener('click', dismiss);
    el.appendChild(closeBtn);

    els.toasts.appendChild(el);
    while (els.toasts.children.length > 4) els.toasts.firstElementChild.remove();

    const arm = (ms) => { timer = setTimeout(dismiss, ms); };
    arm(duration);
    el.addEventListener('mouseenter', () => { if (timer) clearTimeout(timer); });
    el.addEventListener('mouseleave', () => { if (!closed) arm(1800); });
    return el;
  }

  function showConfirm(opts) {
    return new Promise((resolve) => {
      const dlg = els.confirmDialog;
      els.confirmTitle.textContent = opts.title || '确认';
      els.confirmMsg.textContent = opts.message || '';
      els.confirmOk.textContent = opts.okText || '确定';
      els.confirmCancel.textContent = opts.cancelText || '取消';
      els.confirmOk.className = opts.danger === false ? 'btn-primary' : 'btn-danger';
      let settled = false;
      const onClose = () => {
        if (settled) return;
        settled = true;
        dlg.removeEventListener('close', onClose);
        resolve(dlg.returnValue === 'ok');
      };
      dlg.addEventListener('close', onClose);
      dlg.returnValue = 'cancel';
      if (dlg.open) dlg.close('cancel');
      dlg.showModal();
    });
  }

  /* ------------------------------------------------------------------ *
   *  渲染：标题、日历、统计
   * ------------------------------------------------------------------ */

  function renderHero() {
    const today = P.todayStr();
    const sel = ui.selectedDate;
    const p = P.parseDateStr(sel);
    els.heroEyebrow.textContent = `${p.y} 年 · 第 ${P.isoWeek(sel)} 周`;
    els.heroDate.textContent = `${p.m}月${p.d}日`;
    els.heroWeekday.textContent = `星期${P.weekdayCN(P.getWeekday(sel))}`;

    const rel = relLabel(sel, today);
    if (rel) {
      els.heroRel.textContent = rel;
      els.heroRel.hidden = false;
      els.heroRel.classList.toggle('is-today', sel === today);
    } else {
      els.heroRel.hidden = true;
    }
    els.todayBtn.disabled = sel === today;

    const dayTasks = state.tasks.filter((t) => t.date === sel);
    const total = dayTasks.length;
    const done = dayTasks.filter((t) => t.done).length;
    const pct = total ? done / total : 0;
    const C = 163.36;
    els.ringFg.style.strokeDasharray = String(C);
    els.ringFg.style.strokeDashoffset = String(C * (1 - pct));
    const ring = els.ringFg.closest('.progress-ring');
    if (ring) ring.classList.toggle('is-complete', total > 0 && done === total);
    els.progressNum.textContent = total ? `${done}/${total}` : '0/0';

    if (total === 0) {
      els.progressMain.textContent = sel === today ? '今天还没有安排' : '这一天还没有安排';
      els.progressSub.textContent = '从一件小事开始';
    } else if (done === total) {
      els.progressMain.textContent = '全部完成，漂亮';
      els.progressSub.textContent = `${total} 项安排全部搞定`;
    } else if (done === 0) {
      els.progressMain.textContent = '慢慢来，先完成一件';
      els.progressSub.textContent = `共 ${total} 项 · 还没开始`;
    } else {
      els.progressMain.textContent = `已完成 ${done} 项`;
      els.progressSub.textContent = `还剩 ${total - done} 项 · ${Math.round(pct * 100)}%`;
    }
  }

  function renderCalendar() {
    const y = ui.calYear;
    const m = ui.calMonth;
    els.calTitle.textContent = `${y}年${m}月`;
    const first = P.toDateStr(y, m, 1);
    const offset = (P.getWeekday(first) + 6) % 7; // 周一为一周的开始
    const start = P.addDays(first, -offset);
    const today = P.todayStr();
    const sel = ui.selectedDate;

    const marks = new Map();
    const addMark = (ds, done) => {
      let v = marks.get(ds);
      if (!v) { v = { total: 0, done: 0 }; marks.set(ds, v); }
      v.total += 1;
      if (done) v.done += 1;
    };
    const inRange = (ds) => ds >= start && ds <= end;
    const end = P.addDays(start, 41);

    for (const t of state.tasks) {
      if (inRange(t.date)) addMark(t.date, t.done);
    }
    for (const tpl of state.templates) {
      for (let i = 0; i < 42; i++) {
        const ds = P.addDays(start, i);
        if (ds < tpl.startDate) continue;
        if (!P.matchesRule(tpl.rule, ds)) continue;
        if (Array.isArray(tpl.skipDates) && tpl.skipDates.includes(ds)) continue;
        const hasInstance = state.tasks.some((t) => t.templateId === tpl.id && t.date === ds);
        if (!hasInstance) addMark(ds, false);
      }
    }

    let html = '';
    for (let i = 0; i < 42; i++) {
      const ds = P.addDays(start, i);
      const p = P.parseDateStr(ds);
      const cls = ['cal-day'];
      if (p.m !== m) cls.push('is-other');
      if (ds === today) cls.push('is-today');
      if (ds === sel) cls.push('is-selected');
      const mark = marks.get(ds);
      let dot = '';
      if (mark && mark.total > 0) {
        dot = `<span class="cal-dot${mark.done === mark.total ? ' is-done' : ''}"></span>`;
      }
      const label = `${p.m}月${p.d}日 周${P.weekdayCN(P.getWeekday(ds))}${ds === today ? '，今天' : ''}${mark && mark.total ? `，${mark.total} 项安排` : ''}${ds === sel ? '，已选中' : ''}`;
      html += `<button type="button" class="${cls.join(' ')}" data-date="${ds}" aria-label="${label}"${ds === sel ? ' aria-current="date"' : ''}>`
        + `<span class="cal-num">${p.d}</span>${dot}</button>`;
    }
    els.calGrid.innerHTML = html;
  }

  function renderStats() {
    const today = P.todayStr();
    const monday = P.mondayOf(today);
    const sunday = P.addDays(monday, 6);
    const doneDays = new Set();
    let weekDone = 0;
    for (const t of state.tasks) {
      if (!t.done || !t.completedAt) continue;
      const d = localDateFromISO(t.completedAt);
      if (!d) continue;
      doneDays.add(d);
      if (d >= monday && d <= sunday) weekDone += 1;
    }
    let streak = 0;
    let cursor = doneDays.has(today) ? today : P.addDays(today, -1);
    while (doneDays.has(cursor)) {
      streak += 1;
      cursor = P.addDays(cursor, -1);
    }
    els.statWeek.textContent = String(weekDone);
    els.statStreak.textContent = String(streak);
  }

  /* ------------------------------------------------------------------ *
   *  渲染：任务列表
   * ------------------------------------------------------------------ */

  function cmpPending(a, b) {
    const ka = taskSortKey(a);
    const kb = taskSortKey(b);
    if (ka.slot !== kb.slot) return ka.slot - kb.slot;
    if (ka.timed !== kb.timed) return ka.timed - kb.timed;
    if (ka.minutes !== kb.minutes) return ka.minutes - kb.minutes;
    if (a.priority !== b.priority) return b.priority - a.priority;
    return String(a.createdAt).localeCompare(String(b.createdAt));
  }

  function cmpOverdue(a, b) {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return cmpPending(a, b);
  }

  function taskHtml(t, overdue) {
    const done = !!t.done;
    const today = P.todayStr();
    const started = done || taskHasStarted(t);
    const tpl = t.templateId ? state.templates.find((x) => x.id === t.templateId) : null;
    const cls = ['task'];
    if (done) cls.push('is-done');
    if (t.priority === 2) cls.push('prio-urgent');
    else if (t.priority === 1) cls.push('prio-important');
    if (overdue) cls.push('is-overdue');

    const meta = [];
    if (t.time) {
      meta.push(`<span class="meta-item meta-time">${icon('clock')}<span>${esc(timeRangeLabel(t))}</span>${t.durationMin ? `<span class="meta-dur">${esc(formatDuration(t.durationMin))}</span>` : ''}</span>`);
    }
    const periods = P.normalizePeriods(t.periods || []);
    if (periods.length) meta.push(`<span class="meta-item meta-period">${icon('sun')}<span>${esc(P.formatPeriods(periods))}</span></span>`);
    if (t.priority === 2) meta.push('<span class="pill pill-urgent">紧急</span>');
    else if (t.priority === 1) meta.push('<span class="pill pill-important">重要</span>');
    if (tpl) meta.push(`<span class="meta-item meta-repeat">${icon('repeat')}<span>${esc(P.formatRule(tpl.rule))}</span></span>`);
    for (const tag of t.tags) meta.push(`<button type="button" class="tag tag-btn" data-search-tag="${esc(tag)}" title="按标签 #${esc(tag)} 查找">#${esc(tag)}</button>`);
    if (t.carriedFrom && t.carriedFrom !== t.date) {
      meta.push(`<span class="meta-item meta-carry">${icon('history')}<span>原定 ${esc(fmtMD(t.carriedFrom))}</span></span>`);
    }
    if (overdue) meta.push(`<span class="meta-item meta-overdue">逾期 ${P.diffDays(t.date, today)} 天</span>`);
    if (!done && !started) meta.push(`<span class="meta-item meta-locked" title="到安排时间后才能勾选完成">${icon('clock')}<span>未到时间，暂不可完成</span></span>`);
    if (t.remind && t.time) meta.push(`<span class="meta-item meta-bell" title="到点提醒">${icon('bell')}</span>`);

    const titleAttr = esc(t.title);
    const idAttr = esc(t.id);
    return `<li class="${cls.join(' ')}" data-id="${idAttr}">
  <button type="button" class="task-check${!done && !started ? ' is-locked' : ''}" role="checkbox" aria-checked="${done}" aria-label="${done ? '标记为未完成' : (!started ? '还没到安排时间，暂不能完成' : '标记为已完成')}：${titleAttr}" title="${done ? '标记为未完成' : (!started ? `未到安排时间（${esc(taskStartHint(t))}），到时间后才能完成` : '标记为已完成')}" data-action="toggle" data-id="${idAttr}">${!done && !started ? icon('clock') : icon('check')}</button>
  <div class="task-main">
    <div class="task-title">${esc(t.title)}</div>
    ${meta.length ? `<div class="task-meta">${meta.join('')}</div>` : ''}
    ${t.note ? `<div class="task-note">${esc(t.note)}</div>` : ''}
  </div>
  <div class="task-actions">
    ${overdue ? `<button type="button" class="task-carry" data-action="carry" data-id="${idAttr}" title="顺延到今天">${icon('arrow-right')}<span>顺延</span></button>` : ''}
    ${!done ? `<button type="button" class="task-postpone" data-action="postpone" data-id="${idAttr}" title="延后安排（快捷或自定义日期时间）" aria-label="延后：${titleAttr}">${icon('hourglass')}<span>延后</span></button>` : ''}
    <button type="button" class="task-act" data-action="edit" data-id="${idAttr}" title="编辑" aria-label="编辑：${titleAttr}">${icon('edit')}</button>
    <button type="button" class="task-act task-act-danger" data-action="delete" data-id="${idAttr}" title="删除" aria-label="删除：${titleAttr}">${icon('trash')}</button>
  </div>
</li>`;
  }

  function renderOverdue() {
    if (ui.planMode === 'week') {
      els.overdueSection.hidden = true;
      return;
    }
    const today = P.todayStr();
    const sel = ui.selectedDate;
    const list = sel === today
      ? state.tasks.filter((t) => !t.done && t.date < today && !t.templateId).sort(cmpOverdue)
      : [];
    if (!list.length) {
      els.overdueSection.hidden = true;
      els.overdueSection.innerHTML = '';
      return;
    }
    els.overdueSection.hidden = false;
    els.overdueSection.innerHTML = `<div class="overdue-head">
      <div class="overdue-title">${icon('history')}<span>遗留未完成</span><span class="overdue-badge">${list.length}</span></div>
      <button type="button" class="btn-carry-all" data-action="carry-all">全部顺延到今天</button>
    </div>
    <ul class="task-list">${list.map((t) => taskHtml(t, true)).join('')}</ul>`;
  }

  function upcomingHintHtml(afterDate, today) {
    const limit = P.addDays(afterDate, 45);
    const groups = new Map();
    for (const t of state.tasks) {
      if (t.done || t.date <= afterDate || t.date > limit) continue;
      groups.set(t.date, (groups.get(t.date) || 0) + 1);
    }
    if (!groups.size) return '';
    const days = Array.from(groups.keys()).sort().slice(0, 3);
    const items = days.map((d, i) => {
      const p = P.parseDateStr(d);
      const rel = relLabel(d, today);
      const label = (rel === '明天' || rel === '后天')
        ? `${rel} · ${p.m}月${p.d}日`
        : `${p.m}月${p.d}日 周${P.weekdayCN(P.getWeekday(d))}`;
      return `<button type="button" class="empty-next-btn${i === 0 ? ' is-main' : ''}" data-jump-date="${d}">`
        + `<span>${esc(label)}</span><span class="empty-next-count">${groups.get(d)} 项安排</span>${icon('arrow-right')}</button>`;
    }).join('');
    return `<div class="empty-upcoming"><div class="empty-upcoming-label">${icon('calendar')}<span>接下来有安排，数据都在</span></div><div class="empty-upcoming-list">${items}</div></div>`;
  }

  function renderDay() {
    const today = P.todayStr();
    const sel = ui.selectedDate;
    const dayTasks = state.tasks.filter((t) => t.date === sel);
    const pending = dayTasks.filter((t) => !t.done).sort(cmpPending);
    const done = dayTasks.filter((t) => t.done).sort(cmpPending);

    els.listTitle.textContent = sel === today ? '今日安排' : '当日安排';
    els.listCount.textContent = pending.length ? `${pending.length} 项待办` : '';

    els.dayList.innerHTML = pending.map((t) => taskHtml(t, false)).join('');
    els.dayList.hidden = pending.length === 0;

    if (!pending.length) {
      els.emptyDay.hidden = false;
      if (done.length) {
        els.emptyDay.innerHTML = `<div class="empty-art">${icon('check')}</div>`
          + '<div class="empty-title">这一天的安排全部完成</div>'
          + '<div class="empty-sub">做得好，记得给自己一点掌声。</div>';
      } else {
        els.emptyDay.innerHTML = `<div class="empty-art">${icon('sunrise')}</div>`
          + `<div class="empty-title">${sel === today ? '今天还是一张白纸' : '这一天还没有安排'}</div>`
          + '<div class="empty-sub">在上面写一句就好，比如「明天下午3点 牙医 #健康」。也可以点右上角问号查看写法。</div>'
          + upcomingHintHtml(sel, today);
      }
    } else {
      els.emptyDay.hidden = true;
      els.emptyDay.innerHTML = '';
    }

    if (done.length) {
      els.doneSection.hidden = false;
      els.doneCount.textContent = String(done.length);
      els.doneToggle.setAttribute('aria-expanded', String(ui.doneOpen));
      els.doneList.innerHTML = done.map((t) => taskHtml(t, false)).join('');
      els.doneList.hidden = !ui.doneOpen;
    } else {
      els.doneSection.hidden = true;
      els.doneList.innerHTML = '';
    }
  }

  function timelineTaskHtml(t) {
    const done = !!t.done;
    const started = done || taskHasStarted(t);
    const periods = P.normalizePeriods(t.periods || []);
    const cls = ['tl-task'];
    if (done) cls.push('is-done');
    if (!done && !started) cls.push('is-locked');
    if (t.priority === 2) cls.push('prio-urgent');
    else if (t.priority === 1) cls.push('prio-important');
    let badge = '';
    if (t.time) badge = `<span class="tl-task-badge">${esc(t.time)}</span>`;
    else if (periods.length > 1) badge = `<span class="tl-task-badge">${esc(P.formatPeriods(periods))}</span>`;
    if (t.time && t.endTime) badge += `<span class="tl-task-end">–${esc(t.endTime)}</span>`;
    if (t.time && t.durationMin) badge += `<span class="tl-task-dur">${esc(formatDuration(t.durationMin))}</span>`;
    const note = t.note ? `<span class="tl-task-note">${esc(t.note)}</span>` : '';
    return `<button type="button" class="${cls.join(' ')}" data-action="toggle" data-id="${esc(t.id)}" role="checkbox" aria-checked="${done}" title="${done ? '点击标记为未完成' : (!started ? `未到安排时间（${taskStartHint(t)}），到时间后才能完成` : '点击标记为已完成')}">`
      + `<span class="tl-task-check" aria-hidden="true">${done ? icon('check') : (!started ? icon('clock') : '')}</span>`
      + `<span class="tl-task-body"><span class="tl-task-title">${esc(t.title)}</span>${badge}${note}</span>`
      + '</button>';
  }

  /** 24 小时时间块：带具体时间的安排按开始/结束时间画在轨道上（无结束时间时按 20 分钟示意） */
  function renderTimeBlocks(dayTasks) {
    if (!els.timeBlocks) return;
    const blocks = [];
    for (const t of dayTasks) {
      if (!t.time) continue;
      const start = timeToMinutes(t.time);
      if (start == null) continue;
      let dur = Number(t.durationMin) || 0;
      if (dur < 1) dur = 20;
      let end = Math.min(1440, start + dur);
      if (end <= start) end = Math.min(1440, start + 20);
      blocks.push({ t, start, end });
    }
    if (!blocks.length) {
      els.timeBlocks.hidden = true;
      els.timeBlocks.innerHTML = '';
      return;
    }
    blocks.sort((a, b) => a.start - b.start || a.end - b.end);
    const laneEnds = [];
    for (const b of blocks) {
      let lane = laneEnds.findIndex((end) => b.start >= end);
      if (lane === -1) { lane = laneEnds.length; laneEnds.push(b.end); } else laneEnds[lane] = b.end;
      b.lane = lane;
    }
    const lanes = Math.max(laneEnds.length, 1);
    const ticks = [0, 3, 6, 9, 12, 15, 18, 21, 24];
    let html = `<div class="tb-head"><span class="tb-title">时间块</span><span class="tb-hint">${blocks.length} 项带时间的安排</span></div>`;
    html += '<div class="tb-track-wrap">';
    html += `<div class="tb-axis" aria-hidden="true">${ticks.map((h) => `<span class="tb-tick" style="left:${(h / 24 * 100).toFixed(2)}%">${String(h).padStart(2, '0')}:00</span>`).join('')}</div>`;
    html += `<div class="tb-track" style="height:${lanes * 30}px">`;
    for (const b of blocks) {
      const left = b.start / 1440 * 100;
      const width = (b.end - b.start) / 1440 * 100;
      const cls = ['tb-block'];
      if (b.t.done) cls.push('is-done');
      if (b.t.priority === 2) cls.push('prio-urgent');
      else if (b.t.priority === 1) cls.push('prio-important');
      const range = timeRangeLabel(b.t) + (b.t.durationMin ? ` · ${formatDuration(b.t.durationMin)}` : '');
      html += `<button type="button" class="${cls.join(' ')}" style="left:${left.toFixed(3)}%;width:${Math.max(width, 1.4).toFixed(3)}%;top:${b.lane * 30}px" data-action="toggle" data-id="${esc(b.t.id)}" role="checkbox" aria-checked="${!!b.t.done}" title="${esc(b.t.title)} · ${esc(range)}">`
        + `<span class="tb-block-title">${esc(b.t.title)}</span><span class="tb-block-time">${esc(range)}</span></button>`;
    }
    html += '</div></div>';
    els.timeBlocks.innerHTML = html;
    els.timeBlocks.hidden = false;
  }

  function renderTimeline() {
    const today = P.todayStr();
    const sel = ui.selectedDate;
    const dayTasks = state.tasks.filter((t) => t.date === sel);
    els.timelineTitle.textContent = sel === today ? '今日时间线' : '当日时间线';
    els.timelineList.innerHTML = '';
    renderTimeBlocks(dayTasks);

    if (!dayTasks.length) {
      els.timelineEmpty.hidden = false;
      els.timelineList.hidden = true;
      els.timelineCount.textContent = '';
      return;
    }
    els.timelineEmpty.hidden = true;
    els.timelineList.hidden = false;

    const slotMap = new Map();
    const unscheduled = [];
    const mappedIds = new Set();
    for (const t of dayTasks) {
      const slots = taskTimelineSlots(t);
      if (slots.length) {
        mappedIds.add(t.id);
        for (const key of slots) {
          if (!slotMap.has(key)) slotMap.set(key, []);
          const arr = slotMap.get(key);
          if (!arr.includes(t)) arr.push(t);
        }
      } else {
        unscheduled.push(t);
      }
    }

    const items = [];
    for (const def of CORE_TIMELINE_SLOTS) {
      const arr = slotMap.get(def.key) || [];
      if (ALWAYS_TIMELINE_KEYS.includes(def.key) || arr.length) {
        items.push({ key: def.key, label: def.label, range: def.range, tasks: arr.slice().sort(cmpPending) });
      }
    }
    if (unscheduled.length) {
      items.push({ key: '__unscheduled', label: '未定时段', range: '灵活安排', tasks: unscheduled.slice().sort(cmpPending) });
    }

    const countParts = [];
    if (mappedIds.size) countParts.push(`${mappedIds.size} 项已排入时段`);
    if (unscheduled.length) countParts.push(`${unscheduled.length} 项未定时段`);
    els.timelineCount.textContent = countParts.join(' · ');

    els.timelineList.innerHTML = items.map((item) => {
      const hasTasks = item.tasks.length > 0;
      const allDone = hasTasks && item.tasks.every((t) => t.done);
      const cls = ['tl-item'];
      if (!hasTasks) cls.push('is-empty');
      if (allDone) cls.push('is-complete');
      if (item.key === '全天') cls.push('is-allday');
      if (item.key === '__unscheduled') cls.push('is-unscheduled');
      const content = hasTasks
        ? item.tasks.map(timelineTaskHtml).join('')
        : '<span class="tl-empty-text">空闲</span>';
      return `<li class="${cls.join(' ')}" data-slot="${esc(item.key)}">`
        + `<div class="tl-when"><span class="tl-slot">${esc(item.label)}</span><span class="tl-range">${esc(item.range)}</span></div>`
        + '<div class="tl-axis" aria-hidden="true"><span class="tl-dot"></span></div>'
        + `<div class="tl-content">${content}</div>`
        + '</li>';
    }).join('');
  }

  /* ------------------------------------------------------------------ *
   *  全局搜索与筛选
   * ------------------------------------------------------------------ */

  function refreshSearchTagOptions() {
    if (!els.searchTag) return;
    const tags = [];
    for (const t of state.tasks) for (const tag of t.tags || []) if (!tags.includes(tag)) tags.push(tag);
    tags.sort((a, b) => a.localeCompare(b, 'zh-CN'));
    if (ui.search.tag && !tags.includes(ui.search.tag)) tags.push(ui.search.tag);
    const html = ['<option value="">全部标签</option>']
      .concat(tags.map((tag) => `<option value="${esc(tag)}">#${esc(tag)}</option>`)).join('');
    els.searchTag.innerHTML = html;
    els.searchTag.value = ui.search.tag || '';
  }

  function taskMatchesSearch(t) {
    const s = ui.search;
    if (s.status === 'pending' && t.done) return false;
    if (s.status === 'done' && !t.done) return false;
    if (s.priority === 'high' && !(t.priority >= 1)) return false;
    if (s.priority === 'urgent' && t.priority !== 2) return false;
    if (s.tag && !(t.tags || []).includes(s.tag)) return false;
    const today = P.todayStr();
    if (s.range === 'today' && t.date !== today) return false;
    if (s.range === 'week') {
      const mon = P.mondayOf(today);
      if (t.date < mon || t.date > P.addDays(mon, 6)) return false;
    }
    if (s.range === 'month') {
      const tp = P.parseDateStr(today);
      const dp = P.parseDateStr(t.date);
      if (dp.y !== tp.y || dp.m !== tp.m) return false;
    }
    if (s.range === 'future' && t.date < today) return false;
    if (s.range === 'past' && t.date >= today) return false;
    if (s.range === 'overdue' && !(t.date < today && !t.done)) return false;
    const q = (s.query || '').trim().toLowerCase();
    if (q) {
      const hay = [t.title, t.note || '', (t.tags || []).join(' '), t.date, t.time || '', t.endTime || ''].join(' ').toLowerCase();
      for (const raw of q.split(/\s+/)) {
        const needle = raw.replace(/^#/, '');
        if (needle && !hay.includes(needle)) return false;
      }
    }
    return true;
  }

  function filteredSearchTasks() {
    return state.tasks.filter(taskMatchesSearch).slice().sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return cmpPending(a, b);
    });
  }

  function renderSearch() {
    if (!els.searchDialog || !els.searchDialog.open) return;
    refreshSearchTagOptions();
    if (els.searchInput.value !== (ui.search.query || '')) els.searchInput.value = ui.search.query || '';
    els.searchTag.value = ui.search.tag || '';
    els.searchRange.value = ui.search.range || 'all';
    for (const btn of $$('[data-search-status]', els.searchStatus)) btn.setAttribute('aria-pressed', String(btn.dataset.searchStatus === ui.search.status));
    for (const btn of $$('[data-search-priority]', els.searchPriority)) btn.setAttribute('aria-pressed', String(btn.dataset.searchPriority === ui.search.priority));

    const all = filteredSearchTasks();
    const doneN = all.filter((t) => t.done).length;
    const shown = all.slice(0, 200);
    let summary = all.length
      ? `共 ${all.length} 项 · 待办 ${all.length - doneN} · 已完成 ${doneN}`
      : '没有符合条件的安排';
    if (all.length > shown.length) summary += `（仅显示前 ${shown.length} 项，可继续输入关键词缩小范围）`;
    els.searchSummary.textContent = summary;
    if (els.searchExportBtn) els.searchExportBtn.disabled = all.length === 0;

    if (!shown.length) {
      els.searchResults.innerHTML = '<div class="search-empty"><div class="search-empty-title">没有找到安排</div><div class="search-empty-sub">换一个关键词，或把筛选条件改成「全部」。</div></div>';
      return;
    }
    const groups = new Map();
    for (const t of shown) {
      if (!groups.has(t.date)) groups.set(t.date, []);
      groups.get(t.date).push(t);
    }
    const today = P.todayStr();
    let html = '';
    for (const [dateStr, list] of groups) {
      const pendingN = list.filter((t) => !t.done).length;
      html += `<section class="search-group">
  <button type="button" class="search-group-head" data-search-date="${esc(dateStr)}" title="在日视图中查看这一天">
    <span class="search-group-date">${esc(fmtFull(dateStr))}${dateStr === today ? ' · 今天' : ''}</span>
    <span class="search-group-count">${pendingN ? `${pendingN} 项待办` : '全部完成'}${list.length > pendingN ? ` · 共 ${list.length} 项` : ''}${icon('arrow-right')}</span>
  </button>
  <ul class="search-list">`;
      for (const t of list) {
        const tpl = t.templateId ? state.templates.find((x) => x.id === t.templateId) : null;
        const meta = [];
        if (t.time) meta.push(`<span class="meta-item">${icon('clock')}<span>${esc(timeRangeLabel(t))}</span>${t.durationMin ? `<span class="meta-dur">${esc(formatDuration(t.durationMin))}</span>` : ''}</span>`);
        if (t.priority === 2) meta.push('<span class="pill pill-urgent">紧急</span>');
        else if (t.priority === 1) meta.push('<span class="pill pill-important">重要</span>');
        if (tpl) meta.push(`<span class="meta-item">${icon('repeat')}<span>${esc(P.formatRule(tpl.rule))}</span></span>`);
        for (const tag of t.tags || []) meta.push(`<span class="tag">#${esc(tag)}</span>`);
        const titleAttr = esc(t.title);
        const searchStarted = t.done || taskHasStarted(t);
        html += `<li class="search-item${t.done ? ' is-done' : ''}">
  <button type="button" class="search-check${!t.done && !searchStarted ? ' is-locked' : ''}" role="checkbox" aria-checked="${!!t.done}" aria-label="${t.done ? '标记为未完成' : (!searchStarted ? '还没到安排时间，暂不能完成' : '标记为已完成')}：${titleAttr}" title="${t.done ? '标记为未完成' : (!searchStarted ? `未到安排时间（${esc(taskStartHint(t))}）` : '标记为已完成')}" data-action="toggle" data-id="${esc(t.id)}">${!t.done && !searchStarted ? icon('clock') : (t.done ? icon('check') : '')}</button>
  <div class="search-main">
    <button type="button" class="search-title" data-search-jump="${esc(t.id)}" title="查看这一天">${esc(t.title)}</button>
    ${meta.length ? `<div class="search-meta">${meta.join('')}</div>` : ''}
    ${t.note ? `<div class="search-note">${esc(t.note)}</div>` : ''}
  </div>
  ${t.done ? '' : `<button type="button" class="task-act" data-action="postpone" data-id="${esc(t.id)}" aria-label="延后：${titleAttr}" title="延后安排">${icon('hourglass')}</button>`}
  <button type="button" class="task-act" data-action="edit" data-id="${esc(t.id)}" aria-label="编辑：${titleAttr}" title="编辑">${icon('edit')}</button>
</li>`;
      }
      html += '</ul></section>';
    }
    els.searchResults.innerHTML = html;
  }

  function openSearch(opts) {
    const options = opts || {};
    if (options.reset) ui.search = { query: '', status: 'all', priority: 'all', tag: '', range: 'all' };
    if (options.tag !== undefined) ui.search.tag = options.tag || '';
    if (options.query !== undefined) ui.search.query = options.query;
    if (!els.searchDialog.open) els.searchDialog.showModal();
    renderSearch();
    setTimeout(() => {
      try { els.searchInput.focus(); if (options.select) els.searchInput.select(); } catch (err) { /* ignore */ }
    }, 30);
  }

  function closeSearch() {
    if (els.searchDialog && els.searchDialog.open) els.searchDialog.close();
  }

  function jumpFromSearch(id) {
    const t = findTask(id);
    if (!t) return;
    closeSearch();
    ui.planMode = 'day';
    applyPlanMode();
    selectDate(t.date);
  }

  function csvCell(v) {
    const s = String(v == null ? '' : v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  function exportSearchCsv() {
    const list = filteredSearchTasks();
    if (!list.length) return;
    const prioText = (p) => (p === 2 ? '紧急' : p === 1 ? '重要' : '普通');
    const header = ['标题', '日期', '开始时间', '结束时间', '时长(分钟)', '优先级', '标签', '备注', '已完成', '完成时间', '重复', '原定日期'];
    const rows = [header.join(',')];
    for (const t of list) {
      const tpl = t.templateId ? state.templates.find((x) => x.id === t.templateId) : null;
      rows.push([
        t.title, t.date, t.time || '', t.endTime || '', t.durationMin || '', prioText(t.priority),
        (t.tags || []).join(' '), t.note || '', t.done ? '是' : '否', t.completedAt || '',
        tpl ? P.formatRule(tpl.rule) : '', t.carriedFrom || '',
      ].map(csvCell).join(','));
    }
    try {
      const blob = new Blob([`\uFEFF${rows.join('\r\n')}`], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `日序-筛选结果-${P.todayStr()}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast(`已导出 ${list.length} 条筛选结果（CSV）`, { duration: 3000, iconName: 'download' });
    } catch (err) {
      showToast('导出筛选结果失败');
    }
  }

  /* ------------------------------------------------------------------ *
   *  周视图
   * ------------------------------------------------------------------ */

  function applyPlanMode() {
    const week = ui.planMode === 'week';
    if (els.weekView) els.weekView.hidden = !week;
    if (els.quickAddSection) els.quickAddSection.hidden = week;
    if (els.tasksPanel) els.tasksPanel.hidden = week;
    if (els.timelineSection) els.timelineSection.hidden = week;
    if (els.viewDayBtn) {
      els.viewDayBtn.classList.toggle('is-active', !week);
      els.viewDayBtn.setAttribute('aria-pressed', String(!week));
    }
    if (els.viewWeekBtn) {
      els.viewWeekBtn.classList.toggle('is-active', week);
      els.viewWeekBtn.setAttribute('aria-pressed', String(week));
    }
    if (week) { els.overdueSection.hidden = true; renderWeek(); }
  }

  function setPlanMode(mode) {
    const next = mode === 'week' ? 'week' : 'day';
    if (ui.planMode === next) { applyPlanMode(); return; }
    ui.planMode = next;
    applyPlanMode();
    renderAll();
  }

  function renderWeek() {
    if (!els.weekView || !els.weekGrid) return;
    if (ui.planMode !== 'week') return;
    const today = P.todayStr();
    const selected = ui.selectedDate;
    const monday = P.mondayOf(selected);
    const sunday = P.addDays(monday, 6);
    for (let i = 0; i < 7; i++) ensureForDate(P.addDays(monday, i));
    const mp = P.parseDateStr(monday);
    const sp = P.parseDateStr(sunday);
    const sameMonth = mp.m === sp.m;
    els.weekTitle.textContent = monday === P.mondayOf(today) ? '本周安排' : '周视图';
    els.weekRange.textContent = `${mp.y}年${mp.m}月${mp.d}日 – ${sameMonth ? '' : `${sp.m}月`}${sp.d}日 · 第 ${P.isoWeek(monday)} 周`;
    els.weekThis.disabled = monday === P.mondayOf(today) && selected === today;

    let weekTotal = 0;
    let weekDone = 0;
    let html = '';
    for (let i = 0; i < 7; i++) {
      const ds = P.addDays(monday, i);
      const dp = P.parseDateStr(ds);
      const tasks = state.tasks.filter((t) => t.date === ds);
      const pending = tasks.filter((t) => !t.done).sort(cmpPending);
      const done = tasks.filter((t) => t.done).sort(cmpPending);
      weekTotal += tasks.length;
      weekDone += done.length;
      const cls = ['week-col'];
      if (ds === today) cls.push('is-today');
      if (ds === selected) cls.push('is-selected');
      html += `<div class="${cls.join(' ')}" data-week-col="${ds}">
  <button type="button" class="week-col-head" data-week-date="${ds}" title="查看并编辑 ${esc(fmtFull(ds))}">
    <span class="week-col-dow">周${P.weekdayCN(P.getWeekday(ds))}${ds === today ? ' · 今天' : ''}</span>
    <span class="week-col-num">${dp.m}月${dp.d}日</span>
    <span class="week-col-count">${tasks.length ? `${done.length}/${tasks.length}` : '空闲'}</span>
  </button>
  <div class="week-col-body">`;
      if (!tasks.length) {
        html += '<div class="week-col-empty">暂无安排</div>';
      } else {
        for (const t of pending.concat(done)) {
          const periods = P.normalizePeriods(t.periods || []);
          const timeText = t.time ? timeRangeLabel(t) : (periods.length ? P.formatPeriods(periods) : '');
          const tCls = ['week-task'];
          const weekStarted = t.done || taskHasStarted(t);
          if (t.done) tCls.push('is-done');
          if (!t.done && !weekStarted) tCls.push('is-locked');
          if (t.priority === 2) tCls.push('prio-urgent');
          else if (t.priority === 1) tCls.push('prio-important');
          html += `<button type="button" class="${tCls.join(' ')}" data-action="toggle" data-id="${esc(t.id)}" role="checkbox" aria-checked="${!!t.done}" title="${esc(t.title)}${t.note ? ` · ${esc(t.note)}` : ''}（${t.done ? '点击标记未完成' : (weekStarted ? '点击标记完成' : `未到时间（${esc(taskStartHint(t))}），暂不可完成`)}）">
    <span class="week-task-check" aria-hidden="true">${t.done ? icon('check') : (!weekStarted ? icon('clock') : '')}</span>
    <span class="week-task-main">
      <span class="week-task-title">${esc(t.title)}</span>
      ${timeText ? `<span class="week-task-time">${esc(timeText)}</span>` : ''}
    </span>
  </button>`;
        }
      }
      html += `<button type="button" class="week-add-btn" data-week-date="${ds}">${icon('plus')}<span>添加/查看</span></button>`;
      html += '</div></div>';
    }
    els.weekGrid.innerHTML = html;
    const pct = weekTotal ? Math.round(weekDone / weekTotal * 100) : 0;
    els.weekSummary.innerHTML = `<span class="week-summary-text">本周完成 <b>${weekDone}</b> / ${weekTotal} 项</span>`
      + `<span class="week-summary-bar" aria-hidden="true"><span style="width:${pct}%"></span></span>`
      + `<span class="week-summary-pct">${weekTotal ? `${pct}%` : '本周还没有安排'}</span>`;
  }

  function updateNotifyIndicator() {
    if (!els.notifyDot) return;
    if (backend.available) {
      els.notifyDot.hidden = true;
      els.notifyBtn.title = state.settings.reminders ? '提醒设置（托盘守护中，已开启）' : '提醒设置（已关闭）';
      return;
    }
    const supported = 'Notification' in window;
    const needsPermission = !!state.settings.reminders && supported && Notification.permission !== 'granted';
    els.notifyDot.hidden = !needsPermission;
    if (!state.settings.reminders) els.notifyBtn.title = '提醒设置（已关闭）';
    else if (!supported) els.notifyBtn.title = '提醒设置（仅应用内提醒）';
    else if (needsPermission) els.notifyBtn.title = '提醒设置（仅应用内提醒，点击可开启系统通知）';
    else els.notifyBtn.title = '提醒设置（系统通知已开启）';
  }

  /* ------------------------------------------------------------------ *
   *  个人提醒栏目（独立清单：不计入日期、今日进度、时间线、遗留与统计）
   * ------------------------------------------------------------------ */

  function findReminder(id) {
    return state.reminders.find((r) => r.id === id) || null;
  }

  function updateReminderAddBtn() {
    if (els.reminderAddBtn) els.reminderAddBtn.disabled = !els.reminderInput.value.trim();
  }

  function reminderItemHtml(r) {
    const label = esc(r.text.replace(/\s+/g, ' '));
    return `<li class="reminder-item${r.done ? ' is-done' : ''}" data-id="${esc(r.id)}">`
      + `<button type="button" class="reminder-check" role="checkbox" aria-checked="${r.done}" data-reminder-action="toggle" data-id="${esc(r.id)}" aria-label="${r.done ? '标记为未完成' : '标记为已完成'}：${label}">${r.done ? icon('check') : ''}</button>`
      + `<div class="reminder-text">${esc(r.text)}</div>`
      + '<div class="reminder-actions">'
      + `<button type="button" class="task-act" data-reminder-action="edit" data-id="${esc(r.id)}" title="编辑提醒" aria-label="编辑提醒：${label}">${icon('edit')}</button>`
      + `<button type="button" class="task-act task-act-danger" data-reminder-action="delete" data-id="${esc(r.id)}" title="删除提醒" aria-label="删除提醒：${label}">${icon('trash')}</button>`
      + '</div></li>';
  }

  function renderReminderBadge() {
    const pending = state.reminders.filter((r) => !r.done).length;
    els.navReminderBadge.hidden = pending === 0;
    els.navReminderBadge.textContent = pending > 99 ? '99+' : String(pending);
    els.navReminders.setAttribute('aria-label', pending ? `提醒，${pending} 件待做` : '提醒');
  }

  function renderReminders() {
    const all = state.reminders;
    const pending = all.filter((r) => !r.done).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const done = all.filter((r) => r.done).sort((a, b) => String(b.completedAt || '').localeCompare(String(a.completedAt || '')));

    els.reminderPendingNum.textContent = String(pending.length);
    els.reminderSummarySub.textContent = all.length ? `已完成 ${done.length} 件` : '还没有提醒';
    els.reminderList.innerHTML = pending.map(reminderItemHtml).join('');
    els.reminderList.hidden = pending.length === 0;

    if (!pending.length) {
      els.reminderEmpty.hidden = false;
      if (!all.length) {
        els.reminderEmptyTitle.textContent = '提醒清单还是空的';
        els.reminderEmptySub.textContent = '把脑子里挂着的事写在这里，不用管日期，也不用放进今天的计划。';
      } else {
        els.reminderEmptyTitle.textContent = '没有待做的提醒了';
        els.reminderEmptySub.textContent = `已完成 ${done.length} 件。还有要记的事，随时写在上面的输入框里。`;
      }
    } else {
      els.reminderEmpty.hidden = true;
    }

    if (done.length) {
      els.reminderDoneSection.hidden = false;
      els.reminderDoneCount.textContent = String(done.length);
      els.reminderDoneToggle.setAttribute('aria-expanded', String(ui.remindersDoneOpen));
      els.reminderDoneList.innerHTML = done.map(reminderItemHtml).join('');
      els.reminderDoneList.hidden = !ui.remindersDoneOpen;
    } else {
      els.reminderDoneSection.hidden = true;
      els.reminderDoneList.innerHTML = '';
    }
    renderReminderBadge();
  }

  function applyView(focus) {
    const reminders = ui.view === 'reminders';
    els.app.classList.toggle('is-reminders', reminders);
    els.planView.hidden = reminders;
    els.remindersView.hidden = !reminders;
    els.sideReminderNote.hidden = !reminders;
    els.navPlan.classList.toggle('is-active', !reminders);
    els.navReminders.classList.toggle('is-active', reminders);
    if (reminders) {
      els.navReminders.setAttribute('aria-current', 'page');
      els.navPlan.removeAttribute('aria-current');
      renderReminders();
    } else {
      els.navPlan.setAttribute('aria-current', 'page');
      els.navReminders.removeAttribute('aria-current');
    }
    if (focus) {
      setTimeout(() => {
        try {
          if (reminders) els.reminderInput.focus();
          else if (state.settings.inputMode === 'quick') els.quickInput.focus();
          else els.detailTitle.focus();
        } catch (err) { /* ignore */ }
      }, 30);
    }
  }

  function setView(view, focus) {
    const next = view === 'reminders' ? 'reminders' : 'plan';
    if (next === ui.view) {
      if (focus) applyView(true);
      return;
    }
    ui.view = next;
    applyView(focus);
    if (next === 'plan') renderAll();
  }

  function addReminder() {
    const text = els.reminderInput.value.trim();
    if (!text) {
      showToast('先写下要提醒自己的事');
      els.reminderInput.focus();
      return;
    }
    const stamp = nowIso();
    state.reminders.push({
      id: uid('rm'),
      text: text.slice(0, 300),
      done: false,
      completedAt: null,
      createdAt: stamp,
      updatedAt: stamp,
    });
    save();
    els.reminderInput.value = '';
    updateReminderAddBtn();
    renderReminders();
    els.reminderInput.focus();
  }

  function toggleReminder(id) {
    const r = findReminder(id);
    if (!r) return;
    const stamp = nowIso();
    r.done = !r.done;
    r.completedAt = r.done ? stamp : null;
    r.updatedAt = stamp;
    save();
    renderReminders();
  }

  function closeReminderEdit() {
    ui.editingReminderId = null;
    if (els.reminderDialog && els.reminderDialog.open) els.reminderDialog.close();
  }

  function openReminderEdit(id) {
    const r = findReminder(id);
    if (!r) return;
    ui.editingReminderId = id;
    els.reminderEditText.value = r.text;
    if (!els.reminderDialog.open) els.reminderDialog.showModal();
    setTimeout(() => {
      try { els.reminderEditText.focus(); els.reminderEditText.select(); } catch (err) { /* ignore */ }
    }, 30);
  }

  function saveReminderEdit(e) {
    if (e) e.preventDefault();
    const r = findReminder(ui.editingReminderId);
    if (!r) { closeReminderEdit(); return; }
    const text = els.reminderEditText.value.trim();
    if (!text) {
      showToast('提醒内容不能为空');
      els.reminderEditText.focus();
      return;
    }
    if (text !== r.text) {
      r.text = text.slice(0, 300);
      r.updatedAt = nowIso();
      save();
    }
    closeReminderEdit();
    renderReminders();
  }

  function deleteReminderFlow(id) {
    const r = findReminder(id);
    if (!r) return;
    const short = r.text.length > 14 ? `${r.text.slice(0, 14)}…` : r.text;
    closeReminderEdit();
    withUndo(`已删除提醒「${short}」`, () => {
      state.reminders = state.reminders.filter((x) => x.id !== id);
    });
  }

  function handleReminderAction(e) {
    const btn = e.target.closest('[data-reminder-action]');
    if (!btn) return;
    const id = btn.dataset.id;
    const action = btn.dataset.reminderAction;
    if (action === 'toggle') toggleReminder(id);
    else if (action === 'edit') openReminderEdit(id);
    else if (action === 'delete') deleteReminderFlow(id);
  }

  function renderAll() {
    ensureForDate(P.todayStr());
    ensureForDate(ui.selectedDate);
    if (els.pastDayNote) {
      els.pastDayNote.hidden = !(ui.planMode !== 'week' && ui.selectedDate < P.todayStr());
    }
    renderHero();
    renderCalendar();
    renderStats();
    renderScore();
    renderOverdue();
    renderDay();
    renderTimeline();
    if (ui.planMode === 'week') renderWeek();
    if (els.searchDialog && els.searchDialog.open) renderSearch();
    updateNotifyIndicator();
    renderReminderBadge();
    if (ui.view === 'reminders') renderReminders();
    ui.reachSig = pendingReachSignature(new Date());
  }

  /* ------------------------------------------------------------------ *
   *  延后安排：快捷 / 自定义，可撤销；重复系列只挪这一次
   * ------------------------------------------------------------------ */

  function localDateTimeMs(dateStr, timeStr) {
    const dp = P.parseDateStr(dateStr);
    const parts = String(timeStr || '00:00').split(':').map(Number);
    return new Date(dp.y, dp.m - 1, dp.d, parts[0] || 0, parts[1] || 0, 0, 0).getTime();
  }

  /** 一条安排的“到达可完成”时刻：有具体时间按当天该时刻；没有具体时间按计划当天 00:00（即当天已到） */
  function taskStartMs(t) {
    if (!t || !isValidDateStr(t.date)) return NaN;
    if (t.time && isValidTimeStr(t.time)) return localDateTimeMs(t.date, t.time);
    const dp = P.parseDateStr(t.date);
    return new Date(dp.y, dp.m - 1, dp.d, 0, 0, 0, 0).getTime();
  }

  /** 未到安排时间（未来日期，或今天但具体时刻还没到）时返回 false，不允许勾选完成 */
  function taskHasStarted(t, now) {
    const start = taskStartMs(t);
    if (!Number.isFinite(start)) return true;
    return (now ? now.getTime() : Date.now()) >= start;
  }

  function taskStartHint(t) {
    if (t.time && isValidTimeStr(t.time)) return `${fmtMD(t.date)} ${t.time}`;
    return `${fmtMD(t.date)}（全天）`;
  }

  /** 未完成任务的“可完成/未到时间”状态签名；tick 比对它来在跨过开始时刻后自动解锁界面 */
  function pendingReachSignature(now) {
    let sig = '';
    for (const t of state.tasks) {
      if (!t || t.done) continue;
      sig += t.id + (taskHasStarted(t, now) ? '1' : '0') + ';';
    }
    return sig;
  }

  function clockFromMs(ms) {
    const d = new Date(ms);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function dateFromMs(ms) {
    const d = new Date(ms);
    return P.toDateStr(d.getFullYear(), d.getMonth() + 1, d.getDate());
  }

  /** 保持原时长，按新的开始时间算出新的结束时间（可跨午夜） */
  function shiftedEndTime(timeStr, durationMin) {
    const start = timeToMinutes(timeStr);
    if (start == null || !durationMin) return '';
    let end = (start + durationMin) % 1440;
    return `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
  }

  function postponeByDays(t, days) {
    const today = P.todayStr();
    const base = t.date > today ? t.date : today;
    return { date: P.addDays(base, days), time: t.time || '' };
  }

  function postponeByMinutes(t, minutes) {
    if (!t.time) return null;
    const nowMinute = Math.floor(Date.now() / 60000) * 60000;
    const base = Math.max(nowMinute, localDateTimeMs(t.date, t.time));
    const target = base + minutes * 60000;
    return { date: dateFromMs(target), time: clockFromMs(target) };
  }

  function openPostpone(id) {
    const t = findTask(id);
    if (!t) return;
    if (t.done) {
      showToast('这条安排已完成；如要改期，请先取消完成', { duration: 3000 });
      return;
    }
    ui.postponeId = id;
    const periods = P.normalizePeriods(t.periods || []);
    const whenText = t.time ? timeRangeLabel(t) : (periods.length ? P.formatPeriods(periods) : '未定时段');
    els.postponeTaskTitle.textContent = t.title;
    els.postponeTaskMeta.textContent = `当前：${fmtFull(t.date)} · ${whenText}${t.note ? ` · ${t.note.split('\n')[0].slice(0, 36)}` : ''}`;
    const today = P.todayStr();
    const baseDate = t.date > today ? t.date : today;
    els.postponeDate.value = P.addDays(baseDate, 1);
    els.postponeTime.value = t.time || '';
    for (const btn of $$('[data-postpone-min]', els.postponeQuick)) btn.hidden = !t.time;
    els.postponeQuickHint.textContent = t.time
      ? '按原安排时间往后推；快捷按钮点一下立即生效，可撤销。每次延后记一次推迟（评分 −1）。'
      : '这条没有具体时间，按天延后；也可以填写自定义日期（并可补上具体时间）。每次延后记一次推迟（评分 −1）。';
    els.postponeHint.textContent = t.templateId
      ? '这是重复系列的一次安排：延后只挪这一次，并从系列中跳过原日期，其他日期不受影响。'
      : '延后只改这一条安排，并重置到点提醒；确认后提示条上可以“撤销”。';
    els.postponeError.textContent = '';
    els.postponeError.hidden = true;
    if (!els.postponeDialog.open) els.postponeDialog.showModal();
    setTimeout(() => { try { els.postponeDate.focus(); } catch (err) { /* ignore */ } }, 30);
  }

  function closePostponeDialog() {
    if (els.postponeDialog.open) els.postponeDialog.close();
    ui.postponeId = null;
  }

  /**
   * 把任务挪到新的日期/时间。每次调用追加一条 postponeLog（评分用）；
   * 重复实例会被从系列中分离，原日期写入模板 skipDates，整次操作可撤销。
   */
  function applyPostpone(target, newDate, newTime) {
    if (!target) return;
    const oldDate = target.date;
    const oldTime = target.time || '';
    const dur = Number(target.durationMin) || 0;
    const timeStr = newTime && isValidTimeStr(newTime) ? newTime : '';
    let newEnd = '';
    let newDur = 0;
    if (timeStr) {
      if (dur > 0) { newEnd = shiftedEndTime(timeStr, dur); newDur = dur; }
      else if (oldTime && timeStr === oldTime && target.endTime) { newEnd = target.endTime; newDur = target.durationMin || 0; }
    }
    const ends = normalizeEndTime(timeStr, newEnd, newDur);
    const stamp = nowIso();
    const whenLabel = `${fmtMD(newDate)}${timeStr ? ` ${timeStr}${ends.endTime ? `–${ends.endTime}` : ''}` : ''}`;
    withUndo(`已延后「${target.title}」到 ${whenLabel}（推迟 −1 分）`, () => {
      const cur = findTask(target.id);
      if (!cur) return;
      cur.postponeLog = (Array.isArray(cur.postponeLog) ? cur.postponeLog : []).concat([stamp]).slice(-60);
      cur.date = newDate;
      cur.time = timeStr;
      cur.endTime = ends.endTime;
      cur.durationMin = ends.durationMin;
      cur.remindedAt = null;
      cur.snoozedUntil = null;
      cur.updatedAt = stamp;
      if (cur.templateId) {
        const tpl = state.templates.find((x) => x.id === cur.templateId);
        if (tpl) {
          const skip = Array.isArray(tpl.skipDates) ? tpl.skipDates.slice() : [];
          if (!skip.includes(oldDate)) skip.push(oldDate);
          tpl.skipDates = skip;
          tpl.updatedAt = stamp;
        }
        cur.templateId = null;
      }
    }, 9000);
    closePostponeDialog();
  }

  function postponeQuick(kind, amount) {
    const t = findTask(ui.postponeId);
    if (!t) { closePostponeDialog(); return; }
    let target;
    if (kind === 'minutes') {
      target = postponeByMinutes(t, amount);
      if (!target) { showToast('这条安排没有具体时间，请按天延后或自定义日期'); return; }
    } else {
      target = postponeByDays(t, amount);
    }
    applyPostpone(t, target.date, target.time);
  }

  function submitPostponeCustom() {
    const t = findTask(ui.postponeId);
    if (!t) { closePostponeDialog(); return; }
    const date = els.postponeDate.value;
    const time = els.postponeTime.value || '';
    const fail = (msg, focusEl) => {
      els.postponeError.textContent = msg;
      els.postponeError.hidden = false;
      showToast(msg, { duration: 3000 });
      if (focusEl) { try { focusEl.focus(); } catch (err) { /* ignore */ } }
    };
    if (!isValidDateStr(date)) { fail('请选择延后到的日期', els.postponeDate); return; }
    if (time && !isValidTimeStr(time)) { fail('时间格式不正确', els.postponeTime); return; }
    const now = new Date();
    const nowMinute = Math.floor(now.getTime() / 60000) * 60000;
    if (t.time || time) {
      if (!time) { fail('原安排有时间，请同时选择延后到的时间', els.postponeTime); return; }
      const targetMs = localDateTimeMs(date, time);
      const originalStart = t.time ? localDateTimeMs(t.date, t.time) : localDateTimeMs(t.date, '00:00');
      if (targetMs <= originalStart) { fail('延后后的时间要晚于原定时间', els.postponeTime); return; }
      if (targetMs < nowMinute) { fail('延后后的时间不能早于现在', els.postponeTime); return; }
    } else {
      if (date <= t.date) { fail('延后后的日期要晚于原定日期', els.postponeDate); return; }
      if (date < P.todayStr(now)) { fail('延后后的日期不能早于今天', els.postponeDate); return; }
    }
    applyPostpone(t, date, time);
  }

  /* ------------------------------------------------------------------ *
   *  近 7 天评分：按时完成 +2；逾期补完 0；未完成 −2；每次推迟 −1
   * ------------------------------------------------------------------ */

  function formatSigned(n) {
    const v = Math.round(Number(n) || 0);
    if (v > 0) return `+${v}`;
    if (v < 0) return `−${Math.abs(v)}`;
    return '0';
  }

  /** 一条安排的“截止时刻”：有结束时间按结束时间（可跨午夜）；否则有开始时间按开始时间；没时间按当天 24:00 前 */
  function taskScoringDueMs(t) {
    if (!t || !isValidDateStr(t.date)) return NaN;
    const dp = P.parseDateStr(t.date);
    if (t.time && isValidTimeStr(t.time)) {
      const start = localDateTimeMs(t.date, t.time);
      if (t.endTime && isValidTimeStr(t.endTime)) {
        let end = localDateTimeMs(t.date, t.endTime);
        if (end <= start) end += 24 * 60 * 60 * 1000;
        return end;
      }
      return start;
    }
    return new Date(dp.y, dp.m - 1, dp.d, 23, 59, 59, 999).getTime();
  }

  function computeScoreReport(now) {
    const nowDate = now || new Date();
    const nowMs = nowDate.getTime();
    const today = P.todayStr(nowDate);
    const days = [];
    const dayIndex = new Map();
    for (let i = 6; i >= 0; i--) {
      const ds = P.addDays(today, -i);
      const p = P.parseDateStr(ds);
      const startMs = new Date(p.y, p.m - 1, p.d, 0, 0, 0, 0).getTime();
      const endMs = new Date(p.y, p.m - 1, p.d + 1, 0, 0, 0, 0).getTime();
      const day = { date: ds, weekday: P.weekdayCN(P.getWeekday(ds)), onTime: 0, late: 0, missed: 0, postponed: 0, net: 0, startMs, endMs };
      days.push(day);
      dayIndex.set(ds, day);
    }
    const windowStart = days[0].startMs;
    const dayOfMs = (ms) => {
      for (const d of days) if (ms >= d.startMs && ms < d.endMs) return d;
      return null;
    };
    let onTime = 0;
    let late = 0;
    let missed = 0;
    let postponed = 0;
    for (const t of state.tasks) {
      if (!t) continue;
      // 推迟记录：无论后来是否完成都保留扣分（落在近 7 天内才计入）
      if (Array.isArray(t.postponeLog)) {
        for (const iso of t.postponeLog) {
          const ms = Date.parse(iso);
          if (!Number.isFinite(ms) || ms < windowStart || ms > nowMs + 60000) continue;
          const day = dayOfMs(ms);
          if (day) { day.postponed += 1; postponed += 1; }
        }
      }
      const due = taskScoringDueMs(t);
      if (t.done) {
        const comp = t.completedAt ? Date.parse(t.completedAt) : NaN;
        if (Number.isFinite(comp) && comp >= windowStart && comp <= nowMs + 60000) {
          const day = dayOfMs(comp);
          if (day) {
            if (Number.isFinite(due) && comp <= due) { day.onTime += 1; onTime += 1; }
            else { day.late += 1; late += 1; }
          }
        }
        continue;
      }
      if (Number.isFinite(due) && due < nowMs && due >= windowStart) {
        const day = dayOfMs(due);
        if (day) { day.missed += 1; missed += 1; }
      }
    }
    for (const d of days) d.net = d.onTime * 2 - d.missed * 2 - d.postponed;
    const net = onTime * 2 - missed * 2 - postponed;
    const evaluated = onTime + late + missed;
    const rate = evaluated ? Math.round(onTime / evaluated * 100) : null;
    return { net, onTime, late, missed, postponed, evaluated, rate, days, today };
  }

  function renderScore() {
    if (!els.scoreCard || !els.scoreNum) return;
    const report = computeScoreReport(new Date());
    const net = report.net;
    const tone = net > 0 ? 'is-positive' : net < 0 ? 'is-negative' : 'is-zero';
    els.scoreNum.textContent = formatSigned(net);
    els.scoreNum.className = `score-num ${tone}`;
    let grade;
    if (report.evaluated === 0 && report.postponed === 0) grade = '暂无记录';
    else if (net > 0) grade = (report.rate != null && report.rate >= 80) ? '很稳' : '不错';
    else if (net === 0) grade = '持平';
    else if (net >= -4) grade = '要留意';
    else grade = '需调整';
    els.scoreGrade.textContent = grade;
    els.scoreGrade.className = `score-grade ${tone}`;
    if (report.evaluated) els.scoreCaption.textContent = `近 7 天 · 按时率 ${report.rate}% · 已统计 ${report.evaluated} 项`;
    else if (report.postponed) els.scoreCaption.textContent = '近 7 天 · 还没有完成记录，已有推迟';
    else els.scoreCaption.textContent = '近 7 天 · 还没有可统计的安排';
    if (els.scoreBreakdown) {
      const chips = [
        { label: '按时完成', val: report.onTime * 2, count: `${report.onTime} 项`, unit: '+2/项', cls: report.onTime ? 'is-good' : '' },
        { label: '逾期补完', val: 0, count: `${report.late} 项`, unit: '0/项', cls: report.late ? 'is-late' : '' },
        { label: '未完成', val: -report.missed * 2, count: `${report.missed} 项`, unit: '−2/项', cls: report.missed ? 'is-bad' : '' },
        { label: '推迟', val: -report.postponed, count: `${report.postponed} 次`, unit: '−1/次', cls: report.postponed ? 'is-bad' : '' },
      ];
      els.scoreBreakdown.innerHTML = chips.map((c) => `<span class="score-chip ${c.cls}" title="${c.label}：${c.count}，每次 ${c.unit}">${c.label} <b>${formatSigned(c.val)}</b></span>`).join('');
    }
    if (els.scoreDays) {
      els.scoreDays.innerHTML = report.days.map((d) => {
        const cls = d.net > 0 ? 'is-positive' : d.net < 0 ? 'is-negative' : 'is-zero';
        const tip = `${fmtMD(d.date)} 周${d.weekday}：按时 ${d.onTime} 项 · 逾期补完 ${d.late} 项 · 未完成 ${d.missed} 项 · 推迟 ${d.postponed} 次 → ${formatSigned(d.net)} 分`;
        return `<span class="score-day ${cls}${d.date === report.today ? ' is-today' : ''}" title="${esc(tip)}"><span class="score-day-name">${d.date === report.today ? '今天' : '周' + d.weekday}</span><span class="score-day-score">${formatSigned(d.net)}</span></span>`;
      }).join('');
    }
  }

  function toggleScoreRules(force) {
    if (!els.scoreRules || !els.scoreRulesBtn) return;
    const show = typeof force === 'boolean' ? force : els.scoreRules.hidden;
    els.scoreRules.hidden = !show;
    els.scoreRulesBtn.setAttribute('aria-expanded', String(show));
    els.scoreRulesBtn.textContent = show ? '收起规则' : '评分规则';
  }

  /* ------------------------------------------------------------------ *
   *  日期切换
   * ------------------------------------------------------------------ */

  function selectDate(dateStr, syncCal) {
    if (!isValidDateStr(dateStr)) return;
    if (ui.view !== 'plan') {
      ui.view = 'plan';
      applyView(false);
    }
    ensureForDate(dateStr);
    ui.selectedDate = dateStr;
    if (syncCal !== false) {
      const p = P.parseDateStr(dateStr);
      ui.calYear = p.y;
      ui.calMonth = p.m;
    }
    if (els.detailDate) {
      const today = P.todayStr();
      els.detailDate.min = today;
      // 过去的日期不能安排新任务：分项填写的日期自动落到今天（仍可手动改到之后的日期）
      els.detailDate.value = dateStr < today ? today : dateStr;
    }
    renderAll();
    if (els.quickInput.value.trim()) updatePreview();
  }

  function shiftCalMonth(delta) {
    let m = ui.calMonth + delta;
    let y = ui.calYear;
    while (m < 1) { m += 12; y -= 1; }
    while (m > 12) { m -= 12; y += 1; }
    ui.calYear = y;
    ui.calMonth = m;
    renderCalendar();
  }

  /* ------------------------------------------------------------------ *
   *  快速添加与实时解析预览
   * ------------------------------------------------------------------ */

  function parseCurrent(text) {
    return P.parseInput(text, { now: new Date(), defaultDate: ui.selectedDate });
  }

  function previewChip(iconName, text, cls) {
    return `<span class="preview-chip${cls ? ' ' + cls : ''}">${icon(iconName)}<span>${esc(text)}</span></span>`;
  }

  function updatePreview() {
    const text = els.quickInput.value;
    if (!text.trim()) {
      els.parsePreview.hidden = true;
      els.parsePreview.innerHTML = '';
      els.examples.hidden = false;
      els.addBtn.disabled = true;
      return;
    }
    const r = parseCurrent(text);
    const today = P.todayStr();
    let targetDate = r.date;
    if (r.repeat && targetDate < today) targetDate = P.alignRule(r.repeat, today);
    const pastTarget = targetDate < today;
    const chips = [];
    if (r.repeat) {
      chips.push(previewChip('repeat', P.formatRule(r.repeat), 'is-explicit'));
      chips.push(previewChip('calendar', `首次 ${fmtFull(targetDate)}`, targetDate === today ? 'is-explicit' : ''));
    } else {
      const rel = relLabel(r.date, today);
      const label = r.explicitDate
        ? `${fmtFull(r.date)}${rel ? ' · ' + rel : ''}`
        : `默认 · ${fmtFull(r.date)}`;
      chips.push(previewChip('calendar', label, r.explicitDate ? 'is-explicit' : 'is-default'));
    }
    if (pastTarget) chips.push(previewChip('calendar', '过去的日期不能添加', 'is-past'));
    if (r.time) chips.push(previewChip('clock', `${r.time}${r.endTime ? `–${r.endTime}` : ''} · 到点提醒`, ''));
    if (r.time && r.durationMin) chips.push(previewChip('clock', `时长 ${formatDuration(r.durationMin)}`, 'is-duration'));
    if (r.periods && r.periods.length) chips.push(previewChip('sun', `时段 ${P.formatPeriods(r.periods)}`, 'is-period'));
    if (r.priority === 2) chips.push(previewChip('flag', '紧急', 'is-urgent'));
    else if (r.priority === 1) chips.push(previewChip('flag', '重要', 'is-important'));
    for (const tag of r.tags) chips.push(`<span class="preview-chip is-tag">#${esc(tag)}</span>`);

    let html = `<span class="preview-label">解析</span>${chips.join('')}`;
    if (pastTarget) {
      const pastMsg = !r.title
        ? '过去的日期不能添加安排'
        : (r.explicitDate ? '不能把安排添加到过去的日期；请改到今天或以后' : '正在查看过去的日子，不能往过去添加；请写明今天/之后的日期或切回今天');
      html += `<span class="preview-warn">${esc(pastMsg)}</span>`;
    } else if (r.title) {
      html += `<span class="preview-title">${icon('arrow-right')}<span>${esc(r.title)}</span></span>`;
    } else {
      html += '<span class="preview-warn">还需要写下具体要做的事</span>';
    }
    els.parsePreview.innerHTML = html;
    els.parsePreview.hidden = false;
    els.examples.hidden = true;
    els.addBtn.disabled = !r.title || pastTarget;
  }

  function handleAdd(e) {
    e.preventDefault();
    const text = els.quickInput.value.trim();
    if (!text) return;
    const r = parseCurrent(text);
    if (!r.title) {
      showToast('请写下具体要做的事');
      els.quickInput.focus();
      return;
    }
    const stamp = nowIso();
    const today = P.todayStr();
    const ends = normalizeEndTime(r.time, r.endTime, r.durationMin);

    if (!r.repeat && r.date < today) {
      const msg = r.explicitDate
        ? `不能把安排添加到过去的日期（${fmtMD(r.date)}）；请改成今天或之后的日期`
        : `正在查看过去的日子（${fmtMD(ui.selectedDate)}），不能往过去添加；请切回今天，或在内容里写明今天/之后的日期`;
      showToast(msg, { duration: 4600, iconName: 'calendar' });
      els.quickInput.focus();
      return;
    }

    if (r.repeat) {
      let startDate = r.date;
      // 重复任务不追溯过去：如果基准日已经过去，就从今天开始找下一次
      if (startDate < today) startDate = P.alignRule(r.repeat, today);
      const tpl = {
        id: uid('r'), title: r.title, time: r.time, endTime: ends.endTime, durationMin: ends.durationMin,
        priority: r.priority, tags: r.tags.slice(),
        periods: r.periods.slice(), note: r.note || '', remind: r.remind, rule: r.repeat, startDate,
        createdAt: stamp, updatedAt: stamp,
      };
      state.templates.push(tpl);
      ensureForDate(startDate);
      ensureForDate(today);
      ensureForDate(ui.selectedDate);
      save();
      renderAll();
      els.quickInput.value = '';
      updatePreview();
      els.quickInput.focus();
      if (startDate !== ui.selectedDate) {
        showToast(`已创建${P.formatRule(r.repeat)}的重复安排 · 首次 ${fmtFull(startDate)}`, {
          actionLabel: '查看', duration: 5600, onAction: () => selectDate(startDate),
        });
      } else {
        showToast(`已创建${P.formatRule(r.repeat)}的重复安排`, { duration: 2400, iconName: 'repeat' });
      }
      checkReminders();
      return;
    }

    const task = {
      id: uid('t'), templateId: null, date: r.date, title: r.title, time: r.time,
      endTime: ends.endTime, durationMin: ends.durationMin,
      priority: r.priority, tags: r.tags.slice(), periods: r.periods.slice(), note: r.note || '', remind: r.remind, remindedAt: null,
      snoozedUntil: null,
      done: false, completedAt: null, createdAt: stamp, updatedAt: stamp, carriedFrom: null,
      postponeLog: [],
    };
    state.tasks.push(task);
    save();
    renderAll();
    els.quickInput.value = '';
    updatePreview();
    els.quickInput.focus();

    if (r.date !== ui.selectedDate) {
      showToast(`已添加到 ${fmtFull(r.date)}`, {
        actionLabel: '查看', duration: 5200, onAction: () => selectDate(r.date),
      });
    }
    checkReminders();
    // 评分按当前时刻滚动：到点未完成的安排会自动转为“未完成”扣分
    renderScore();
  }

  /* ------------------------------------------------------------------ *
   *  任务操作
   * ------------------------------------------------------------------ */

  function withUndo(message, mutate, duration) {
    const snap = JSON.stringify({ tasks: state.tasks, templates: state.templates, reminders: state.reminders });
    mutate();
    save();
    renderAll();
    showToast(message, {
      actionLabel: '撤销',
      duration: duration || 6800,
      onAction: () => {
        try {
          const data = JSON.parse(snap);
          state.tasks = data.tasks;
          state.templates = data.templates;
          state.reminders = data.reminders || [];
          save();
          renderAll();
          showToast('已撤销', { duration: 1800 });
        } catch (err) { /* ignore */ }
      },
    });
  }

  function toggleTask(id) {
    const t = findTask(id);
    if (!t) return;
    if (!t.done && !taskHasStarted(t)) {
      showToast(`还没到「${t.title}」的安排时间（${taskStartHint(t)}），到时间后才能勾选完成`, { duration: 3800, iconName: 'clock' });
      return;
    }
    t.done = !t.done;
    t.completedAt = t.done ? nowIso() : null;
    t.updatedAt = nowIso();
    save();
    renderAll();
    if (t.done) {
      const today = P.todayStr();
      if (t.date === today) {
        const todays = state.tasks.filter((x) => x.date === today);
        if (todays.length >= 2 && todays.every((x) => x.done)) {
          showToast('今天的安排全部完成，辛苦了', { duration: 3200, iconName: 'check' });
        }
      }
    }
    checkReminders();
  }

  function carryTask(id) {
    const t = findTask(id);
    const today = P.todayStr();
    if (!t || t.done || t.templateId) return;
    if (t.date >= today) return;
    withUndo(`已把「${t.title}」顺延到今天`, () => {
      t.carriedFrom = t.carriedFrom || t.date;
      t.date = today;
      t.remindedAt = null;
      t.snoozedUntil = null;
      t.updatedAt = nowIso();
    });
    checkReminders();
  }

  function carryAllOverdue() {
    const today = P.todayStr();
    const list = state.tasks.filter((t) => !t.done && t.date < today && !t.templateId);
    if (!list.length) return;
    withUndo(`已把 ${list.length} 项遗留顺延到今天`, () => {
      for (const t of list) {
        t.carriedFrom = t.carriedFrom || t.date;
        t.date = today;
        t.remindedAt = null;
        t.snoozedUntil = null;
        t.updatedAt = nowIso();
      }
    });
    checkReminders();
  }

  async function deleteTaskFlow(id) {
    const t = findTask(id);
    if (!t) return;
    if (t.templateId) {
      const tpl = state.templates.find((x) => x.id === t.templateId);
      const ruleText = tpl ? P.formatRule(tpl.rule) : '重复';
      const ok = await showConfirm({
        title: '删除整个重复系列？',
        message: `「${t.title}」是${ruleText}的重复安排。\n删除后会移除整个系列，以及它已经生成的所有日期（包括已完成的历史记录）。`,
        okText: '删除整个系列',
        cancelText: '留着',
        danger: true,
      });
      if (!ok) return;
      withUndo(`已删除重复系列「${t.title}」`, () => {
        state.templates = state.templates.filter((x) => x.id !== t.templateId);
        state.tasks = state.tasks.filter((x) => x.templateId !== t.templateId);
      });
    } else {
      withUndo(`已删除「${t.title}」`, () => {
        state.tasks = state.tasks.filter((x) => x.id !== id);
      });
    }
  }

  async function handleTaskAction(e) {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = btn.dataset.id;
    if (action === 'toggle') toggleTask(id);
    else if (action === 'edit') openEdit(id);
    else if (action === 'postpone') openPostpone(id);
    else if (action === 'delete') await deleteTaskFlow(id);
    else if (action === 'carry') carryTask(id);
    else if (action === 'carry-all') carryAllOverdue();
  }

  /* ------------------------------------------------------------------ *
   *  编辑安排
   * ------------------------------------------------------------------ */

  function setPriorityUI() {
    for (const b of $$('.seg-btn', els.editPriority)) {
      const active = Number(b.dataset.priority) === ui.editPriority;
      b.setAttribute('aria-checked', String(active));
      b.tabIndex = active ? 0 : -1;
    }
  }

  function updateEditRepeatHint() {
    const mode = els.editRepeat.value;
    const date = isValidDateStr(els.editDate.value) ? els.editDate.value : ui.selectedDate;
    if (mode === 'none') { els.editRepeatHint.textContent = ''; return; }
    if (mode === 'daily') { els.editRepeatHint.textContent = '从所选日期开始，每天自动出现一次。'; return; }
    if (mode === 'weekdays') { els.editRepeatHint.textContent = '从所选日期开始，每个工作日（周一至周五）出现一次。'; return; }
    if (mode === 'weekly') {
      els.editRepeatHint.textContent = `按所选日期，将在每周${P.weekdayCN(P.getWeekday(date))}重复；早于所选日期的日子不会追溯。`;
      return;
    }
    if (mode === 'monthly') {
      els.editRepeatHint.textContent = `按所选日期，将在每月 ${P.parseDateStr(date).d} 号重复；没有这一天的月份会跳过。`;
    }
  }

  function openEdit(id) {
    const t = findTask(id);
    if (!t) return;
    ui.editingId = id;
    ui.editPriority = t.priority;
    ui.editHasTime = !!t.time;
    const tpl = t.templateId ? state.templates.find((x) => x.id === t.templateId) : null;

    els.editTaskTitle.value = t.title;
    els.editDate.value = t.date;
    {
      const today = P.todayStr();
      // 旧数据里的过去日期保留原值便于编辑备注；新建/今天/未来任务只允许选今天及以后
      els.editDate.min = t.date < today ? t.date : today;
    }
    els.editDate.disabled = !!tpl;
    els.editTime.value = t.time || '';
    if (els.editEnd) els.editEnd.value = t.endTime || '';
    els.editPeriods.value = P.formatPeriods(t.periods || []);
    els.editTags.value = t.tags.join(' ');
    els.editNote.value = t.note || '';
    els.editRemind.checked = !!(t.time && t.remind);
    els.editRemind.disabled = !t.time;
    els.editRemindHint.textContent = t.time ? '' : '（先设置时间）';
    const checkField = els.editRemind.closest('.check-field');
    if (checkField) checkField.classList.toggle('is-disabled', !t.time);

    if (tpl) {
      els.editRepeatField.hidden = true;
      els.editRepeatStatic.hidden = false;
      els.editRepeatStatic.innerHTML = `重复规则：<strong>${esc(P.formatRule(tpl.rule))}</strong> · 始于 ${esc(fmtMD(tpl.startDate))}<br>`
        + '<span class="field-hint">对此任务的修改会同步到该系列从今天起的所有安排；过去日期保持原样。</span>';
      els.editDelete.textContent = '删除整个系列';
      els.editDialogTitle.textContent = '编辑重复安排';
    } else {
      els.editRepeatField.hidden = false;
      els.editRepeatStatic.hidden = true;
      els.editRepeat.value = 'none';
      els.editDelete.textContent = '删除';
      els.editDialogTitle.textContent = '编辑安排';
      updateEditRepeatHint();
    }
    setPriorityUI();
    if (!els.editDialog.open) els.editDialog.showModal();
    setTimeout(() => {
      try { els.editTaskTitle.focus(); els.editTaskTitle.select(); } catch (err) { /* ignore */ }
    }, 30);
  }

  function closeEdit() {
    if (els.editDialog.open) els.editDialog.close();
    ui.editingId = null;
  }

  function saveEdit() {
    const t = ui.editingId ? findTask(ui.editingId) : null;
    if (!t) { closeEdit(); return; }
    const title = els.editTaskTitle.value.trim();
    if (!title) {
      showToast('安排内容不能为空');
      els.editTaskTitle.focus();
      return;
    }
    const time = els.editTime.value || '';
    if (time && !isValidTimeStr(time)) {
      showToast('时间格式不正确');
      return;
    }
    const endRaw = els.editEnd ? (els.editEnd.value || '') : '';
    if (endRaw && !isValidTimeStr(endRaw)) {
      showToast('结束时间格式不正确');
      return;
    }
    if (!time && endRaw) {
      showToast('先填写开始时间，再填写结束时间');
      els.editTime.focus();
      return;
    }
    const ends = normalizeEndTime(time, endRaw, 0);
    if (time && endRaw && !ends.endTime) {
      showToast('结束时间不能和开始时间相同');
      if (els.editEnd) els.editEnd.focus();
      return;
    }
    const priority = ui.editPriority;
    const tags = normalizeTags(els.editTags.value);
    const rawPeriods = els.editPeriods.value.trim();
    const periods = P.parsePeriodWords(rawPeriods);
    if (rawPeriods && !periods.length) {
      showToast('时段只支持：早上、上午、中午、下午、晚上、全天（可用“和”组合）');
      els.editPeriods.focus();
      return;
    }
    const note = els.editNote.value.trim().slice(0, 1000);
    const remind = !!time && els.editRemind.checked;
    const stamp = nowIso();
    const today = P.todayStr();

    if (t.templateId) {
      const tpl = state.templates.find((x) => x.id === t.templateId);
      if (!tpl) { closeEdit(); return; }
      const timeChanged = tpl.time !== time || (tpl.endTime || '') !== ends.endTime;
      const remindChanged = !!tpl.remind !== remind;
      tpl.title = title;
      tpl.time = time;
      tpl.endTime = ends.endTime;
      tpl.durationMin = ends.durationMin;
      tpl.priority = priority;
      tpl.tags = tags.slice();
      tpl.periods = periods.slice();
      tpl.note = note;
      tpl.remind = remind;
      tpl.updatedAt = stamp;
      for (const inst of state.tasks) {
        if (inst.templateId !== tpl.id) continue;
        if (inst.date < today) continue;
        inst.title = title;
        inst.time = time;
        inst.endTime = ends.endTime;
        inst.durationMin = ends.durationMin;
        inst.priority = priority;
        inst.tags = tags.slice();
        inst.periods = periods.slice();
        inst.note = note;
        inst.remind = remind;
        inst.updatedAt = stamp;
        if (timeChanged || remindChanged) { inst.remindedAt = null; inst.snoozedUntil = null; }
      }
      save();
      closeEdit();
      renderAll();
      checkReminders();
      return;
    }

    const date = els.editDate.value;
    if (!isValidDateStr(date)) {
      showToast('请选择一个有效的日期');
      return;
    }
    if (date < today && date !== t.date) {
      showToast('不能把安排改到过去的日期；请选择今天或之后的日期', { duration: 4200, iconName: 'calendar' });
      els.editDate.focus();
      return;
    }
    const mode = els.editRepeat.value;

    if (mode !== 'none') {
      const rule = ruleFromMode(mode, date);
      if (!rule) { showToast('重复规则无效'); return; }
      const anchor = date < today ? today : date;
      const startDate = P.alignRule(rule, anchor);
      const tpl = {
        id: uid('r'), title, time, endTime: ends.endTime, durationMin: ends.durationMin,
        priority, tags: tags.slice(), periods: periods.slice(), note, remind, rule, startDate,
        createdAt: stamp, updatedAt: stamp,
      };
      state.templates.push(tpl);
      state.tasks = state.tasks.filter((x) => x.id !== t.id);
      ensureForDate(startDate);
      ensureForDate(today);
      ensureForDate(ui.selectedDate);
      save();
      closeEdit();
      renderAll();
      if (startDate !== date) {
        showToast(`已设为${P.formatRule(rule)} · 首次在 ${fmtFull(startDate)}`, {
          actionLabel: '查看', duration: 5200, onAction: () => selectDate(startDate),
        });
      } else {
        showToast(`已设为${P.formatRule(rule)}`, { duration: 2600, iconName: 'repeat' });
      }
      checkReminders();
      return;
    }

    const oldTime = t.time;
    const oldEnd = t.endTime || '';
    const oldRemind = !!t.remind;
    t.title = title;
    t.date = date;
    t.time = time;
    t.endTime = ends.endTime;
    t.durationMin = ends.durationMin;
    t.priority = priority;
    t.tags = tags;
    t.periods = periods;
    t.note = note;
    t.remind = remind;
    t.updatedAt = stamp;
    if (oldTime !== time || oldEnd !== ends.endTime || oldRemind !== remind) {
      t.remindedAt = null;
      t.snoozedUntil = null;
    }
    save();
    closeEdit();
    renderAll();
    checkReminders();
  }

  /* ------------------------------------------------------------------ *
   *  到期提醒
   * ------------------------------------------------------------------ */

  function backendHandlesReminders() {
    return !!(backend.available && backend.info && backend.info.engineEnabled !== false);
  }

  function fireReminder(t, isSnooze) {
    showToast(`${isSnooze ? '稍后提醒' : '到点提醒'} · ${t.time} ${t.title}`, {
      iconName: 'bell',
      actionLabel: '完成',
      duration: 20000,
      onAction: () => {
        const cur = findTask(t.id);
        if (cur && !cur.done) toggleTask(cur.id);
      },
    });
    if ('Notification' in window && Notification.permission === 'granted') {
      try {
        const n = new Notification('日序 · 到点提醒', {
          body: `${t.time}  ${t.title}${t.note ? '\n' + t.note : ''}`,
          icon: new URL('icons/icon-192.png', location.href).href,
          tag: `rixu-${t.id}`,
        });
        n.onclick = () => {
          try { window.focus(); } catch (e) { /* ignore */ }
          n.close();
        };
      } catch (err) { /* 某些环境不允许页面直接 new Notification，忽略即可 */ }
    }
  }

  function checkReminders() {
    if (!state.settings.reminders) return;
    // 后端引擎（托盘/本地服务）在运行时，由它统一调度；页面不再重复触发
    if (backendHandlesReminders()) return;
    const now = new Date();
    const today = P.todayStr(now);
    ensureForDate(today);
    let changed = false;
    for (const t of state.tasks) {
      if (t.date !== today || t.done || !t.remind || !t.time) continue;
      const [hh, mm] = t.time.split(':').map(Number);
      const [y, mo, d] = t.date.split('-').map(Number);
      const due = new Date(y, mo - 1, d, hh, mm, 0, 0);
      const diff = now - due;
      if (diff < 0) continue;
      const snoozeAt = t.snoozedUntil ? Date.parse(t.snoozedUntil) : NaN;
      const snoozeDue = Number.isFinite(snoozeAt) && now.getTime() >= snoozeAt;
      if (t.remindedAt && !snoozeDue) continue;
      if (snoozeDue) {
        t.snoozedUntil = null;
        t.remindedAt = now.toISOString();
        changed = true;
        fireReminder(t, true);
      } else {
        t.remindedAt = now.toISOString();
        changed = true;
        if (diff <= 30 * 60 * 1000) fireReminder(t, false);
      }
    }
    if (changed) save();
  }

  function formatNextReminder(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    const dateStr = P.toDateStr(d.getFullYear(), d.getMonth() + 1, d.getDate());
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const today = P.todayStr();
    if (dateStr === today) return `今天 ${hm}`;
    if (dateStr === P.addDays(today, 1)) return `明天 ${hm}`;
    return `${fmtMD(dateStr)} ${hm}`;
  }

  function refreshNotifyDialogDynamic() {
    if (!els.notifyDialog || !els.notifyDialog.open) return;
    if (backend.available && backend.info && backend.info.canSystemNotify) {
      els.notifyStatus.className = 'notify-status is-ok';
      els.notifyStatus.innerHTML = '<span class="dot"></span><span>系统通知已允许：由日序托盘（或本地服务）在系统通知区发送，无需浏览器授权；关闭窗口后仍然有效。</span>';
      els.requestNotifyBtn.hidden = true;
      if (els.notifyNext) {
        els.notifyNext.textContent = backend.info.nextReminderAt
          ? `下一条提醒：${formatNextReminder(backend.info.nextReminderAt)}`
          : '当前没有已设置时间、等待提醒的安排';
      }
      if (els.autoStartRow && backend.info.canAutoStart) {
        els.autoStartRow.hidden = false;
        els.autoStartEnabled.checked = !!backend.info.autoStart;
      }
      return;
    }
    const supported = 'Notification' in window;
    if (!supported) {
      els.notifyStatus.className = 'notify-status is-warn';
      els.notifyStatus.innerHTML = '<span class="dot"></span><span>当前环境不支持系统桌面通知。到点提醒仍会在日序窗口内弹出。</span>';
      els.requestNotifyBtn.hidden = true;
    } else {
      const perm = Notification.permission;
      if (perm === 'granted') {
        els.notifyStatus.className = 'notify-status is-ok';
        els.notifyStatus.innerHTML = '<span class="dot"></span><span>系统通知已允许。切到其他窗口时，也会在桌面右下角弹出提醒。</span>';
        els.requestNotifyBtn.hidden = true;
      } else if (perm === 'denied') {
        els.notifyStatus.className = 'notify-status is-warn';
        els.notifyStatus.innerHTML = '<span class="dot"></span><span>系统通知被浏览器阻止了。可以在地址栏左侧的站点设置里重新允许；在此之前只会在应用窗口内提醒。</span>';
        els.requestNotifyBtn.hidden = true;
      } else {
        els.notifyStatus.className = 'notify-status';
        els.notifyStatus.innerHTML = '<span class="dot"></span><span>系统通知尚未允许。目前只会在日序窗口内提醒，点下方按钮开启桌面通知。</span>';
        els.requestNotifyBtn.hidden = false;
      }
    }
    if (els.notifyNext) els.notifyNext.textContent = '';
  }

  function updateNotifyUI() {
    els.notifyEnabled.checked = !!state.settings.reminders;
    if (els.catchUpEnabled) els.catchUpEnabled.checked = state.settings.catchUp !== false;
    updateBackendUi();
    refreshNotifyDialogDynamic();
    updateNotifyIndicator();
  }

  /* ------------------------------------------------------------------ *
   *  导出 / 导入
   * ------------------------------------------------------------------ */

  function exportData() {
    const payload = {
      app: '日序',
      version: 1,
      exportedAt: nowIso(),
      tasks: state.tasks,
      templates: state.templates,
      reminders: state.reminders,
      settings: state.settings,
    };
    try {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `日序-备份-${P.todayStr()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
      showToast(`已导出备份（${state.tasks.length} 条安排、${state.templates.length} 个重复系列、${state.reminders.length} 条提醒）`, { duration: 3200, iconName: 'download' });
    } catch (err) {
      showToast('导出失败，请重试');
    }
  }

  /* ------------------------------------------------------------------ *
   *  备份与恢复（自动轮转 / 浏览器快照）
   * ------------------------------------------------------------------ */

  const BACKUP_REASON_LABEL = { auto: '自动', manual: '手动', startup: '启动时', 'pre-restore': '恢复前' };

  function formatBackupStamp(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function backupSizeLabel(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
  }

  function openBackupDialog() {
    if (!els.backupDialog.open) els.backupDialog.showModal();
    refreshBackupDialog();
  }

  function renderLocalSnapshotList() {
    const list = readLocalSnapshots();
    if (!list.length) {
      els.backupList.innerHTML = '<li class="backup-empty">还没有浏览器内快照。之后每次改动（60 秒内最多一份）会自动保存一份。</li>';
      return;
    }
    els.backupList.innerHTML = list.map((snap, index) => {
      const c = countPayload(snap.data);
      return `<li class="backup-item">
  <div class="backup-item-main">
    <div class="backup-item-time">${esc(formatBackupStamp(snap.at))} <span class="backup-reason">浏览器快照</span></div>
    <div class="backup-item-meta">${c.tasks} 条安排 · ${c.templates} 个重复系列 · ${c.reminders} 条提醒</div>
  </div>
  <button type="button" class="btn-secondary backup-restore-btn" data-local-snapshot="${index}">恢复</button>
</li>`;
    }).join('');
  }

  async function refreshBackupDialog() {
    if (!els.backupDialog || !els.backupDialog.open) return;
    if (els.backupRecoveryNotice) {
      const notice = backend.available && backend.info ? backend.info.recoveryNotice : '';
      els.backupRecoveryNotice.hidden = !notice;
      if (notice) els.backupRecoveryNotice.textContent = `⚠ ${notice}`;
    }
    if (!backend.available) {
      els.backupStatus.className = 'backup-status is-local';
      els.backupStatus.innerHTML = '<strong>浏览器内快照（有限兜底）</strong>'
        + '<span>当前是网页直开模式，无法写入磁盘自动轮转备份。已在本浏览器保存最近 5 份快照；清理站点数据会一并丢失。用桌面版可获得磁盘自动备份。</span>';
      if (els.backupNowBtn) els.backupNowBtn.hidden = true;
      if (els.backupOpenDirBtn) els.backupOpenDirBtn.hidden = true;
      if (els.backupRefreshBtn) els.backupRefreshBtn.hidden = true;
      renderLocalSnapshotList();
      return;
    }
    if (els.backupNowBtn) els.backupNowBtn.hidden = false;
    if (els.backupOpenDirBtn) els.backupOpenDirBtn.hidden = false;
    if (els.backupRefreshBtn) els.backupRefreshBtn.hidden = false;
    els.backupStatus.className = 'backup-status is-on';
    els.backupStatus.innerHTML = '<strong>自动轮转备份已开启</strong>'
      + '<span>每次改动都会先更新数据镜像；最多 30 秒内写入一份轮转备份。数据丢失时可在下方一键恢复。</span>'
      + `<code class="backup-path">${esc(backend.info && backend.info.backupDir ? backend.info.backupDir : '')}</code>`;
    els.backupList.innerHTML = '<li class="backup-empty">正在读取备份…</li>';
    try {
      const data = await apiRequest('/__api/backups');
      const list = data.backups || [];
      if (!list.length) {
        els.backupList.innerHTML = '<li class="backup-empty">还没有备份。点「立即备份」或改动任意一条安排即可生成。</li>';
        return;
      }
      els.backupList.innerHTML = list.map((b) => {
        const reason = BACKUP_REASON_LABEL[b.reason] || b.reason || '备份';
        const meta = b.valid
          ? `${b.tasks} 条安排 · ${b.templates} 个重复系列 · ${b.reminders} 条提醒 · ${backupSizeLabel(b.size)}`
          : `文件损坏或无法解析 · ${backupSizeLabel(b.size)}`;
        return `<li class="backup-item${b.valid ? '' : ' is-invalid'}">
  <div class="backup-item-main">
    <div class="backup-item-time">${esc(formatBackupStamp(b.savedAt || b.mtime))} <span class="backup-reason">${esc(reason)}</span></div>
    <div class="backup-item-meta">${esc(meta)}</div>
  </div>
  ${b.valid ? `<button type="button" class="btn-secondary backup-restore-btn" data-backup-name="${esc(b.name)}">恢复</button>` : ''}
</li>`;
      }).join('');
    } catch (err) {
      els.backupList.innerHTML = `<li class="backup-empty">读取备份列表失败：${esc(err.message || '请稍后重试')}</li>`;
    }
  }

  async function restoreBackupByName(name) {
    const ok = await showConfirm({
      title: '恢复这份自动备份？',
      message: `将从备份「${name}」恢复。\n恢复会替换当前浏览器里的全部安排、重复系列、提醒与设置；恢复前会先给当前数据留一份备份，恢复后也可以在备份列表里找回现在这份。`,
      okText: '恢复这份备份',
      cancelText: '取消',
      danger: true,
    });
    if (!ok) return;
    try {
      try { await apiRequest('/__api/backups/create', { method: 'POST', body: JSON.stringify({ reason: 'pre-restore' }) }); } catch (err) { /* 当前状态为空时没有可备份的 */ }
      const res = await fetch(`/__api/backups/item?name=${encodeURIComponent(name)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error('备份文件读取失败');
      const raw = await res.json();
      adoptExternalData(raw, '已从自动备份恢复');
      await refreshBackupDialog();
    } catch (err) {
      showToast(`恢复失败：${err && err.message ? err.message : '备份文件不可用'}`, { duration: 4600 });
    }
  }

  async function restoreLocalSnapshot(index) {
    const list = readLocalSnapshots();
    const snap = list[index];
    if (!snap) return;
    const ok = await showConfirm({
      title: '恢复浏览器内快照？',
      message: `将恢复到 ${formatBackupStamp(snap.at)} 的浏览器内快照，并替换当前的全部数据。\n这份快照只在这台电脑的这个浏览器里，清理站点数据后会丢失；如需长期保留请点顶部“导出备份”。`,
      okText: '恢复快照',
      cancelText: '取消',
      danger: true,
    });
    if (!ok) return;
    try {
      adoptExternalData(snap.data, '已从浏览器快照恢复');
      await refreshBackupDialog();
    } catch (err) {
      showToast('快照无法恢复：数据格式不正确', { duration: 4200 });
    }
  }

  async function createManualBackup() {
    try {
      const r = await apiRequest('/__api/backups/create', { method: 'POST', body: '{}' });
      showToast('已保存一份手动备份', { duration: 2400, iconName: 'check' });
      await refreshBackupDialog();
      return r;
    } catch (err) {
      showToast(`备份失败：${err && err.message ? err.message : '请稍后再试'}`, { duration: 4200 });
    }
  }

  async function openBackupFolder() {
    try {
      const r = await apiRequest('/__api/backups/open', { method: 'POST', body: '{}' });
      if (!r.ok) showToast(r.error || '无法打开备份文件夹', { duration: 3400 });
    } catch (err) {
      showToast('无法打开备份文件夹', { duration: 3000 });
    }
  }

  function previewImportEntry(r) {
    if (r.undated) {
      let head = `· [提醒] ${r.title}${r.done ? '（已完成）' : ''}`;
      if (head.length > 78) head = `${head.slice(0, 77)}…`;
      return head;
    }
    const periodText = r.periods && r.periods.length ? P.formatPeriods(r.periods) : '';
    const timeText = r.time ? ` ${r.time}${r.endTime ? `–${r.endTime}` : ''}` : '';
    let text = `${fmtFull(r.date)}${timeText}${periodText ? ' ' + periodText : ''} ${r.title}`;
    const extras = [];
    if (r.repeat) extras.push(P.formatRule(r.repeat));
    if (r.priority === 2) extras.push('紧急');
    else if (r.priority === 1) extras.push('重要');
    if (r.tags.length) extras.push(r.tags.map((t) => `#${t}`).join(' '));
    if (r.done) extras.push('已完成');
    if (extras.length) text += `（${extras.join(' · ')}）`;
    if (text.length > 78) text = `${text.slice(0, 77)}…`;
    return `· ${text}`;
  }

  function txtImportMessage(result, fileName) {
    const lines = [];
    lines.push(`从「${fileName || '清单.txt'}」识别出 ${result.entries.length} 条安排`
      + `${result.headings.length ? `（以及 ${result.headings.length} 个日期标题）` : ''}。`);
    if (result.headings.length) {
      const dateLabels = result.headings.map((h) => fmtMD(h.date));
      const dateSummary = dateLabels.length <= 8
        ? dateLabels.join('、')
        : `${dateLabels.slice(0, 4).join('、')} … ${dateLabels.slice(-3).join('、')}`;
      lines.push(`涉及日期：${dateSummary}。`);
    }
    lines.push('');
    for (const e of result.entries.slice(0, 8)) lines.push(previewImportEntry(e.parsed));
    if (result.entries.length > 8) lines.push(`… 以及另外 ${result.entries.length - 8} 条`);
    if (result.skipped.length) {
      lines.push('');
      lines.push(`有 ${result.skipped.length} 行没有识别出安排，将跳过：`);
      for (const s of result.skipped.slice(0, 3)) {
        const raw = s.raw.length > 36 ? `${s.raw.slice(0, 35)}…` : s.raw;
        lines.push(`第 ${s.line} 行：${raw}`);
      }
      if (result.skipped.length > 3) lines.push('…');
    }
    lines.push('');
    lines.push('将追加到现有安排中，不会覆盖已有内容。');
    if (state.tasks.length || state.templates.length) {
      lines.push(`（当前已有 ${state.tasks.length} 条安排、${state.templates.length} 个重复系列）`);
    }
    return lines.join('\n');
  }

  function newTemplateFromParsed(r, startDate, stamp) {
    const ends = normalizeEndTime(r.time, r.endTime, r.durationMin);
    return {
      id: uid('r'), title: r.title, time: r.time, endTime: ends.endTime, durationMin: ends.durationMin,
      priority: r.priority, tags: r.tags.slice(), periods: (r.periods || []).slice(), note: r.note || '',
      remind: !!r.remind, rule: r.repeat, startDate, createdAt: stamp, updatedAt: stamp,
    };
  }

  function newTaskFromParsed(r, stamp) {
    const ends = normalizeEndTime(r.time, r.endTime, r.durationMin);
    return {
      id: uid('t'), templateId: null, date: r.date, title: r.title, time: r.time,
      endTime: ends.endTime, durationMin: ends.durationMin,
      priority: r.priority || 0, tags: (r.tags || []).slice(), periods: (r.periods || []).slice(), note: r.note || '',
      remind: !!r.remind, remindedAt: null, snoozedUntil: null,
      done: !!r.done, completedAt: r.done ? (r.completedAt || stamp) : null,
      createdAt: stamp, updatedAt: stamp, carriedFrom: null,
    };
  }

  /**
   * 把解析结果追加进当前数据。
   * opts.keepUndatedAsReminders: 迁移导入时把没有日期的条目放进独立「提醒」栏目。
   */
  function applyImportedEntries(res, opts) {
    const options = opts || {};
    const stamp = nowIso();
    const today = P.todayStr();
    const newTemplates = [];
    const counts = { tasks: 0, templates: 0, reminders: 0 };
    for (const entry of res.entries) {
      const r = entry.parsed;
      if (r.undated) {
        if (!options.keepUndatedAsReminders) continue;
        const note = String(r.note || '').replace(/\s+/g, ' ').trim();
        const text = `${r.title}${note ? ` — ${note}` : ''}`.slice(0, 300);
        state.reminders.push({
          id: uid('rm'), text, done: !!r.done,
          completedAt: r.done ? (r.completedAt || stamp) : null,
          createdAt: stamp, updatedAt: stamp,
        });
        counts.reminders += 1;
        continue;
      }
      if (r.repeat && !r.done) {
        let startDate = r.date;
        if (startDate < today) startDate = P.alignRule(r.repeat, today);
        else if (!P.matchesRule(r.repeat, startDate)) startDate = P.alignRule(r.repeat, startDate);
        const tpl = newTemplateFromParsed(r, startDate, stamp);
        state.templates.push(tpl);
        newTemplates.push(tpl);
        counts.templates += 1;
      } else {
        state.tasks.push(newTaskFromParsed(r, stamp));
        counts.tasks += 1;
      }
    }
    for (const tpl of newTemplates) {
      ensureForDate(tpl.startDate);
      ensureForDate(today);
      ensureForDate(ui.selectedDate);
    }
    return counts;
  }

  async function importTxtText(text, fileName) {
    const res = P.parseTxtSchedule(text, { now: new Date(), defaultDate: P.todayStr() });
    if (!res.entries.length) {
      throw new Error(res.headings.length ? '只有日期标题，没有找到具体安排' : '没有找到可以导入的安排');
    }
    const ok = await showConfirm({
      title: '导入 TXT 清单？',
      message: txtImportMessage(res, fileName),
      okText: `追加 ${res.entries.length} 条`,
      cancelText: '取消',
      danger: false,
    });
    if (!ok) return;

    applyImportedEntries(res, { keepUndatedAsReminders: false });
    save();
    renderAll();
    updatePreview();
    if (els.notifyDialog.open) updateNotifyUI();
    showToast(`已追加 ${res.entries.length} 条安排${res.skipped.length ? `，跳过 ${res.skipped.length} 行` : ''}`, { duration: 4200, iconName: 'check' });
    checkReminders();
  }

  function migrationImportMessage(res, fileName) {
    const meta = res.meta || {};
    const kindName = meta.kind === 'todo-json' ? ' Microsoft To Do 任务' : ' CSV 记录';
    const dated = res.entries.filter((e) => !e.parsed.undated).length;
    const lines = [];
    lines.push(`从「${fileName || '导出文件'}」识别出 ${res.entries.length} 条${kindName}。`);
    lines.push(`· ${dated} 条带日期：追加到「安排」${meta.repeat ? `（其中 ${meta.repeat} 条带重复规则）` : ''}`);
    if (meta.undated) lines.push(`· ${meta.undated} 条没有日期：放进「提醒」栏目（不计入计划与统计）`);
    if (meta.completed) lines.push(`· ${meta.completed} 条已完成：保留完成状态`);
    if (meta.kind === 'todo-json' && meta.listNames && meta.listNames.length) {
      const names = meta.listNames.filter((n) => !/^(tasks|task|任务|默认|default)$/i.test(n));
      if (names.length) lines.push(`· 原列表名会作为标签保留：${names.slice(0, 6).join('、')}${names.length > 6 ? ' …' : ''}`);
    }
    lines.push('');
    for (const e of res.entries.slice(0, 8)) lines.push(previewImportEntry(e.parsed));
    if (res.entries.length > 8) lines.push(`… 以及另外 ${res.entries.length - 8} 条`);
    if (res.skipped.length) {
      lines.push('');
      lines.push(`有 ${res.skipped.length} 条没有识别出任务，将跳过：`);
      for (const s of res.skipped.slice(0, 3)) {
        const raw = String(s.raw || '').length > 36 ? `${String(s.raw).slice(0, 35)}…` : String(s.raw || '');
        lines.push(`第 ${s.line} 条：${raw}`);
      }
      if (res.skipped.length > 3) lines.push('…');
    }
    lines.push('');
    lines.push('导入是追加，不会覆盖已有安排和提醒。');
    if (state.tasks.length || state.templates.length || state.reminders.length) {
      lines.push(`（当前已有 ${state.tasks.length} 条安排、${state.templates.length} 个重复系列、${state.reminders.length} 条提醒）`);
    }
    return lines.join('\n');
  }

  async function importMigrationResult(res, fileName) {
    const meta = res.meta || {};
    const kindName = meta.kind === 'todo-json' ? 'Microsoft To Do 任务' : ' CSV 清单';
    const ok = await showConfirm({
      title: `导入 ${kindName}？`,
      message: migrationImportMessage(res, fileName),
      okText: `追加 ${res.entries.length} 条`,
      cancelText: '取消',
      danger: false,
    });
    if (!ok) return;
    const counts = applyImportedEntries(res, { keepUndatedAsReminders: true });
    save();
    renderAll();
    updatePreview();
    if (els.notifyDialog.open) updateNotifyUI();
    if (els.backupDialog && els.backupDialog.open) refreshBackupDialog();
    const parts = [];
    if (counts.tasks) parts.push(`${counts.tasks} 条安排`);
    if (counts.templates) parts.push(`${counts.templates} 个重复系列`);
    if (counts.reminders) parts.push(`${counts.reminders} 条提醒`);
    showToast(`已导入 ${parts.join('、') || '0 条'}${res.skipped.length ? `，跳过 ${res.skipped.length} 条` : ''}`, { duration: 4400, iconName: 'check' });
    checkReminders();
  }

  async function importJsonData(raw) {
    const backupHasReminders = Object.prototype.hasOwnProperty.call(raw, 'reminders') && Array.isArray(raw.reminders);
    const data = normalizeData(raw);
    const reminderLine = backupHasReminders
      ? `、${data.reminders.length} 条提醒`
      : '；这是旧备份、不含提醒，导入时会保留当前提醒清单';
    const ok = await showConfirm({
      title: '导入备份并覆盖当前数据？',
      message: `备份中包含 ${data.tasks.length} 条安排、${data.templates.length} 个重复系列${reminderLine}。\n导入后会替换当前的全部数据（当前有 ${state.tasks.length} 条安排、${state.reminders.length} 条提醒），此操作无法撤销。\n\n如果想把新安排追加进来，请改用 TXT / CSV 清单或 Microsoft To Do 导出文件。`,
      okText: '覆盖导入',
      cancelText: '取消',
      danger: true,
    });
    if (!ok) return;
    state.tasks = data.tasks;
    state.templates = data.templates;
    state.reminders = backupHasReminders ? data.reminders : state.reminders;
    state.settings = data.settings;
    clearAlarmQueue();
    const today = P.todayStr();
    ensureForDate(today);
    ensureForDate(ui.selectedDate);
    save();
    applyTheme();
    applyInputMode(state.settings.inputMode || 'structured', false);
    resetDetailForm(true);
    renderAll();
    updatePreview();
    if (els.notifyDialog.open) updateNotifyUI();
    showToast(`已导入 ${state.tasks.length} 条安排、${state.templates.length} 个重复系列、${state.reminders.length} 条提醒`, { duration: 3600, iconName: 'check' });
    checkReminders();
  }

  async function handleImportFile(file) {
    if (!file) return;
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error('文件太大（超过 5 MB）');
      const lowerName = String(file.name || '').toLowerCase();
      const isJsonName = lowerName.endsWith('.json') || file.type === 'application/json';
      const isTxtName = lowerName.endsWith('.txt') || file.type === 'text/plain';
      const isCsvName = lowerName.endsWith('.csv') || lowerName.endsWith('.tsv')
        || file.type === 'text/csv' || file.type === 'text/tab-separated-values';
      if (!isJsonName && !isTxtName && !isCsvName) throw new Error('支持导入 .txt 清单、.csv / .tsv 表格、Microsoft To Do 导出 .json 或日序 JSON 备份');
      const text = (await file.text()).replace(/^\uFEFF/, '');
      if (!text.trim()) throw new Error('文件是空的');

      if (isCsvName) {
        const res = P.parseCsvSchedule(text, { now: new Date(), defaultDate: P.todayStr() });
        await importMigrationResult(res, file.name);
        return;
      }

      // 无论扩展名是什么，只要内容是完整的日序备份就按 JSON 备份处理
      if (/^\s*[{[]/.test(text)) {
        let raw = null;
        let jsonOk = false;
        try { raw = JSON.parse(text); jsonOk = true; } catch (e) { /* 可能只是以 [ ] 开头的 TXT 清单 */ }
        if (jsonOk) {
          const looksLikeBackup = raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.tasks)
            && (raw.app === '日序' || raw.exportedAt || raw.savedAt || raw.backupReason
              || (raw.settings && typeof raw.settings === 'object'));
          if (looksLikeBackup) {
            await importJsonData(raw);
            return;
          }
          // 也可能是 Microsoft To Do / Graph / ms-todo-export 的任务 JSON
          try {
            const todoRes = P.parseTodoJson(raw, { now: new Date() });
            await importMigrationResult(todoRes, file.name);
            return;
          } catch (err) {
            if (isJsonName) throw err;
            // .txt 里恰好以 { 或 [ 开头：继续按 TXT 清单尝试
          }
        }
        if (isJsonName && !jsonOk) throw new Error('文件不是有效的 JSON');
      } else if (isJsonName) {
        throw new Error('文件不是有效的 JSON');
      }
      await importTxtText(text, file.name);
    } catch (err) {
      showToast(`导入失败：${err && err.message ? err.message : '文件格式不正确'}`, { duration: 6000 });
    }
  }

  /* ------------------------------------------------------------------ *
   *  定时器：跨天与提醒
   * ------------------------------------------------------------------ */

  function tick() {
    const now = new Date();
    const today = P.todayStr(now);
    if (today !== ui.lastToday) {
      const wasViewingToday = ui.selectedDate === ui.lastToday;
      ui.lastToday = today;
      ensureForDate(today);
      if (wasViewingToday) {
        ui.selectedDate = today;
        const p = P.parseDateStr(today);
        ui.calYear = p.y;
        ui.calMonth = p.m;
        if (els.detailDate) els.detailDate.value = today;
      }
      if (els.detailDate) {
        els.detailDate.min = today;
        if (els.detailDate.value && els.detailDate.value < today) els.detailDate.value = today;
      }
      renderAll();
      if (els.quickInput.value.trim()) updatePreview();
      if (wasViewingToday) {
        showToast('新的一天开始了，昨天没做完的已放到「遗留未完成」', { duration: 4600, iconName: 'sunrise' });
      }
    }
    checkReminders();
    // 到点解锁：未到开始时间的任务在时刻跨过后自动变为可勾选；评分按当前时刻滚动
    if (pendingReachSignature(now) !== ui.reachSig) renderAll();
    else renderScore();
  }

  /* ------------------------------------------------------------------ *
   *  事件绑定
   * ------------------------------------------------------------------ */

  function bindEvents() {
    // 顶栏
    els.prevDay.addEventListener('click', () => selectDate(P.addDays(ui.selectedDate, -1)));
    els.nextDay.addEventListener('click', () => selectDate(P.addDays(ui.selectedDate, 1)));
    els.todayBtn.addEventListener('click', () => selectDate(P.todayStr()));
    els.themeBtn.addEventListener('click', toggleTheme);
    els.helpBtn.addEventListener('click', () => els.helpDialog.showModal());
    els.notifyBtn.addEventListener('click', () => { updateNotifyUI(); els.notifyDialog.showModal(); refreshNotifyDialogDynamic(); });
    els.exportBtn.addEventListener('click', exportData);
    els.searchBtn.addEventListener('click', () => openSearch({ select: true }));
    els.backupBtn.addEventListener('click', openBackupDialog);
    els.viewDayBtn.addEventListener('click', () => setPlanMode('day'));
    els.viewWeekBtn.addEventListener('click', () => setPlanMode('week'));
    if (els.restoreBannerAccept) els.restoreBannerAccept.addEventListener('click', () => {
      const data = pendingRemoteRestore;
      if (!data) { hideRestoreBanner(); return; }
      try { adoptExternalData(data, '已从本机自动镜像恢复'); hideRestoreBanner(); }
      catch (err) { showToast('恢复失败：镜像数据格式不正确', { duration: 4200 }); }
    });
    if (els.restoreBannerDismiss) els.restoreBannerDismiss.addEventListener('click', () => {
      hideRestoreBanner();
      showToast('已忽略这份镜像；之后的新改动会照常写入自动备份', { duration: 3200 });
    });
    els.importBtn.addEventListener('click', () => { els.importFile.value = ''; els.importFile.click(); });
    els.importFile.addEventListener('change', () => {
      const file = els.importFile.files && els.importFile.files[0];
      handleImportFile(file).finally(() => { els.importFile.value = ''; });
    });

    // 栏目切换：安排 / 提醒
    els.navPlan.addEventListener('click', () => setView('plan', false));
    els.navReminders.addEventListener('click', () => setView('reminders', false));

    // 个人提醒（独立清单）
    els.reminderForm.addEventListener('submit', (e) => { e.preventDefault(); addReminder(); });
    els.reminderInput.addEventListener('input', updateReminderAddBtn);
    els.reminderList.addEventListener('click', handleReminderAction);
    els.reminderDoneList.addEventListener('click', handleReminderAction);
    els.reminderDoneToggle.addEventListener('click', () => {
      ui.remindersDoneOpen = !ui.remindersDoneOpen;
      renderReminders();
    });
    els.reminderEditClose.addEventListener('click', closeReminderEdit);
    els.reminderEditCancel.addEventListener('click', closeReminderEdit);
    els.reminderEditForm.addEventListener('submit', saveReminderEdit);
    els.reminderDialog.addEventListener('close', () => { ui.editingReminderId = null; });
    els.reminderEditDelete.addEventListener('click', () => {
      const id = ui.editingReminderId;
      if (!id) return;
      deleteReminderFlow(id);
    });
    els.reminderEditText.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        els.reminderEditForm.requestSubmit();
      }
    });

    // 把 TXT 清单或 JSON 备份直接拖进窗口
    let dragDepth = 0;
    const hasFiles = (e) => {
      const types = e.dataTransfer && e.dataTransfer.types;
      if (!types) return false;
      for (let i = 0; i < types.length; i++) if (types[i] === 'Files') return true;
      return false;
    };
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth += 1;
      els.dropOverlay.hidden = false;
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) els.dropOverlay.hidden = true;
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth = 0;
      els.dropOverlay.hidden = true;
      const files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length) return;
      if (files.length > 1) showToast('一次只能导入一个文件，已使用第一个', { duration: 3000 });
      handleImportFile(files[0]);
    });
    window.addEventListener('blur', () => {
      dragDepth = 0;
      els.dropOverlay.hidden = true;
    });

    // 月历
    els.calPrev.addEventListener('click', () => shiftCalMonth(-1));
    els.calNext.addEventListener('click', () => shiftCalMonth(1));
    els.calGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-date]');
      if (btn) selectDate(btn.dataset.date);
    });

    // 添加方式切换
    els.modeDetailTab.addEventListener('click', () => setInputMode('structured', true));
    els.modeQuickTab.addEventListener('click', () => setInputMode('quick', true));
    const onModeTabKey = (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      const next = state.settings.inputMode === 'quick' ? 'structured' : 'quick';
      setInputMode(next, false);
      (next === 'quick' ? els.modeQuickTab : els.modeDetailTab).focus();
    };
    els.modeDetailTab.addEventListener('keydown', onModeTabKey);
    els.modeQuickTab.addEventListener('keydown', onModeTabKey);

    // 分项填写
    els.detailForm.addEventListener('submit', handleDetailSubmit);
    els.detailForm.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        els.detailForm.requestSubmit();
      }
    });
    els.detailPeriods.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-detail-period]');
      if (!btn) return;
      const p = btn.dataset.detailPeriod;
      if (p === '全天') {
        if (ui.detailPeriods.has('全天')) ui.detailPeriods.clear();
        else { ui.detailPeriods.clear(); ui.detailPeriods.add('全天'); }
      } else {
        ui.detailPeriods.delete('全天');
        if (ui.detailPeriods.has(p)) ui.detailPeriods.delete(p);
        else ui.detailPeriods.add(p);
      }
      updateDetailPeriodButtons();
    });
    els.detailTime.addEventListener('input', () => {
      const has = !!els.detailTime.value;
      els.detailRemind.disabled = !has;
      const wrap = els.detailRemind.closest('.check-field');
      if (wrap) wrap.classList.toggle('is-disabled', !has);
      if (!has) els.detailRemind.checked = false;
      else if (!ui.detailHasTime) els.detailRemind.checked = true;
      if (!has && els.detailEnd) els.detailEnd.value = '';
      ui.detailHasTime = has;
    });
    els.detailPriority.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-detail-priority]');
      if (!btn) return;
      ui.detailPriority = Number(btn.dataset.detailPriority);
      updateDetailPriorityUI();
    });
    els.detailPriority.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const dir = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
      ui.detailPriority = (ui.detailPriority + dir + 3) % 3;
      updateDetailPriorityUI();
      const target = $(`[data-detail-priority="${ui.detailPriority}"]`, els.detailPriority);
      if (target) target.focus();
    });
    els.detailClear.addEventListener('click', () => {
      resetDetailForm(true);
      els.detailTitle.focus();
    });

    // 一句话快速添加
    els.quickInput.addEventListener('input', updatePreview);
    els.addForm.addEventListener('submit', handleAdd);
    els.examples.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-example]');
      if (!btn) return;
      els.quickInput.value = btn.dataset.example;
      updatePreview();
      els.quickInput.focus();
    });

    // 任务列表事件委托
    els.dayList.addEventListener('click', handleTaskAction);
    els.doneList.addEventListener('click', handleTaskAction);
    els.overdueSection.addEventListener('click', handleTaskAction);
    els.timelineList.addEventListener('click', handleTaskAction);
    els.timeBlocks.addEventListener('click', handleTaskAction);
    els.weekGrid.addEventListener('click', (e) => {
      const dateBtn = e.target.closest('[data-week-date]');
      if (dateBtn) {
        ui.planMode = 'day';
        applyPlanMode();
        selectDate(dateBtn.dataset.weekDate);
        return;
      }
      if (e.target.closest('[data-action]')) handleTaskAction(e);
    });
    els.weekPrev.addEventListener('click', () => selectDate(P.addDays(ui.selectedDate, -7)));
    els.weekNext.addEventListener('click', () => selectDate(P.addDays(ui.selectedDate, 7)));
    els.weekThis.addEventListener('click', () => selectDate(P.todayStr()));
    els.emptyDay.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-jump-date]');
      if (btn) selectDate(btn.dataset.jumpDate);
    });

    // 已完成折叠
    els.doneToggle.addEventListener('click', () => {
      ui.doneOpen = !ui.doneOpen;
      renderDay();
    });

    // 编辑弹窗
    els.editClose.addEventListener('click', closeEdit);
    els.editCancel.addEventListener('click', closeEdit);
    els.editForm.addEventListener('submit', (e) => { e.preventDefault(); saveEdit(); });
    els.editDialog.addEventListener('close', () => { ui.editingId = null; });
    els.editDelete.addEventListener('click', () => {
      const id = ui.editingId;
      if (!id) return;
      closeEdit();
      deleteTaskFlow(id);
    });
    els.editPriority.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-priority]');
      if (!btn) return;
      ui.editPriority = Number(btn.dataset.priority);
      setPriorityUI();
    });
    els.editPriority.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
      e.preventDefault();
      const dir = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
      ui.editPriority = (ui.editPriority + dir + 3) % 3;
      setPriorityUI();
      const target = $(`[data-priority="${ui.editPriority}"]`, els.editPriority);
      if (target) target.focus();
    });
    els.editRepeat.addEventListener('change', updateEditRepeatHint);
    els.editDate.addEventListener('change', updateEditRepeatHint);
    els.editDate.addEventListener('input', updateEditRepeatHint);
    els.editTime.addEventListener('input', () => {
      const has = !!els.editTime.value;
      els.editRemind.disabled = !has;
      els.editRemindHint.textContent = has ? '' : '（先设置时间）';
      const wrap = els.editRemind.closest('.check-field');
      if (wrap) wrap.classList.toggle('is-disabled', !has);
      if (!has) {
        els.editRemind.checked = false;
        if (els.editEnd) els.editEnd.value = '';
      } else if (!ui.editHasTime) {
        els.editRemind.checked = true;
      }
      ui.editHasTime = has;
    });

    // 提醒设置
    els.notifyEnabled.addEventListener('change', () => {
      state.settings.reminders = els.notifyEnabled.checked;
      save();
      updateNotifyIndicator();
      showToast(state.settings.reminders ? '到点提醒已开启' : '到点提醒已关闭', { duration: 2200 });
      if (state.settings.reminders) checkReminders();
    });
    els.requestNotifyBtn.addEventListener('click', async () => {
      if (!('Notification' in window)) return;
      try {
        const permission = await Notification.requestPermission();
        updateNotifyUI();
        if (permission === 'granted') showToast('系统通知已开启', { iconName: 'bell', duration: 2600 });
        else if (permission === 'denied') showToast('系统通知未授权，仍会在应用窗口内提醒', { duration: 3400 });
        else showToast('还没有完成授权，可以再点一次', { duration: 2600 });
      } catch (err) {
        showToast('无法请求系统通知权限', { duration: 3000 });
      }
    });

    // 全局搜索
    els.searchInput.addEventListener('input', () => {
      ui.search.query = els.searchInput.value;
      renderSearch();
    });
    els.searchStatus.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-search-status]');
      if (!btn) return;
      ui.search.status = btn.dataset.searchStatus;
      renderSearch();
    });
    els.searchPriority.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-search-priority]');
      if (!btn) return;
      ui.search.priority = btn.dataset.searchPriority;
      renderSearch();
    });
    els.searchTag.addEventListener('change', () => { ui.search.tag = els.searchTag.value; renderSearch(); });
    els.searchRange.addEventListener('change', () => { ui.search.range = els.searchRange.value; renderSearch(); });
    els.searchClose.addEventListener('click', closeSearch);
    els.searchExportBtn.addEventListener('click', exportSearchCsv);
    const searchClearBtn = $('#searchClearBtn');
    if (searchClearBtn) searchClearBtn.addEventListener('click', () => {
      ui.search = { query: '', status: 'all', priority: 'all', tag: '', range: 'all' };
      els.searchInput.value = '';
      renderSearch();
      els.searchInput.focus();
    });
    els.searchResults.addEventListener('click', (e) => {
      const jump = e.target.closest('[data-search-jump]');
      if (jump) { jumpFromSearch(jump.dataset.searchJump); return; }
      const dateHead = e.target.closest('[data-search-date]');
      if (dateHead) {
        const ds = dateHead.dataset.searchDate;
        closeSearch();
        ui.planMode = 'day';
        applyPlanMode();
        selectDate(ds);
        return;
      }
      if (e.target.closest('[data-action]')) handleTaskAction(e);
    });
    document.addEventListener('click', (e) => {
      const tagBtn = e.target.closest('[data-search-tag]');
      if (!tagBtn) return;
      e.preventDefault();
      ui.search = { query: '', status: 'all', priority: 'all', tag: tagBtn.dataset.searchTag || '', range: 'all' };
      openSearch({ select: false });
    });

    // 备份与恢复
    els.backupNowBtn.addEventListener('click', createManualBackup);
    els.backupOpenDirBtn.addEventListener('click', openBackupFolder);
    els.backupRefreshBtn.addEventListener('click', () => { refreshBackupDialog(); });
    els.backupClose.addEventListener('click', () => { if (els.backupDialog.open) els.backupDialog.close(); });
    els.backupList.addEventListener('click', (e) => {
      const restore = e.target.closest('[data-backup-name]');
      if (restore) { restoreBackupByName(restore.dataset.backupName); return; }
      const local = e.target.closest('[data-local-snapshot]');
      if (local) restoreLocalSnapshot(Number(local.dataset.localSnapshot));
    });

    // 提醒卡片（由后端托盘事件驱动）
    els.alarmDoneBtn.addEventListener('click', () => handleAlarmAction('done'));
    els.alarmSnooze10Btn.addEventListener('click', () => handleAlarmAction('snooze', 10));
    els.alarmSnooze60Btn.addEventListener('click', () => handleAlarmAction('snooze', 60));
    els.alarmDismissBtn.addEventListener('click', () => handleAlarmAction('dismiss'));
    els.alarmDialog.addEventListener('cancel', (e) => { e.preventDefault(); });

    // 提醒设置扩展：补发策略 / 开机自启
    if (els.catchUpEnabled) els.catchUpEnabled.addEventListener('change', () => {
      state.settings.catchUp = els.catchUpEnabled.checked;
      save();
      showToast(els.catchUpEnabled.checked ? '恢复后补发已开启（错过 24 小时内的提醒）' : '恢复后补发已关闭（只补发 1 分钟内）', { duration: 3000 });
    });
    if (els.autoStartEnabled) els.autoStartEnabled.addEventListener('change', async () => {
      const enabled = els.autoStartEnabled.checked;
      try {
        const r = await apiRequest('/__api/autostart', { method: 'POST', body: JSON.stringify({ enabled }) });
        if (backend.info) backend.info.autoStart = !!r.enabled;
        els.autoStartEnabled.checked = !!r.enabled;
        showToast(r.enabled ? '已开启开机自启：登录后日序在托盘常驻' : '已关闭开机自启', { duration: 3000 });
      } catch (err) {
        els.autoStartEnabled.checked = !enabled;
        showToast(`开机自启设置失败：${err && err.message ? err.message : '请稍后再试'}`, { duration: 4200 });
      }
    });

    // 延后安排
    els.postponeQuick.addEventListener('click', (e) => {
      const mb = e.target.closest('[data-postpone-min]');
      if (mb) { postponeQuick('minutes', Number(mb.dataset.postponeMin)); return; }
      const db = e.target.closest('[data-postpone-day]');
      if (db) postponeQuick('days', Number(db.dataset.postponeDay));
    });
    els.postponeForm.addEventListener('submit', (e) => { e.preventDefault(); submitPostponeCustom(); });
    els.postponeClose.addEventListener('click', closePostponeDialog);
    els.postponeCancel.addEventListener('click', closePostponeDialog);
    els.postponeDialog.addEventListener('close', () => { ui.postponeId = null; });

    // 近 7 天评分规则
    if (els.scoreRulesBtn) els.scoreRulesBtn.addEventListener('click', () => toggleScoreRules());

    // 通用：关闭弹窗按钮
    for (const btn of $$('[data-close-dialog]')) {
      btn.addEventListener('click', () => {
        const dlg = btn.closest('dialog');
        if (dlg) dlg.close();
      });
    }

    // 系统主题变化
    if (mq) {
      const onMqChange = () => { if (state.settings.theme === 'auto') applyTheme(); };
      if (mq.addEventListener) mq.addEventListener('change', onMqChange);
      else if (mq.addListener) mq.addListener(onMqChange);
    }

    // 快捷键
    document.addEventListener('keydown', (e) => {
      const active = document.activeElement;
      const typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT' || active.isContentEditable);
      if (document.querySelector('dialog[open]')) return;
      if (typing) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '/') {
        e.preventDefault();
        if (ui.view === 'reminders') els.reminderInput.focus();
        else if (state.settings.inputMode === 'quick') els.quickInput.focus();
        else els.detailTitle.focus();
      } else if (ui.view === 'reminders') {
        if (e.key === '?') {
          e.preventDefault();
          els.helpDialog.showModal();
        }
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        selectDate(P.addDays(ui.selectedDate, -1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        selectDate(P.addDays(ui.selectedDate, 1));
      } else if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        selectDate(P.todayStr());
      } else if (e.key === '?') {
        e.preventDefault();
        els.helpDialog.showModal();
      }
    });

    // Ctrl/Cmd + K：打开全局搜索（输入框里也生效）
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault();
        openSearch({ select: true });
      }
    });

    // 回到前台时：先取后端新事件（补发/稍后提醒），再补一次本地检查
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      if (backend.available) pollBackendEvents(false).finally(() => tick());
      else tick();
    });
    window.addEventListener('focus', () => {
      if (!document.hidden && backend.available) pollBackendEvents(false);
    });
    window.addEventListener('pagehide', () => {
      if (!backend.available) return;
      try {
        fetch('/__api/state', {
          method: 'POST', keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(statePayload()),
        }).catch(() => {});
      } catch (err) { /* ignore */ }
    });
  }

  /* ------------------------------------------------------------------ *
   *  Service Worker（仅 http/https 下注册；file:// 直接使用不受影响）
   * ------------------------------------------------------------------ */

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'http:' && location.protocol !== 'https:') return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => { /* 离线缓存失败不影响使用 */ });
    });
  }

  /* ------------------------------------------------------------------ *
   *  启动
   * ------------------------------------------------------------------ */

  function init() {
    loadState();
    const today = P.todayStr();
    ui.lastToday = today;
    ui.selectedDate = today;
    const p = P.parseDateStr(today);
    ui.calYear = p.y;
    ui.calMonth = p.m;

    applyTheme();
    bindEvents();
    resetDetailForm(true);
    applyInputMode(state.settings.inputMode || 'structured', false);
    updateReminderAddBtn();
    ui.view = 'plan';
    applyView(false);
    applyPlanMode();
    ensureForDate(today);
    renderAll();
    updatePreview();
    checkReminders();

    if (loadNotice) {
      const notice = loadNotice;
      loadNotice = '';
      setTimeout(() => showToast(notice, { duration: 6000 }), 300);
    }

    initBackend();
    setInterval(tick, 15000);
    registerServiceWorker();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
