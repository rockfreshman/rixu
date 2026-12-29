/* 日序 · 今日悬浮窗（独立小窗口）：只读当天任务，与主窗口通过 localStorage 实时同步 */
(function () {
  'use strict';

  const P = window.RixuParser;
  if (!P) return;
  const KEY = 'rixu.memo.v1';
  const SLOT_INDEX = { 全天: 0, 凌晨: 1, 早上: 2, 上午: 3, 中午: 4, 下午: 5, 晚上: 6 };
  const SLOT_START_MIN = { 全天: 0, 凌晨: 0, 早上: 360, 上午: 540, 中午: 720, 下午: 840, 晚上: 1080 };

  const $ = (sel) => document.querySelector(sel);
  const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  const esc = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));

  function isValidTime(t) {
    return typeof t === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
  }
  function timeToMinutes(time) {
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
  function taskKey(t) {
    if (t && isValidTime(t.time)) {
      const mins = timeToMinutes(t.time);
      return { slot: SLOT_INDEX[slotKeyForHour(Math.floor(mins / 60))], timed: 0, minutes: mins };
    }
    const ps = P.normalizePeriods((t && t.periods) || []);
    if (ps.length) {
      return { slot: SLOT_INDEX[ps[0]], timed: 1, minutes: SLOT_START_MIN[ps[0]] || 0 };
    }
    return { slot: 99, timed: 2, minutes: 0 };
  }
  function cmpPending(a, b) {
    const ka = taskKey(a), kb = taskKey(b);
    if (ka.slot !== kb.slot) return ka.slot - kb.slot;
    if (ka.timed !== kb.timed) return ka.timed - kb.timed;
    if (ka.minutes !== kb.minutes) return ka.minutes - kb.minutes;
    if ((a.priority || 0) !== (b.priority || 0)) return (b.priority || 0) - (a.priority || 0);
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  }

  function readData() {
    try {
      const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (!raw || !Array.isArray(raw.tasks)) return null;
      return raw;
    } catch (err) {
      return null;
    }
  }

  function currentTheme(settings) {
    const t = settings && settings.theme;
    if (t === 'light' || t === 'dark') return t;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function taskHtml(t) {
    const done = !!t.done;
    const periods = P.normalizePeriods(t.periods || []);
    const cls = ['pip-task'];
    if (done) cls.push('is-done');
    if (t.priority === 2) cls.push('prio-urgent');
    else if (t.priority === 1) cls.push('prio-important');
    const meta = [];
    if (isValidTime(t.time)) meta.push(`<span class="pip-badge">${icon('clock')}<span>${esc(t.time)}</span></span>`);
    else if (periods.length) meta.push(`<span class="pip-badge is-period">${icon('sun')}<span>${esc(P.formatPeriods(periods))}</span></span>`);
    if (t.priority === 2) meta.push('<span class="pip-pill is-urgent">紧急</span>');
    else if (t.priority === 1) meta.push('<span class="pip-pill is-important">重要</span>');
    return `<li class="${cls.join(' ')}">
  <button type="button" class="pip-check" role="checkbox" aria-checked="${done}" data-float-toggle="${esc(t.id)}" aria-label="${done ? '标记为未完成' : '标记为已完成'}：${esc(t.title)}">${done ? icon('check') : ''}</button>
  <div class="pip-task-text">
    <div class="pip-task-title">${esc(t.title)}</div>
    ${meta.length ? `<div class="pip-task-meta">${meta.join('')}</div>` : ''}
    ${t.note ? `<div class="pip-note">${esc(t.note)}</div>` : ''}
  </div>
</li>`;
  }

  function render() {
    const raw = readData();
    const settings = raw && raw.settings && typeof raw.settings === 'object' ? raw.settings : {};
    document.documentElement.dataset.theme = currentTheme(settings);

    const today = P.todayStr();
    const p = P.parseDateStr(today);
    const dateEl = $('#pipDate');
    if (dateEl) dateEl.textContent = `今日 · ${p.m}月${p.d}日 周${P.weekdayCN(P.getWeekday(today))}`;

    const all = raw && Array.isArray(raw.tasks) ? raw.tasks : [];
    const tasks = all.filter((t) => t && t.date === today && typeof t.title === 'string');
    const pending = tasks.filter((t) => !t.done).sort(cmpPending);
    const done = tasks.filter((t) => t.done).sort(cmpPending);
    const total = tasks.length;
    const doneN = done.length;

    const count = $('#pipCount');
    if (count) count.textContent = `${doneN}/${total}`;
    const bar = $('#pipBar');
    if (bar) bar.style.width = `${total ? Math.round((doneN / total) * 100) : 0}%`;
    const row = $('#pipProgressRow');
    if (row) row.classList.toggle('is-complete', total > 0 && doneN === total);

    const list = $('#pipList');
    const empty = $('#pipEmpty');
    const celebrate = $('#pipCelebrate');
    if (!total) {
      list.hidden = true;
      list.innerHTML = '';
      empty.hidden = false;
      celebrate.hidden = true;
      return;
    }
    empty.hidden = true;
    if (!pending.length) {
      celebrate.hidden = false;
      celebrate.innerHTML = `${icon('check')}<span>今天的安排全部完成</span>`;
    } else {
      celebrate.hidden = true;
      celebrate.innerHTML = '';
    }
    list.hidden = false;
    list.innerHTML = pending.concat(done).map(taskHtml).join('');
  }

  function toggleTask(id) {
    const raw = readData();
    if (!raw) return;
    const t = raw.tasks.find((x) => x && x.id === id);
    if (!t) return;
    const now = new Date().toISOString();
    t.done = !t.done;
    t.completedAt = t.done ? now : null;
    t.updatedAt = now;
    try {
      localStorage.setItem(KEY, JSON.stringify(raw));
    } catch (err) { /* ignore */ }
    render();
  }

  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target || !target.closest) return;
    const toggle = target.closest('[data-float-toggle]');
    if (toggle) {
      toggleTask(toggle.dataset.floatToggle);
      return;
    }
    if (target.closest('#pipClose')) {
      window.close();
      return;
    }
    if (target.closest('#pipOpenMain')) {
      setTimeout(() => {
        try {
          if (window.opener && !window.opener.closed) window.opener.focus();
        } catch (err) { /* ignore */ }
      }, 0);
    }
  });

  window.addEventListener('storage', (e) => {
    if (e.key === KEY || e.key === null) render();
  });
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) mq.addEventListener('change', render);
  }
  setInterval(render, 30000);
  render();
})();
