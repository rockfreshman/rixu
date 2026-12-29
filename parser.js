/*
 * 日序 · 自然语言解析器（纯函数，无依赖）
 * 浏览器中挂载为 window.RixuParser；Node 中可直接 require 用于测试。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.RixuParser = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* ------------------------------------------------------------------ *
   *  日期工具
   * ------------------------------------------------------------------ */

  const pad2 = (n) => String(n).padStart(2, '0');

  function toDateStr(y, m, d) {
    return `${y}-${pad2(m)}-${pad2(d)}`;
  }

  function parseDateStr(s) {
    const parts = String(s).split('-').map(Number);
    return { y: parts[0], m: parts[1], d: parts[2] };
  }

  function makeLocalDate(s) {
    const p = parseDateStr(s);
    return new Date(p.y, p.m - 1, p.d, 12, 0, 0, 0);
  }

  function fromDateObj(dt) {
    return toDateStr(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
  }

  function todayStr(now) {
    return fromDateObj(now || new Date());
  }

  function addDays(dateStr, n) {
    const dt = makeLocalDate(dateStr);
    dt.setDate(dt.getDate() + n);
    return fromDateObj(dt);
  }

  function diffDays(a, b) {
    return Math.round((makeLocalDate(b) - makeLocalDate(a)) / 86400000);
  }

  function getWeekday(dateStr) {
    return makeLocalDate(dateStr).getDay(); // 0 = 周日 … 6 = 周六
  }

  function daysInMonth(y, m) {
    return new Date(y, m, 0).getDate();
  }

  function isValidYMD(y, m, d) {
    if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
    if (y < 1900 || y > 2200 || m < 1 || m > 12) return false;
    return d >= 1 && d <= daysInMonth(y, m);
  }

  const WEEKDAY_CN = ['日', '一', '二', '三', '四', '五', '六'];

  function weekdayCN(dow) {
    return WEEKDAY_CN[dow];
  }

  function mondayOf(dateStr) {
    const dow = getWeekday(dateStr);
    return addDays(dateStr, -((dow + 6) % 7));
  }

  function isoWeek(dateStr) {
    const p = parseDateStr(dateStr);
    const date = new Date(Date.UTC(p.y, p.m - 1, p.d));
    const dayNum = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    return Math.ceil(((date - yearStart) / 86400000 + 1) / 7);
  }

  /* ------------------------------------------------------------------ *
   *  中文数字
   * ------------------------------------------------------------------ */

  const CN_DIGITS = {
    零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
    五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
  };

  function cnToNumber(s) {
    if (/^\d+$/.test(s)) return Number(s);
    if (s === '十') return 10;
    let total = 0;
    let current = 0;
    for (const ch of s) {
      if (ch === '十') {
        if (current === 0) current = 1;
        total += current * 10;
        current = 0;
      } else {
        const v = CN_DIGITS[ch];
        if (v === undefined) return NaN;
        current = v;
      }
    }
    return total + current;
  }

  /* ------------------------------------------------------------------ *
   *  重复规则
   * ------------------------------------------------------------------ */

  const CN_WEEK_MAP = {
    一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0,
    1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 0,
  };

  // 例：每天 / 每个工作日 / 每周一 / 每周一、三、五 / 每周末 / 每月15号
  const REPEAT_RE = /每(?:个)?(?:工作日|(?:周|星期|礼拜)末|天|日|(?:周|星期|礼拜)([一二三四五六日天1-7](?:(?:[、,，和及]\s*(?:周|星期|礼拜)?|[ \t]*(?:周|星期|礼拜)|)[一二三四五六日天1-7])*)|月([0-9]{1,2})(?:号|日))/;

  function matchesRule(rule, dateStr) {
    if (!rule || typeof dateStr !== 'string') return false;
    const dow = getWeekday(dateStr);
    switch (rule.freq) {
      case 'daily':
        return true;
      case 'weekdays':
        return dow >= 1 && dow <= 5;
      case 'weekly':
        return Array.isArray(rule.weekdays) && rule.weekdays.includes(dow);
      case 'monthly': {
        const p = parseDateStr(dateStr);
        return p.d === rule.day;
      }
      default:
        return false;
    }
  }

  /** 找到 >= baseDate 的第一个符合规则的日子（最多向前找约 3 年） */
  function alignRule(rule, baseDate) {
    let d = baseDate;
    for (let i = 0; i < 1100; i++) {
      if (matchesRule(rule, d)) return d;
      d = addDays(d, 1);
    }
    return baseDate;
  }

  function formatRule(rule) {
    if (!rule) return '';
    if (rule.freq === 'daily') return '每天';
    if (rule.freq === 'weekdays') return '每个工作日';
    if (rule.freq === 'weekly') {
      const days = Array.from(new Set(rule.weekdays || [])).sort(
        (a, b) => ((a + 6) % 7) - ((b + 6) % 7)
      );
      if (days.length === 2 && days.includes(0) && days.includes(6)) return '每周末';
      if (!days.length) return '每周';
      return '每周' + days.map((d) => WEEKDAY_CN[d]).join('、');
    }
    if (rule.freq === 'monthly') return `每月${rule.day}号`;
    return '';
  }

  /* ------------------------------------------------------------------ *
   *  文本处理小工具
   * ------------------------------------------------------------------ */

  function removeSpan(text, index, length) {
    return text.slice(0, index) + ' ' + text.slice(index + length);
  }

  function parseRepeat(text) {
    const m = REPEAT_RE.exec(text);
    if (!m) return { text, token: null };
    const full = m[0];
    const core = full.replace(/^每(?:个)?/, '');
    let rule = null;

    if (core === '工作日') {
      rule = { freq: 'weekdays' };
    } else if (core === '天' || core === '日') {
      rule = { freq: 'daily' };
    } else if (/^(?:周|星期|礼拜)末$/.test(core)) {
      rule = { freq: 'weekly', weekdays: [6, 0] };
    } else if (m[1]) {
      const days = [];
      for (const ch of m[1]) {
        if (ch in CN_WEEK_MAP) {
          const d = CN_WEEK_MAP[ch];
          if (!days.includes(d)) days.push(d);
        }
      }
      if (days.length) rule = { freq: 'weekly', weekdays: days };
    } else if (m[2]) {
      const day = Number(m[2]);
      if (day >= 1 && day <= 31) rule = { freq: 'monthly', day };
    }

    if (!rule) return { text, token: null };
    return {
      text: removeSpan(text, m.index, full.length),
      token: { text: full, rule },
    };
  }

  const TAG_RE = /(?<![\p{L}\p{N}])#([\p{L}\p{N}_\-]+)/gu;

  function parseTags(text) {
    const tags = [];
    TAG_RE.lastIndex = 0;
    let m;
    while ((m = TAG_RE.exec(text))) {
      const tag = m[1];
      if (tag && !tags.includes(tag)) tags.push(tag);
    }
    const cleaned = text.replace(TAG_RE, ' ');
    return { text: cleaned, tags };
  }

  // 今晚 / 明晚 / 明早 / 今早 / 后晚 …
  const EVENING_RE = /(今|明|后)(晚|早)/;

  function parseCombinedDayPeriod(text) {
    const m = EVENING_RE.exec(text);
    if (!m) return { text, token: null };
    const dayOffset = { 今: 0, 明: 1, 后: 2 }[m[1]];
    const period = { 晚: '晚上', 早: '早上' }[m[2]];
    return {
      text: removeSpan(text, m.index, m[0].length),
      token: { text: m[0], dayOffset, period },
    };
  }

  /* ------------------------------------------------------------------ *
   *  日期解析
   * ------------------------------------------------------------------ */

  const REL_DAY_RE = /(大后天|大前天|后天|前天|明天|明日|今天|今日|昨天|昨日)/;
  const REL_DAY_OFFSET = {
    今天: 0, 今日: 0, 明天: 1, 明日: 1, 后天: 2, 大后天: 3,
    昨天: -1, 昨日: -1, 前天: -2, 大前天: -3,
  };
  const DAYS_LATER_RE = /(\d{1,3})\s*天(?:之)?后/;
  const WEEKDAY_RE = /(?:(下下|下|本|这)(?:个)?)?(?:周|星期|礼拜)([一二三四五六日天1-7])/;
  const WEEKEND_RE = /(?:(下下|下|本|这)(?:个)?)?(?:周|星期|礼拜)末/;
  const YEAR_RE = /(\d{4})[年\-\/.](\d{1,2})[月\-\/.](\d{1,2})[日号]?/;
  const MONTH_DAY_RE = /(\d{1,2})月(\d{1,2})[日号]?/;
  const SLASH_MD_RE = /(?<![\d\/\-])(\d{1,2})[\/\-](\d{1,2})(?![\d\/\-])/;
  // 12.23 / 1.4 这种“月.日”写法；排除小数、版本号、时间段等单位
  const DOT_MD_RE = /(?<![\d.])(\d{1,2})\.(\d{1,2})(?![\d.])(?!\s*(?:小时|分钟|秒钟|倍|个|次|章|节|页|套|分|秒|米|公斤|千克|kg|km|元|块|万|千|百|折|成|级|岁|度|斤|两|升|克|寸|尺|亩|公里|厘米|毫米|%|％))/i;
  const REL_MONTH_RE = /(下下|下|本|这)(?:个)?月(\d{1,2})[日号]/;

  /** 把圆括号里的备注/条件内容遮住，避免其中的“12.26”被误认为日期 */
  function maskParentheses(text) {
    return text.replace(/[（(][^）)]*[）)]/g, (m) => ' '.repeat(m.length));
  }

  /**
   * 只有月.日没有年份时，选离今天最近的那一年：
   * 12 月导入的 1.1 会落到明年，1 月导入的 12.23 会落到去年，跨年计划不会错位。
   */
  function nearestMonthDay(today, mo, d) {
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const tp = parseDateStr(today);
    let best = null;
    let bestScore = Infinity;
    for (let y = tp.y - 4; y <= tp.y + 4; y++) {
      if (!isValidYMD(y, mo, d)) continue;
      const ds = toDateStr(y, mo, d);
      const score = Math.abs(diffDays(today, ds)) * 2 + (ds < today ? 1 : 0);
      if (score < bestScore) { bestScore = score; best = ds; }
    }
    return best;
  }

  function resolveWeekday(today, prefix, rawDay) {
    const target = CN_WEEK_MAP[rawDay];
    if (target === undefined) return null;
    const todayDow = getWeekday(today);
    if (!prefix) {
      const offset = (target - todayDow + 7) % 7;
      return addDays(today, offset);
    }
    const monday = mondayOf(today);
    const inWeek = (target + 6) % 7; // 周一 = 0 … 周日 = 6
    if (prefix === '本' || prefix === '这') return addDays(monday, inWeek);
    if (prefix === '下') return addDays(monday, 7 + inWeek);
    if (prefix === '下下') return addDays(monday, 14 + inWeek);
    return null;
  }

  function resolveWeekend(today, prefix) {
    const todayDow = getWeekday(today);
    const monday = mondayOf(today);
    if (!prefix) {
      if (todayDow === 6 || todayDow === 0) return today;
      return addDays(monday, 5);
    }
    if (prefix === '本' || prefix === '这') return addDays(monday, 5);
    if (prefix === '下') return addDays(monday, 12);
    if (prefix === '下下') return addDays(monday, 19);
    return null;
  }

  function parseDateToken(text, today) {
    const candidates = [];
    const search = maskParentheses(text);
    const push = (priority, m, dateStr) => {
      if (m && dateStr) candidates.push({ index: m.index, length: m[0].length, text: m[0], dateStr, priority });
    };

    let m;
    REL_DAY_RE.lastIndex = 0;
    m = REL_DAY_RE.exec(search);
    if (m) push(0, m, addDays(today, REL_DAY_OFFSET[m[1]]));

    m = DAYS_LATER_RE.exec(search);
    if (m) {
      const n = Number(m[1]);
      if (n >= 0 && n <= 3650) push(1, m, addDays(today, n));
    }

    m = WEEKDAY_RE.exec(search);
    if (m) push(2, m, resolveWeekday(today, m[1], m[2]));

    m = WEEKEND_RE.exec(search);
    if (m) push(3, m, resolveWeekend(today, m[1]));

    m = YEAR_RE.exec(search);
    if (m) {
      const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
      if (isValidYMD(y, mo, d)) push(4, m, toDateStr(y, mo, d));
    }

    m = REL_MONTH_RE.exec(search);
    if (m) {
      const tp = parseDateStr(today);
      let offset = 0;
      if (m[1] === '下') offset = 1;
      else if (m[1] === '下下') offset = 2;
      const target = new Date(tp.y, tp.m - 1 + offset, 1, 12);
      const y = target.getFullYear(), mo = target.getMonth() + 1, d = Number(m[2]);
      if (isValidYMD(y, mo, d)) push(5, m, toDateStr(y, mo, d));
    }

    m = MONTH_DAY_RE.exec(search);
    if (m) {
      const mo = Number(m[1]), d = Number(m[2]);
      if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        const tp = parseDateStr(today);
        let y = tp.y;
        for (let i = 0; i < 8; i++) {
          if (isValidYMD(y, mo, d)) {
            const ds = toDateStr(y, mo, d);
            if (ds >= today) { push(6, m, ds); break; }
          }
          y += 1;
        }
      }
    }

    m = SLASH_MD_RE.exec(search);
    if (m) {
      const mo = Number(m[1]), d = Number(m[2]);
      if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        const tp = parseDateStr(today);
        let y = tp.y;
        for (let i = 0; i < 8; i++) {
          if (isValidYMD(y, mo, d)) {
            const ds = toDateStr(y, mo, d);
            if (ds >= today) { push(7, m, ds); break; }
          }
          y += 1;
        }
      }
    }

    m = DOT_MD_RE.exec(search);
    if (m) {
      const ds = nearestMonthDay(today, Number(m[1]), Number(m[2]));
      if (ds) push(8, m, ds);
    }

    if (!candidates.length) return { text, token: null };
    candidates.sort((a, b) => a.index - b.index || a.priority - b.priority);
    const best = candidates[0];
    let cleaned = removeSpan(text, best.index, best.length);
    // 例如「12月25日 周三 开会」：吸收重复的星期信息，避免残留在标题里
    if (WEEKDAY_RE.test(cleaned)) cleaned = cleaned.replace(WEEKDAY_RE, ' ');
    if (WEEKEND_RE.test(cleaned)) cleaned = cleaned.replace(WEEKEND_RE, ' ');
    return {
      text: cleaned,
      token: { text: text.slice(best.index, best.index + best.length), date: best.dateStr },
    };
  }

  /* ------------------------------------------------------------------ *
   *  时间解析
   * ------------------------------------------------------------------ */

  const PERIOD_ALT = '凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|晚间|夜里|早|晚';

  const CN_NUM_SRC = '[零〇一二两三四五六七八九十]{1,3}';
  const RANGE_CLOCK_END_RE = new RegExp(
    `^(?:(\\d{1,2})[:：](\\d{2})|(\\d{1,2}|${CN_NUM_SRC})\\s*[点时](?:(半)|(一刻)|(三刻)|(\\d{1,2})\\s*分?|(整))?(?:钟)?)`
  );
  // 时间范围的后半段（例如 9:00-10:30、下午3点至5点）：保留结束时间与时长
  const TIME_RANGE_END_RE = new RegExp(`^\\s*(?:-|–|—|~|～|至|到)\\s*(?:(${PERIOD_ALT})\\s*)?`);

  /**
   * 解析开始时间后面的结束时间片段。
   * 支持 9:00-10:30 / 下午3点到5点半 / 晚上11点-1点（次日）。
   */
  function parseRangeEnd(text, startHour, startMinute, startPeriod) {
    const sep = TIME_RANGE_END_RE.exec(text);
    if (!sep) return null;
    const m = RANGE_CLOCK_END_RE.exec(text.slice(sep[0].length));
    if (!m) return null;
    let rawHour;
    let minute = 0;
    if (m[1] !== undefined) {
      rawHour = Number(m[1]);
      minute = Number(m[2]);
    } else {
      rawHour = cnToNumber(m[3]);
      if (m[4]) minute = 30;
      else if (m[5]) minute = 15;
      else if (m[6]) minute = 45;
      else if (m[7] !== undefined) minute = Number(m[7]);
    }
    if (!Number.isFinite(rawHour) || rawHour < 0 || rawHour > 23) return null;
    if (!Number.isFinite(minute) || minute < 0 || minute > 59) return null;

    const startMins = startHour * 60 + startMinute;
    const period = sep[1] || startPeriod || null;
    let hour = period ? applyPeriod(rawHour, period) : rawHour;
    let mins = hour * 60 + minute;
    if (mins === startMins) return null;

    if (mins <= startMins) {
      // “上午11点-1点”“3点-5点（下午）”这类靠 12 小时制补全结束时间
      const bumped = hour + 12;
      if (bumped <= 23 && bumped * 60 + minute === startMins) return null;
      if (bumped <= 23 && bumped * 60 + minute > startMins) {
        hour = bumped;
        mins = hour * 60 + minute;
      }
    }
    if (mins < startMins) {
      // “晚上11点-1点”：结束时间落在次日凌晨，保留原小时数
      const rawMins = rawHour * 60 + minute;
      if (rawHour <= 12 && rawMins < startMins) {
        hour = rawHour;
        mins = rawMins;
      }
    }
    if (mins === startMins) return null;
    return { length: sep[0].length + m[0].length, hour, minute };
  }

  /**
   * 时长：30分钟 / 1.5小时 / 一个半小时 / 两小时 / 一刻钟 …
   * 只在已经识别出开始时间后才调用，避免把“30分钟”这类文字当标题。
   */
  function parseDurationToken(text) {
    const patterns = [
      { re: /(?<![\p{L}\p{N}.])(\d+(?:\.\d+)?)\s*个?\s*(半)?\s*(?:小时|钟头)(半)?(?![\p{L}\p{N}])/u,
        calc: (m) => Math.round(parseFloat(m[1]) * 60 + (m[2] ? 30 : 0) + (m[3] ? 30 : 0)) },
      { re: /(?<![\p{L}\p{N}.])(\d+(?:\.\d+)?)\s*分钟(?![\p{L}\p{N}])/u,
        calc: (m) => Math.round(parseFloat(m[1])) },
      { re: /(?<![\p{L}\p{N}.])([一二两三四五六七八九十]{1,3}|半)\s*个?\s*(半)?\s*(?:小时|钟头)(半)?(?![\p{L}\p{N}])/u,
        calc: (m) => {
          if (m[1] === '半') return (m[2] || m[3]) ? 0 : 30;
          const n = cnToNumber(m[1]);
          if (!Number.isFinite(n)) return 0;
          return Math.round(n * 60 + (m[2] ? 30 : 0) + (m[3] ? 30 : 0));
        } },
      { re: /(?<![\p{L}\p{N}.])([一二两三四五六七八九十]{1,3})\s*分钟(?![\p{L}\p{N}])/u,
        calc: (m) => { const n = cnToNumber(m[1]); return Number.isFinite(n) ? n : 0; } },
      { re: /(?<![\p{L}\p{N}.])(一刻钟|一刻|三刻钟|三刻)(?![\p{L}\p{N}])/u,
        calc: (m) => (/^一/.test(m[1]) ? 15 : 45) },
    ];
    let best = null;
    for (const p of patterns) {
      const m = p.re.exec(text);
      if (!m) continue;
      const minutes = p.calc(m);
      if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1439) continue;
      if (!best || m.index < best.index || (m.index === best.index && m[0].length > best.length)) {
        best = { index: m.index, length: m[0].length, text: m[0], minutes };
      }
    }
    if (!best) return { text, token: null };
    return { text: removeSpan(text, best.index, best.length), token: { text: best.text, minutes: best.minutes } };
  }

  function applyPeriod(hour, period) {
    if (!period) return hour;
    if (period === '凌晨' || period === '清晨' || period === '早上' || period === '早晨' || period === '上午' || period === '早') {
      return hour === 12 ? 0 : hour;
    }
    if (period === '中午') {
      return hour >= 1 && hour <= 5 ? hour + 12 : hour;
    }
    // 下午 / 傍晚 / 晚上 / 晚间 / 夜里 / 晚
    if (hour >= 1 && hour < 12) return hour + 12;
    if (hour === 12 && (period === '晚上' || period === '晚间' || period === '夜里' || period === '晚')) return 0;
    return hour;
  }

  function validHM(hour, minute) {
    return Number.isInteger(hour) && Number.isInteger(minute) && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
  }

  /**
   * @param {string} text
   * @param {string|null} inheritedPeriod 来自“今晚 / 明晚”等组合词的时段
   */
  function parseTimeToken(text, inheritedPeriod) {
    const candidates = [];

    const colonRe = new RegExp(`(?:(${PERIOD_ALT})\\s*)?(\\d{1,2})[:：](\\d{2})`, 'g');
    let m;
    while ((m = colonRe.exec(text))) {
      const period = m[1] || inheritedPeriod || null;
      const rawHour = Number(m[2]);
      const minute = Number(m[3]);
      if (rawHour > 23 || minute > 59) continue; // 不像时间，继续找
      let hour = period ? applyPeriod(rawHour, period) : rawHour;
      if (validHM(hour, minute)) {
        candidates.push({
          index: m.index, length: m[0].length, text: m[0],
          hour, minute, hadPeriod: !!period, period: period || null,
        });
        break; // 该模式取第一个合法匹配
      }
    }

    const dianRe = new RegExp(
      `(?:(${PERIOD_ALT})\\s*)?(\\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\\s*[点时](?![点儿])(?:(半)|(一刻)|(三刻)|(\\d{1,2})\\s*分?|(整))?(?:钟)?`,
      'g'
    );
    while ((m = dianRe.exec(text))) {
      const period = m[1] || null;
      const rawHour = cnToNumber(m[2]);
      let minute = 0;
      if (m[3]) minute = 30;
      else if (m[4]) minute = 15;
      else if (m[5]) minute = 45;
      else if (m[6] !== undefined) minute = Number(m[6]);
      if (!Number.isFinite(rawHour) || rawHour < 0 || rawHour > 24) continue;
      if (!Number.isFinite(minute) || minute < 0 || minute > 59) continue;
      let hour = rawHour;
      if (period) {
        hour = applyPeriod(rawHour, period);
      } else if (!inheritedPeriod) {
        // 不带时段的“1–6 点”按下午理解（15:00 写法不受影响）
        if (rawHour >= 1 && rawHour <= 6) hour = rawHour + 12;
      }
      if (!period && inheritedPeriod) hour = applyPeriod(rawHour, inheritedPeriod);
      if (validHM(hour, minute)) {
        candidates.push({
          index: m.index, length: m[0].length, text: m[0],
          hour, minute, hadPeriod: !!period, period: period || inheritedPeriod || null,
        });
        break;
      }
    }

    if (!candidates.length) return { text, token: null };
    candidates.sort((a, b) => a.index - b.index);
    const best = candidates[0];
    let fullLength = best.length;
    const rangeEnd = parseRangeEnd(text.slice(best.index + best.length), best.hour, best.minute, best.period);
    if (rangeEnd) fullLength += rangeEnd.length;
    const time = `${pad2(best.hour)}:${pad2(best.minute)}`;
    let endTime = '';
    let durationMin = 0;
    if (rangeEnd && rangeEnd.length) {
      endTime = `${pad2(rangeEnd.hour)}:${pad2(rangeEnd.minute)}`;
      durationMin = (rangeEnd.hour * 60 + rangeEnd.minute - (best.hour * 60 + best.minute) + 1440) % 1440;
      if (!durationMin) { endTime = ''; }
    }
    return {
      text: removeSpan(text, best.index, fullLength),
      token: {
        text: text.slice(best.index, best.index + fullLength), time, hour: best.hour, minute: best.minute,
        endTime, durationMin,
      },
    };
  }

  /* ------------------------------------------------------------------ *
   *  优先级与标题
   * ------------------------------------------------------------------ */

  // !紧急 / !高 / !! → 紧急(2)；!重要 / !中 → 重要(1)
  const PRIORITY_RE = /[!！]{2}(?:紧急|高)?|[!！](?:紧急|高|重要|中)/;

  function parsePriority(text) {
    const m = PRIORITY_RE.exec(text);
    if (!m) return { text, token: null };
    const full = m[0];
    let priority = 1;
    if (/紧急|高/.test(full) || /^[!！]{2}/.test(full)) priority = 2;
    else if (/重要|中/.test(full)) priority = 1;
    return {
      text: removeSpan(text, m.index, full.length),
      token: { text: full, priority },
    };
  }

  function cleanTitle(text) {
    let s = text.replace(/\s+/g, ' ').trim();
    s = s.replace(/([,，、;；])(?:\s*[,，、;；])+/g, '$1');
    s = s.replace(/^[\s,，、;；:：·\-—]+/, '').replace(/[\s,，、;；:：·\-—]+$/, '');
    s = s.replace(/\s+([,，。！？!?])/g, '$1');
    return s.trim();
  }

  /* ------------------------------------------------------------------ *
   *  模糊时段：早上 / 上午 / 中午 / 下午 / 晚上 / 全天
   * ------------------------------------------------------------------ */

  const PERIOD_ORDER = ['全天', '凌晨', '早上', '上午', '中午', '下午', '晚上'];
  const PERIOD_WORD_SRC = '清晨|早上|早晨|上午|中午|下午|傍晚|晚上|晚间|夜里|夜晚|凌晨|一整天|全天';
  const PERIOD_SEP_SRC = '\\s*(?:和|及|与|、|,|，|到|至|~|～|-)\\s*';
  const PERIOD_LIST_SRC = `(?:${PERIOD_WORD_SRC})(?:${PERIOD_SEP_SRC}(?:${PERIOD_WORD_SRC}))*`;
  const PERIOD_ALIASES = {
    凌晨: '凌晨',
    清晨: '早上', 早上: '早上', 早晨: '早上',
    上午: '上午',
    中午: '中午',
    下午: '下午',
    傍晚: '晚上', 晚上: '晚上', 晚间: '晚上', 夜里: '晚上', 夜晚: '晚上',
    全天: '全天', 一整天: '全天',
  };

  function sortPeriods(list) {
    const unique = Array.from(new Set(list.filter((x) => PERIOD_ORDER.includes(x))));
    return unique.sort((a, b) => PERIOD_ORDER.indexOf(a) - PERIOD_ORDER.indexOf(b));
  }

  /** 接受 ['下午','晚上']、'傍晚'、'下午和晚上' 等写法，返回规范且有序的数组 */
  function normalizePeriods(list) {
    let arr = list;
    if (typeof arr === 'string') arr = [arr];
    if (!Array.isArray(arr)) return [];
    const out = [];
    const re = new RegExp(PERIOD_WORD_SRC, 'g');
    for (const raw of arr) {
      if (typeof raw !== 'string') continue;
      const s = raw.trim();
      if (!s) continue;
      if (PERIOD_ALIASES[s]) {
        out.push(PERIOD_ALIASES[s]);
        continue;
      }
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(s))) {
        const canonical = PERIOD_ALIASES[m[0]];
        if (canonical) out.push(canonical);
      }
    }
    return sortPeriods(out);
  }

  function parsePeriodWords(str) {
    return normalizePeriods(String(str == null ? '' : str));
  }

  function formatPeriods(periods) {
    return normalizePeriods(periods).join('、');
  }

  /**
   * 从去掉日期/时间/标签/优先级后的文本里取时段：
   *  - 末尾的“下午”“晚上（备注）”“  全天自由安排”
   *  - 开头的“晚上组会”“中午休息半小时”“早上第一节课后 实验报告”
   * 圆括号里的说明不参与识别（避免把“（改到下午）”当成时段）。
   * @returns {{ text: string, periods: string[], note: string }}
   */
  function extractPeriodInfo(input, txtMode) {
    let working = String(input == null ? '' : input);
    const notes = [];
    let periods = [];
    const masked = maskParentheses(working);
    const re = new RegExp(PERIOD_LIST_SRC, 'g');
    let m;
    let chosen = null;
    while ((m = re.exec(masked))) {
      const start = m.index;
      const end = start + m[0].length;
      const prev = start > 0 ? masked[start - 1] : '';
      if (prev && /[\p{L}\p{N}]/u.test(prev)) continue;
      const restOrig = working.slice(end);
      const trimmedRest = restOrig.trim();
      let note = null;
      if (trimmedRest === '') {
        note = '';
      } else if (/^[（(]/.test(trimmedRest)) {
        note = trimmedRest;
      } else if (/^[。.!！?？,，;；]+$/.test(trimmedRest) && !/[（(]/.test(restOrig)) {
        note = '';
      } else {
        const ws = working.slice(0, start).match(/\s+$/);
        if (ws && ws[0].length >= 2) note = trimmedRest;
      }
      if (note !== null) chosen = { start, note, words: m[0] };
    }

    if (chosen) {
      periods = parsePeriodWords(chosen.words);
      if (chosen.note) notes.push(chosen.note);
      working = working.slice(0, chosen.start);
    } else {
      const maskedTrim = masked.replace(/^\s+/, '');
      const lead = masked.length - maskedTrim.length;
      const pm = new RegExp(`^(${PERIOD_LIST_SRC})\\s*`).exec(maskedTrim);
      if (pm) {
        const after = working.slice(lead + pm[0].length).replace(/^\s+/, '');
        let blocked = false;
        if (/^茶/.test(after)) blocked = true;
        else if (/^饭/.test(after)) blocked = true;
        else if (/^好(?=\s|$|[，。.!！?？,~～])/.test(after)) blocked = true;
        else if (/^安(?=\s|$|[，。.!！?？,~～])/.test(after)) blocked = true;
        if (!blocked) {
          periods = parsePeriodWords(pm[1]);
          working = working.slice(0, lead) + after;
        }
      }
    }

    if (txtMode) {
      const trimmed = working.trim();
      if (!trimmed) {
        working = '';
      } else {
        const parts = trimmed.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
        if (parts.length > 1) {
          working = parts[0];
          notes.push(...parts.slice(1));
        } else {
          working = parts[0] || '';
        }
      }
    }
    return { text: working, periods: sortPeriods(periods), note: notes.join('\n') };
  }

  /* ------------------------------------------------------------------ *
   *  TXT 清单导入
   * ------------------------------------------------------------------ */

  /** 去掉常见的列表前缀：- / * / • / [ ] / [x] / 1. / 1、/ （1） 等 */
  function stripListMarker(line) {
    let s = String(line == null ? '' : line).trim();
    for (let i = 0; i < 3; i++) {
      const before = s;
      s = s.replace(/^(?:[-*]\s+|[•·]\s*)/, '');
      s = s.replace(/^\[[ xX✓√]?\]\s*/, '');
      s = s.replace(/^\d{1,3}[、)）]\s*/, '');
      s = s.replace(/^\d{1,3}\.\s+/, '');
      s = s.replace(/^[（(]\d{1,3}[)）]\s*/, '');
      s = s.trim();
      if (s === before) break;
    }
    return s;
  }

  const HEADING_DECOR_RE = /[\s【】\[\]（）()：:·\-—|｜,，。!！?？~～]/g;
  const HEADING_WORDS_RE = /^(?:安排|日程|计划|待办|事项|日程安排|安排如下)$/;

  /**
   * 解析 TXT 清单：一行一条安排，写法与快速添加相同。
   * 也支持用单独一行的日期（如“12月25日 周五：”“【12月26日】”）作为后续条目的日期标题。
   * 不写日期的条目归到当前标题日期；没有标题时归到 defaultDate（通常是今天）。
   *
   * @param {string} text
   * @param {{ now?: Date, defaultDate?: string, maxLines?: number }} [options]
   * @returns {{ entries: Array<{line:number, raw:string, parsed:object}>,
   *             headings: Array<{line:number, raw:string, date:string}>,
   *             skipped: Array<{line:number, raw:string, reason:string}> }}
   */
  function parseTxtSchedule(text, options) {
    const opts = options || {};
    const now = opts.now || new Date();
    const today = fromDateObj(now);
    let currentDate = typeof opts.defaultDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.defaultDate) ? opts.defaultDate : today;
    const entries = [];
    const headings = [];
    const skipped = [];
    const lines = String(text == null ? '' : text).replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
    const maxLines = opts.maxLines || 5000;
    let count = 0;

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i].trim();
      if (!raw) continue;
      count += 1;
      if (count > maxLines) throw new Error(`TXT 文件最多一次导入 ${maxLines} 行`);
      const cleaned = stripListMarker(raw);
      if (!cleaned) continue;
      // 分隔线 / 装饰性页脚，例如 “-----暂时先安排这么多----------”
      if (/^[-—–=_*~]{3,}/.test(cleaned)) continue;

      const r = parseInput(cleaned, { now, defaultDate: currentDate, txtMode: true });
      const titleKey = r.title.replace(HEADING_DECOR_RE, '');
      const isHeading = r.explicitDate && !r.time && !r.repeat && !r.tokens.priority && r.tags.length === 0
        && (!titleKey || HEADING_WORDS_RE.test(titleKey));
      if (isHeading) {
        currentDate = r.date;
        headings.push({ line: i + 1, raw, date: r.date });
        continue;
      }
      if (!r.title) {
        skipped.push({ line: i + 1, raw, reason: '没有识别到安排内容' });
        continue;
      }
      entries.push({ line: i + 1, raw, parsed: r });
    }
    return { entries, headings, skipped };
  }

  /* ------------------------------------------------------------------ *
   *  迁移导入：通用 CSV / TSV 与 Microsoft To Do JSON
   * ------------------------------------------------------------------ */

  const CSV_HEADER_ALIASES = {
    title: ['title', 'task', 'taskname', 'name', 'subject', 'summary', 'content', 'text', 'item', 'todo',
      '任务', '任务名', '任务名称', '任务内容', '标题', '事项', '内容', '主题', '名称', '待办', '待办事项', '待办名称'],
    note: ['notes', 'note', 'description', 'desc', 'details', 'detail', 'body', 'remarks', 'remark', 'comments',
      '备注', '描述', '说明', '详情', '详细内容', '备注说明', '内容备注'],
    list: ['list', 'listname', 'project', 'folder', 'group', '列表', '清单', '清单名称', '列表名称', '分组',
      '分组名', '所属列表', '所属清单', '项目'],
    date: ['due', 'duedate', 'duedatetime', 'duedatetimeutc', 'date', 'startdate', 'start', 'when', 'deadline',
      '截止', '截止日期', '截止时间', '到期', '到期日', '到期日期', '到期时间', '日期', '开始日期', '计划日期',
      '安排日期', '计划时间', '到期时间utc', '截止时间utc'],
    time: ['time', 'starttime', '具体时间', '开始时间', '时间', '钟点'],
    endTime: ['end', 'endtime', 'enddate', '结束', '结束时间', '结束日期'],
    reminder: ['reminder', 'remind', 'remindertime', 'reminderdate', 'remindat', 'reminderdatetime',
      '提醒', '提醒时间', '提醒日期', '通知时间'],
    completed: ['completed', 'complete', 'done', 'status', 'state', '完成', '已完成', '是否完成', '状态', '完成状态'],
    completedAt: ['completedat', 'completedtime', 'completeddate', 'completedon', 'completiontime',
      '完成时间', '完成日期', '完成于'],
    priority: ['priority', 'importance', 'important', '优先级', '重要程度', '重要性', '紧急程度', '重要'],
    tags: ['tags', 'tag', 'labels', 'label', 'categories', 'category', '标签', '分类', '类别'],
    repeat: ['repeat', 'recurrence', 'recurring', 'rrule', '重复', '重复规则', '循环', '周期'],
    duration: ['duration', 'durationminutes', 'length', '时长', '用时', '持续时间', '花费时间'],
  };

  function normHeaderCell(value) {
    return String(value == null ? '' : value).replace(/^\uFEFF/, '').trim().toLowerCase()
      .replace(/[（(][^）)]*[）)]/g, '')
      .replace(/[\s_\-./\\:：*#]+/g, '');
  }

  const CSV_ALIAS_LOOKUP = (function () {
    const map = new Map();
    for (const field of Object.keys(CSV_HEADER_ALIASES)) {
      for (const alias of CSV_HEADER_ALIASES[field]) map.set(normHeaderCell(alias), field);
    }
    return map;
  })();

  function mapCsvHeaderName(cell) {
    const key = normHeaderCell(cell);
    if (!key) return null;
    if (CSV_ALIAS_LOOKUP.has(key)) return CSV_ALIAS_LOOKUP.get(key);
    // 宽松匹配：诸如 “Due Date (Local)”“任务标题(必填)” 这类带后缀的列
    const partial = [
      ['completedat', 'completedAt'], ['completeddate', 'completedAt'], ['完成时间', 'completedAt'],
      ['endtime', 'endTime'], ['enddate', 'endTime'], ['结束时间', 'endTime'],
      ['reminder', 'reminder'], ['提醒时间', 'reminder'], ['提醒日期', 'reminder'],
      ['completed', 'completed'], ['status', 'completed'], ['完成状态', 'completed'], ['状态', 'completed'],
      ['priority', 'priority'], ['优先级', 'priority'], ['重要程度', 'priority'],
      ['duration', 'duration'], ['时长', 'duration'], ['用时', 'duration'],
      ['repeat', 'repeat'], ['recur', 'repeat'], ['重复', 'repeat'], ['循环', 'repeat'],
      ['tags', 'tags'], ['labels', 'tags'], ['标签', 'tags'], ['分类', 'tags'],
      ['listname', 'list'], ['project', 'list'], ['folder', 'list'], ['列表', 'list'], ['清单', 'list'], ['分组', 'list'],
      ['duedate', 'date'], ['duedatetime', 'date'], ['due', 'date'], ['deadline', 'date'], ['截止', 'date'], ['到期', 'date'],
      ['startdate', 'date'], ['开始日期', 'date'], ['计划日期', 'date'], ['日期', 'date'],
      ['time', 'time'], ['时间', 'time'], ['钟点', 'time'],
      ['description', 'note'], ['notes', 'note'], ['备注', 'note'], ['描述', 'note'], ['说明', 'note'], ['详情', 'note'],
      ['title', 'title'], ['subject', 'title'], ['taskname', 'title'], ['任务内容', 'title'], ['任务名称', 'title'],
      ['任务标题', 'title'], ['标题', 'title'], ['事项', 'title'], ['任务', 'title'], ['待办', 'title'],
    ];
    // 先匹配更长的词，避免 “结束时间” 被 “时间” 抢走
    const sorted = partial.slice().sort((a, b) => b[0].length - a[0].length);
    for (const [needle, field] of sorted) {
      if (key.includes(needle)) return field;
    }
    return null;
  }

  function detectCsvDelimiter(text) {
    const lines = String(text == null ? '' : text).replace(/^\uFEFF/, '').split(/\r\n|\n|\r/).filter((l) => l.trim()).slice(0, 6);
    let best = ',';
    let bestScore = 0;
    for (const delim of [',', '\t', ';', '|']) {
      let score = 0;
      for (const line of lines) {
        let inQuotes = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') inQuotes = !inQuotes;
          else if (!inQuotes && ch === delim) score += 1;
        }
      }
      if (score > bestScore) { bestScore = score; best = delim; }
    }
    return best;
  }

  /** RFC 4180 风格 CSV 解析：支持引号、双引号转义、内嵌换行、CRLF 与 BOM */
  function parseCsvText(text, delimiter) {
    const src = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    const delim = delimiter || detectCsvDelimiter(src);
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') { field += '"'; i += 1; } else inQuotes = false;
        } else field += ch;
      } else if (ch === '"' && field === '') {
        inQuotes = true;
      } else if (ch === delim) {
        row.push(field); field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && src[i + 1] === '\n') i += 1;
        row.push(field); field = '';
        rows.push(row); row = [];
      } else field += ch;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    while (rows.length && rows[rows.length - 1].every((c) => !String(c).trim())) rows.pop();
    return { rows, delimiter: delim };
  }

  function decodeEntities(s) {
    const named = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    return String(s)
      .replace(/&(nbsp|amp|lt|gt|quot|apos);/gi, (m, e) => named[e.toLowerCase()] || m)
      .replace(/&#x([0-9a-f]+);/gi, (m, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (m, num) => String.fromCodePoint(Number(num)));
  }

  function htmlToText(input) {
    let s = String(input == null ? '' : input);
    if (!/<[a-z!/][^>]*>/i.test(s)) return decodeEntities(s).trim();
    s = s.replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\s*\/\s*(p|div|li|h[1-6]|tr)\s*>/gi, '\n')
      .replace(/<\s*li[^>]*>/gi, '• ')
      .replace(/<[^>]+>/g, '');
    return decodeEntities(s).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function padTime(hour, minute) {
    return `${pad2(hour)}:${pad2(minute)}`;
  }

  function validTime(hour, minute) {
    return Number.isInteger(hour) && Number.isInteger(minute) && hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
  }

  /**
   * 解析单元格里的日期/时间。支持 ISO、常见中文/英文日期、Excel 风格与自然语言。
   * @returns {{date:string|null,time:string|null,hasDate:boolean}}
   */
  function parseCellDateTime(value, today) {
    const s = String(value == null ? '' : value).trim();
    if (!s) return { date: null, time: null, hasDate: false };
    const anchor = today || fromDateObj(new Date());

    // 带时区的 ISO 日期时间：转成本地时间
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
      const d = new Date(s);
      if (!Number.isNaN(d.getTime())) {
        return { date: toDateStr(d.getFullYear(), d.getMonth() + 1, d.getDate()), time: padTime(d.getHours(), d.getMinutes()), hasDate: true };
      }
    }

    // YYYY-MM-DD / YYYY/M/D / YYYY.M.D / YYYY年M月D日 [HH:mm[:ss] [am|pm]]
    let m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?(?:[T\s]+(\d{1,2})[:：](\d{2})(?::\d{2})?(?:\s*(am|pm))?)?\s*$/i.exec(s);
    if (m) {
      const y = Number(m[1]); const mo = Number(m[2]); const d = Number(m[3]);
      if (!isValidYMD(y, mo, d)) return { date: null, time: null, hasDate: false };
      let time = null;
      if (m[4] !== undefined) {
        let h = Number(m[4]); const mi = Number(m[5]);
        if (/pm/i.test(m[6] || '') && h < 12) h += 12;
        if (/am/i.test(m[6] || '') && h === 12) h = 0;
        if (validTime(h, mi)) time = padTime(h, mi);
      }
      return { date: toDateStr(y, mo, d), time, hasDate: true };
    }

    // M/D/YYYY 或 M-D-YYYY（英文导出里常见的月/日/年）
    m = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{4})(?:\s+(\d{1,2})[:：](\d{2}))?$/.exec(s);
    if (m) {
      const mo = Number(m[1]); const d = Number(m[2]); const y = Number(m[3]);
      if (!isValidYMD(y, mo, d)) return { date: null, time: null, hasDate: false };
      let time = null;
      if (m[4] !== undefined) {
        const h = Number(m[4]); const mi = Number(m[5]);
        if (validTime(h, mi)) time = padTime(h, mi);
      }
      return { date: toDateStr(y, mo, d), time, hasDate: true };
    }

    // 2026-12-25 这类只有日期、带星期或时间说明的情况，交给自然语言解析器
    const p = parseDateStr(anchor);
    const anchorDate = new Date(p.y, p.m - 1, p.d, 12, 0, 0, 0);
    const r = parseInput(s, { now: anchorDate, defaultDate: anchor });
    if (r.time || r.explicitDate) {
      return { date: r.explicitDate ? r.date : null, time: r.time || null, hasDate: !!r.explicitDate };
    }
    return { date: null, time: null, hasDate: false };
  }

  function mapPriorityValue(value) {
    const raw = String(value == null ? '' : value).trim().toLowerCase();
    if (!raw) return 0;
    if (/urgent|紧急|最高|非常高|关键/.test(raw)) return 2;
    if (/high|important|重要|高/.test(raw)) return 1;
    if (/medium|normal|low|普通|一般|低|中/.test(raw)) return 0;
    // 纯数字按 Todoist 的 1–4 优先级理解：1/2 普通，3 重要，4 紧急
    if (raw === '4') return 2;
    if (raw === '3') return 1;
    return 0;
  }

  function mapCompletedValue(value) {
    const raw = String(value == null ? '' : value).trim().toLowerCase();
    if (!raw) return false;
    if (['true', 'yes', 'y', '1', 'done', 'completed', 'complete', '已完成', '完成', '是', '√', '✓', '☑', 'checked', 'closed'].includes(raw)) return true;
    if (['false', 'no', 'n', '0', 'notstarted', 'not started', 'inprogress', 'in progress', 'waitingonothers', 'deferred', '未完成', '进行中', '否', '待办', 'open'].includes(raw)) return false;
    if (/^(未|不|没有)/.test(raw)) return false;
    return /已完成|完成|completed|done/.test(raw);
  }

  function splitTagList(value) {
    if (Array.isArray(value)) return value.map((v) => String(v == null ? '' : v).trim().replace(/^#+/, '')).filter(Boolean);
    return String(value == null ? '' : value)
      .split(/[,，;；、|/]+/)
      .map((s) => s.trim().replace(/^#+/, ''))
      .filter(Boolean);
  }

  function parseRepeatValue(value, dateStr) {
    const s = String(value == null ? '' : value).trim();
    if (!s) return null;
    const low = s.toLowerCase();
    if (/^(none|no|不重复|无|false|0)$/.test(low)) return null;
    if (/rrule|freq=/.test(low)) {
      const freq = /FREQ=([A-Z]+)/i.exec(s);
      const byday = /BYDAY=([A-Z,]+)/i.exec(s);
      const interval = /INTERVAL=(\d+)/i.exec(s);
      if (interval && Number(interval[1]) > 1) return null;
      if (!freq) return null;
      const f = freq[1].toUpperCase();
      if (f === 'DAILY') return { freq: 'daily' };
      if (f === 'WEEKLY') {
        const map = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 0 };
        let days = byday ? byday[1].split(',').map((d) => map[d.trim().slice(0, 2).toUpperCase()]).filter((d) => d !== undefined) : [];
        if (!days.length && dateStr) days = [getWeekday(dateStr)];
        days = Array.from(new Set(days));
        if (!days.length) return null;
        if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))) return { freq: 'weekdays' };
        return { freq: 'weekly', weekdays: days };
      }
      if (f === 'MONTHLY') {
        const bymonthday = /BYMONTHDAY=(\d+)/i.exec(s);
        const day = bymonthday ? Number(bymonthday[1]) : (dateStr ? parseDateStr(dateStr).d : 0);
        return day >= 1 && day <= 31 ? { freq: 'monthly', day } : null;
      }
      if (f === 'WEEKDAYS') return { freq: 'weekdays' };
      return null;
    }
    if (/(weekday|工作日)/.test(low)) return { freq: 'weekdays' };
    if (/(daily|每天|每日|every\s*day|everyday)/.test(low)) return { freq: 'daily' };
    if (/(monthly|每月|每个月|every\s*month)/.test(low)) {
      const dm = /(\d{1,2})\s*[号日]/.exec(s);
      const day = dm ? Number(dm[1]) : (dateStr ? parseDateStr(dateStr).d : 0);
      return day >= 1 && day <= 31 ? { freq: 'monthly', day } : null;
    }
    if (/(weekly|每周|每星期|every\s*week)/.test(low)) return dateStr ? { freq: 'weekly', weekdays: [getWeekday(dateStr)] } : null;
    return null;
  }

  function parseDurationValue(value) {
    const s = String(value == null ? '' : value).trim();
    if (!s) return 0;
    if (/^\d+(?:\.\d+)?$/.test(s)) { const n = Math.round(Number(s)); return n > 0 && n < 1440 ? n : 0; }
    const res = parseDurationToken(s);
    if (res.token) return res.token.minutes;
    const hm = /^(\d+)\s*h(?:\s*(\d+)\s*m?)?$/i.exec(s);
    if (hm) { const n = Number(hm[1]) * 60 + Number(hm[2] || 0); return n > 0 && n < 1440 ? n : 0; }
    return 0;
  }

  function computeDuration(startTime, endTime) {
    if (!startTime || !endTime) return 0;
    const [sh, sm] = startTime.split(':').map(Number);
    const [eh, em] = endTime.split(':').map(Number);
    const d = (eh * 60 + em - (sh * 60 + sm) + 1440) % 1440;
    return d > 0 && d < 1440 ? d : 0;
  }

  const DEFAULT_LIST_NAMES = ['tasks', 'task', '任务', '默认', '默认列表', 'default', 'defaultlist', '待办', '待办事项', 'todos'];

  /**
   * 通用 CSV / TSV 迁移导入：按表头自动映射列名。
   * 没有日期的条目会标记 undated:true，由应用放进独立「提醒」栏目。
   * @returns {{entries:Array, headings:Array, skipped:Array, meta:object}}
   */
  function parseCsvSchedule(text, options) {
    const opts = options || {};
    const now = opts.now || new Date();
    const today = fromDateObj(now);
    const parsedCsv = parseCsvText(text, opts.delimiter);
    const rows = parsedCsv.rows;
    if (!rows.length) throw new Error('CSV 文件是空的');
    const maxRows = opts.maxRows || 5000;
    if (rows.length > maxRows + 1) throw new Error(`CSV 文件最多一次导入 ${maxRows} 行`);

    let headerIdx = -1;
    let cols = null;
    for (let i = 0; i < Math.min(rows.length, 6); i++) {
      const map = { found: 0 };
      const used = {};
      let found = 0;
      for (let c = 0; c < rows[i].length; c++) {
        const field = mapCsvHeaderName(rows[i][c]);
        if (field && used[field] === undefined) { used[field] = c; found += 1; }
      }
      if (found >= 2 || (found === 1 && used.title !== undefined)) {
        if (used.title !== undefined) { headerIdx = i; cols = { ...used, found }; break; }
      }
      if (found > 1) { headerIdx = i; cols = { ...used, found }; break; }
    }
    if (headerIdx < 0 || !cols || cols.title === undefined) {
      throw new Error('CSV 需要在首行提供列名，且至少包含任务标题列（Title / 任务 / 标题）');
    }

    const entries = [];
    const skipped = [];
    let undated = 0;
    let completedCount = 0;
    let withRepeat = 0;
    for (let i = headerIdx + 1; i < rows.length; i++) {
      const cells = rows[i];
      const rec = {};
      for (const field of Object.keys(cols)) {
        if (field === 'found') continue;
        const idx = cols[field];
        if (idx !== undefined) rec[field] = String(cells[idx] == null ? '' : cells[idx]).trim();
      }
      if (!Object.values(rec).some((v) => v)) continue;
      const lineNo = i + 1;
      const title = (rec.title || '').replace(/\s+/g, ' ').trim();
      if (!title) { skipped.push({ line: lineNo, raw: cells.join(parsedCsv.delimiter).slice(0, 120), reason: '没有任务标题' }); continue; }

      const due = parseCellDateTime(rec.date, today);
      const remindAt = parseCellDateTime(rec.reminder, today);
      const timeCell = rec.time ? parseCellDateTime(rec.time, today) : { time: null, date: null };
      const done = mapCompletedValue(rec.completed);
      let dateStr = due.date || remindAt.date || null;
      let time = timeCell.time || due.time || remindAt.time || '';
      if (!dateStr && time) dateStr = today;

      let note = rec.note || '';
      if (done && rec.completedAt) note = note; // completedAt 只用于完成时间
      const tags = splitTagList(rec.tags);
      const listName = (rec.list || '').trim();
      if (listName && !DEFAULT_LIST_NAMES.includes(listName.toLowerCase()) && !tags.includes(listName)) tags.push(listName);
      const repeat = parseRepeatValue(rec.repeat, dateStr || today);
      if (repeat) withRepeat += 1;

      let endTime = '';
      if (rec.endTime) {
        const endParsed = parseCellDateTime(rec.endTime, today);
        if (endParsed.time && time) endTime = endParsed.time;
      }
      let durationMin = 0;
      if (endTime) durationMin = computeDuration(time, endTime);
      if (!durationMin && rec.duration) {
        durationMin = parseDurationValue(rec.duration);
        if (durationMin && time) {
          const [sh, sm] = time.split(':').map(Number);
          const endMins = sh * 60 + sm + durationMin;
          if (endMins < 1440) endTime = padTime(Math.floor(endMins / 60), endMins % 60);
        }
      }
      if (endTime && !durationMin) durationMin = computeDuration(time, endTime);
      if (!time) { endTime = ''; durationMin = 0; }

      let completedAt = null;
      if (done) {
        const ca = rec.completedAt ? parseCellDateTime(rec.completedAt, today) : null;
        if (ca && ca.date) {
          const [y, mo, d] = ca.date.split('-').map(Number);
          const [hh, mm] = (ca.time || '12:00').split(':').map(Number);
          completedAt = new Date(y, mo - 1, d, hh, mm, 0, 0).toISOString();
        } else completedAt = now.toISOString();
      }

      const undatedRow = !dateStr;
      if (undatedRow) undated += 1;
      if (done) completedCount += 1;
      const parsed = {
        title: title.slice(0, 200),
        date: dateStr || '',
        undated: undatedRow,
        time,
        endTime,
        durationMin,
        priority: mapPriorityValue(rec.priority),
        tags: tags.slice(0, 12),
        periods: [],
        note: note.slice(0, 1000),
        repeat,
        remind: !!time,
        done,
        completedAt,
        source: 'csv',
      };
      entries.push({ line: lineNo, raw: cells.join(parsedCsv.delimiter).slice(0, 300), parsed });
    }
    if (!entries.length) throw new Error('CSV 里没有找到可以导入的任务（请检查是否只有表头）');
    return {
      entries, headings: [], skipped,
      meta: {
        kind: 'csv', delimiter: parsedCsv.delimiter, total: entries.length,
        undated, completed: completedCount, repeat: withRepeat,
      },
    };
  }

  function graphDateTimeParts(value) {
    // @returns {{date:string|null,time:string|null,iso:string|null}}
    if (value == null) return { date: null, time: null, iso: null };
    if (typeof value === 'string') {
      const s = value.trim();
      if (!s) return { date: null, time: null, iso: null };
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { date: s, time: null, iso: null };
      const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s);
      if (hasZone) {
        const d = new Date(s);
        if (!Number.isNaN(d.getTime())) {
          return {
            date: toDateStr(d.getFullYear(), d.getMonth() + 1, d.getDate()),
            time: hasTimePart(s) ? padTime(d.getHours(), d.getMinutes()) : null,
            iso: d.toISOString(),
          };
        }
      }
      const dm = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(s);
      if (dm) return { date: dm[1], time: `${dm[2]}:${dm[3]}`, iso: null };
      const dOnly = /^(\d{4}-\d{2}-\d{2})/.exec(s);
      if (dOnly) return { date: dOnly[1], time: null, iso: null };
      return { date: null, time: null, iso: null };
    }
    if (typeof value === 'object') {
      let dt = value.dateTime || value.date || value.value;
      if (!dt) return { date: null, time: null, iso: null };
      const tz = String(value.timeZone || '').trim();
      if (typeof dt !== 'string') return { date: null, time: null, iso: null };
      const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(dt);
      if (hasZone) {
        const d = new Date(dt);
        if (Number.isNaN(d.getTime())) return { date: null, time: null, iso: null };
        return {
          date: toDateStr(d.getFullYear(), d.getMonth() + 1, d.getDate()),
          time: hasTimePart(dt) ? padTime(d.getHours(), d.getMinutes()) : null,
          iso: d.toISOString(),
        };
      }
      if (tz && !/^(UTC|Etc\/UTC|GMT)$/i.test(tz)) {
        // 带命名时区但没有偏移：按当地时间理解（To Do / Graph 导出常见）
        const dm = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(dt);
        if (dm) return { date: dm[1], time: `${dm[2]}:${dm[3]}`, iso: null };
        return { date: null, time: null, iso: null };
      }
      const dm = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})/.exec(dt);
      if (dm) {
        const d = new Date(dt + (/[zZ]$/.test(dt) ? '' : 'Z'));
        if (!Number.isNaN(d.getTime())) {
          return { date: toDateStr(d.getFullYear(), d.getMonth() + 1, d.getDate()), time: padTime(d.getHours(), d.getMinutes()), iso: d.toISOString() };
        }
        return { date: dm[1], time: `${dm[2]}:${dm[3]}`, iso: null };
      }
      const dOnly = /^(\d{4}-\d{2}-\d{2})/.exec(dt);
      if (dOnly) return { date: dOnly[1], time: null, iso: null };
    }
    return { date: null, time: null, iso: null };
  }

  function hasTimePart(s) {
    return /[T ]\d{2}:\d{2}/.test(String(s || ''));
  }

  function mapTodoRecurrence(rec, dateStr) {
    if (!rec) return null;
    if (typeof rec === 'string') return parseRepeatValue(rec, dateStr);
    if (typeof rec !== 'object') return null;
    const pat = rec.pattern || rec;
    const typeRaw = String(pat.type || pat.freq || '').toLowerCase();
    const interval = Number(pat.interval || 1);
    if (interval !== 1) return null;
    if (typeRaw === 'daily') return { freq: 'daily' };
    if (typeRaw === 'weekdays') return { freq: 'weekdays' };
    if (typeRaw === 'weekly') {
      const map = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };
      let days = Array.isArray(pat.daysOfWeek) ? pat.daysOfWeek.map((d) => map[String(d).toLowerCase()]).filter((d) => d !== undefined) : [];
      if (!days.length && dateStr) days = [getWeekday(dateStr)];
      days = Array.from(new Set(days));
      if (!days.length) return null;
      if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))) return { freq: 'weekdays' };
      return { freq: 'weekly', weekdays: days };
    }
    if (typeRaw === 'monthly' || typeRaw === 'absolutemonthly') {
      const day = Number(pat.dayOfMonth) || (dateStr ? parseDateStr(dateStr).d : 0);
      return day >= 1 && day <= 31 ? { freq: 'monthly', day } : null;
    }
    return null;
  }

  function todoTaskTitle(raw) {
    for (const key of ['title', 'subject', 'name', 'Task']) {
      if (typeof raw[key] === 'string' && raw[key].trim()) return raw[key].trim();
    }
    return '';
  }

  /**
   * Microsoft To Do 导出 JSON（Graph API、ms-todo-export、TodoTools、Todoist CSV 转换器等常见结构）。
   * 接受：列表数组 [{displayName, tasks:[...]}]、{lists:[...]}、{value:[tasks]}、单个任务对象。
   * @returns {{entries:Array, headings:Array, skipped:Array, meta:object}}
   */
  function parseTodoJson(input, options) {
    const opts = options || {};
    const now = opts.now || new Date();
    let root = input;
    if (typeof root === 'string') {
      try { root = JSON.parse(root.replace(/^\uFEFF/, '')); } catch (err) { throw new Error('不是有效的 JSON 文件'); }
    }
    if (!root || typeof root !== 'object') throw new Error('不是有效的 Microsoft To Do 导出文件');

    const lists = [];
    const pushList = (name, tasks) => { if (Array.isArray(tasks)) lists.push({ name: String(name || ''), tasks }); };

    function scan(obj, depth) {
      if (depth > 8 || obj == null) return;
      if (Array.isArray(obj)) { for (const it of obj) scan(it, depth + 1); return; }
      if (typeof obj !== 'object') return;
      if (Array.isArray(obj.tasks)) {
        pushList(obj.displayName || obj.name || obj.listName || obj.list || '', obj.tasks);
        return;
      }
      if (Array.isArray(obj.lists)) { for (const it of obj.lists) scan(it, depth + 1); return; }
      if (Array.isArray(obj.value)) {
        const items = obj.value;
        if (items.length && items.every((it) => it && typeof it === 'object' && (typeof it.title === 'string' || typeof it.subject === 'string'))) {
          pushList('', items);
          return;
        }
        for (const it of items) scan(it, depth + 1);
        return;
      }
      if (typeof obj.title === 'string' || typeof obj.subject === 'string') {
        pushList('', [obj]);
        return;
      }
      for (const k of Object.keys(obj)) {
        if (k === 'tasks' || k === 'lists' || k === 'value') continue;
        const v = obj[k];
        if (v && typeof v === 'object') scan(v, depth + 1);
      }
    }
    scan(root, 0);
    if (!lists.length) {
      throw new Error('没有在文件里找到任务。请导出包含 title / status / dueDateTime 字段的 Microsoft To Do 任务 JSON。');
    }

    const entries = [];
    const skipped = [];
    let line = 0;
    let undated = 0;
    let completedCount = 0;
    let withRepeat = 0;
    const listNames = [];
    for (const list of lists) {
      const listName = String(list.name || '').trim();
      if (listName && !listNames.includes(listName)) listNames.push(listName);
      for (const raw of list.tasks) {
        line += 1;
        if (!raw || typeof raw !== 'object') { skipped.push({ line, raw: '', reason: '不是任务对象' }); continue; }
        const title = todoTaskTitle(raw);
        if (!title) { skipped.push({ line, raw: '', reason: '没有任务标题' }); continue; }

        const noteParts = [];
        const body = raw.body;
        if (typeof body === 'string') { const t = htmlToText(body); if (t) noteParts.push(t); }
        else if (body && typeof body === 'object' && typeof body.content === 'string') { const t = htmlToText(body.content); if (t) noteParts.push(t); }
        if (typeof raw.notes === 'string' && raw.notes.trim()) noteParts.push(raw.notes.trim());
        if (typeof raw.note === 'string' && raw.note.trim()) noteParts.push(raw.note.trim());
        if (Array.isArray(raw.checklistItems)) {
          const lines = raw.checklistItems
            .filter((x) => x && (typeof x.displayName === 'string' || typeof x.title === 'string'))
            .map((x) => `${x.isChecked ? '☑' : '☐'} ${String(x.displayName != null ? x.displayName : x.title).trim()}`);
          if (lines.length) noteParts.push(lines.join('\n'));
        }
        if (Array.isArray(raw.steps)) {
          const lines = raw.steps
            .filter((x) => x && (typeof x.displayName === 'string' || typeof x.title === 'string'))
            .map((x) => `${x.isChecked || x.checked ? '☑' : '☐'} ${String(x.displayName != null ? x.displayName : x.title).trim()}`);
          if (lines.length) noteParts.push(lines.join('\n'));
        }

        const statusRaw = raw.status != null ? raw.status : raw.completed;
        const status = String(statusRaw == null ? '' : statusRaw).trim().toLowerCase();
        const done = ['completed', 'complete', 'done', 'true', 'yes', '1', '已完成'].includes(status)
          || raw.completed === true || raw.done === true
          || !!raw.completedDateTime;

        const dueValue = raw.dueDateTime != null ? raw.dueDateTime : (raw.due != null ? raw.due : raw.dueDate);
        const due = graphDateTimeParts(dueValue);
        const reminderValue = raw.reminderDateTime != null ? raw.reminderDateTime : (raw.reminder != null ? raw.reminder : raw.remindAt);
        const reminderOn = raw.isReminderOn !== false;
        const reminder = reminderOn ? graphDateTimeParts(reminderValue) : { date: null, time: null, iso: null };
        const timeField = raw.time && /^\d{1,2}:\d{2}$/.test(String(raw.time)) ? String(raw.time).padStart(5, '0') : '';

        let dateStr = due.date || reminder.date || null;
        let time = timeField || reminder.time || '';
        if (!due.date && raw.time && /^\d{4}-\d{2}-\d{2}$/.test(String(raw.time))) dateStr = String(raw.time);
        if (!dateStr && time) dateStr = fromDateObj(now);

        const tags = [];
        for (const key of ['tags', 'categories', 'labels']) {
          if (Array.isArray(raw[key])) {
            for (const t of raw[key]) {
              const clean = String(t == null ? '' : t).trim().replace(/^#+/, '');
              if (clean && !tags.includes(clean)) tags.push(clean);
            }
          }
        }
        if (listName && !DEFAULT_LIST_NAMES.includes(listName.toLowerCase()) && !tags.includes(listName)) tags.push(listName.slice(0, 24));

        let priority = 0;
        const imp = String(raw.importance != null ? raw.importance : (raw.priority != null ? raw.priority : '')).trim().toLowerCase();
        if (imp === 'high' || imp === 'important') priority = 1;
        else if (imp === 'urgent') priority = 2;
        else if (imp) priority = mapPriorityValue(imp);

        const rule = mapTodoRecurrence(raw.recurrence || raw.recur, dateStr || null);
        if (rule) withRepeat += 1;

        let completedAt = null;
        if (done) {
          const cdt = graphDateTimeParts(raw.completedDateTime || raw.completedAt);
          if (cdt.iso) completedAt = cdt.iso;
          else if (cdt.date) {
            const [y, mo, d] = cdt.date.split('-').map(Number);
            const [hh, mm] = (cdt.time || '12:00').split(':').map(Number);
            completedAt = new Date(y, mo - 1, d, hh, mm, 0, 0).toISOString();
          } else completedAt = now.toISOString();
        }

        const undatedRow = !dateStr;
        if (undatedRow) undated += 1;
        if (done) completedCount += 1;
        const parsed = {
          title: title.slice(0, 200),
          date: dateStr || '',
          undated: undatedRow,
          time,
          endTime: '',
          durationMin: 0,
          priority,
          tags: tags.slice(0, 12),
          periods: [],
          note: noteParts.join('\n\n').slice(0, 1000),
          repeat: rule,
          remind: !!time && !done,
          done,
          completedAt,
          source: 'todo',
          list: listName,
        };
        entries.push({ line, raw: title.slice(0, 120), parsed });
      }
    }
    if (!entries.length) throw new Error('文件里没有可导入的任务');
    return {
      entries, headings: [], skipped,
      meta: {
        kind: 'todo-json', total: entries.length, lists: listNames.length, listNames,
        undated, completed: completedCount, repeat: withRepeat,
      },
    };
  }

  /* ------------------------------------------------------------------ *
   *  主入口
   * ------------------------------------------------------------------ */

  /**
   * @param {string} rawInput 用户输入
   * @param {{ now?: Date, defaultDate?: string, txtMode?: boolean }} [options]
   *        now 用于计算“今天/明天”，defaultDate 为未写日期时的归属日（通常是正在查看的日期）
   */
  function parseInput(rawInput, options) {
    const opts = options || {};
    const now = opts.now || new Date();
    const today = fromDateObj(now);
    const defaultDate = opts.defaultDate || today;
    let text = String(rawInput == null ? '' : rawInput).replace(/\r?\n/g, ' ');

    const tagRes = parseTags(text);
    text = tagRes.text;
    const tags = tagRes.tags;

    const specialRes = parseCombinedDayPeriod(text);
    text = specialRes.text;
    const special = specialRes.token;

    const repeatRes = parseRepeat(text);
    text = repeatRes.text;
    const repeat = repeatRes.token;

    const dateRes = parseDateToken(text, today);
    text = dateRes.text;
    const dateToken = dateRes.token;

    const timeRes = parseTimeToken(text, special ? special.period : null);
    text = timeRes.text;
    const timeToken = timeRes.token;

    // 只有写了开始时间，“30分钟 / 1.5小时 / 一个半小时”才会被当作时长
    let durationToken = null;
    if (timeToken) {
      if (!timeToken.endTime) {
        const durRes = parseDurationToken(text);
        if (durRes.token) {
          text = durRes.text;
          durationToken = durRes.token;
          timeToken.durationMin = durRes.token.minutes;
          const endMins = timeToken.hour * 60 + timeToken.minute + durRes.token.minutes;
          if (endMins < 1440) {
            timeToken.endTime = `${pad2(Math.floor(endMins / 60))}:${pad2(endMins % 60)}`;
          }
        }
      } else if (timeToken.durationMin) {
        durationToken = { text: `${timeToken.durationMin} 分钟`, minutes: timeToken.durationMin, derived: true };
      }
    }

    const prioRes = parsePriority(text);
    text = prioRes.text;
    const priorityToken = prioRes.token;

    const periodInfo = extractPeriodInfo(text, !!opts.txtMode);
    text = periodInfo.text;
    let periods = periodInfo.periods;
    const note = periodInfo.note;
    // “今晚 / 明晚 / 今早” 等没有具体钟点时，也归入对应时段
    if (special && !timeToken) {
      const sp = special.period === '晚上' ? '晚上' : special.period === '早上' ? '早上' : '';
      if (sp) periods = sortPeriods(periods.concat(sp));
    }

    const title = cleanTitle(text);

    let explicitDate = null;
    let dateTokenOut = dateToken;
    if (dateToken) {
      explicitDate = dateToken.date;
    } else if (special) {
      explicitDate = addDays(today, special.dayOffset);
      dateTokenOut = { text: special.text, date: explicitDate };
    }

    const baseDate = explicitDate || defaultDate;
    const rule = repeat ? repeat.rule : null;
    const date = rule ? alignRule(rule, baseDate) : baseDate;

    return {
      title,
      date,                 // 最终归属日期（重复任务为首次发生日期）
      baseDate,
      explicitDate: !!explicitDate,
      time: timeToken ? timeToken.time : '',
      endTime: timeToken ? (timeToken.endTime || '') : '',
      durationMin: timeToken ? (timeToken.durationMin || 0) : 0,
      priority: priorityToken ? priorityToken.priority : 0,
      tags,
      periods,
      note,
      repeat: rule,
      remind: !!timeToken,
      tokens: {
        date: dateTokenOut,
        time: timeToken,
        duration: durationToken,
        priority: priorityToken,
        repeat,
        special,
      },
    };
  }

  return {
    parseInput,
    // 日期工具
    pad2, toDateStr, parseDateStr, todayStr, addDays, diffDays, getWeekday,
    daysInMonth, isValidYMD, weekdayCN, mondayOf, isoWeek,
    // 重复规则
    matchesRule, alignRule, formatRule,
    // 其他
    cnToNumber, cleanTitle,
    // 时间范围与时长
    parseRangeEnd, parseDurationToken,
    // 时段
    PERIOD_ORDER, normalizePeriods, parsePeriodWords, formatPeriods,
    // TXT 清单
    stripListMarker, parseTxtSchedule,
    // 迁移导入
    parseCsvText, detectCsvDelimiter, parseCsvSchedule, parseTodoJson,
    parseCellDateTime, mapPriorityValue, htmlToText,
  };
});
