// 只提醒未發生事項的共用判斷（Lin 2026-12-31）
// 門檻：待辦到期日已過 >7 天、無日期待辦建立 >30 天、
// 備忘建立 >30 天（內容含未來日期者除外）、採買待買加入 >90 天，
// 都不再出現在提醒/查詢清單；舊資料保留，後台搜尋可查。
const DAY = 86400000;

function tsMs(v) {
  if (!v) return 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  const t = new Date(v).getTime();
  return isNaN(t) ? 0 : t;
}
function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x.getTime();
}

// 待辦到期日（只有月/日）：以建立時間推年份，避免 12 月建立的 1 月待辦被誤判過期
function todoDueMs(d, now) {
  if (!d || !d.dueMonth || !d.dueDay) return null;
  const created = tsMs(d.timestamp);
  const baseYear = created ? new Date(created).getFullYear() : now.getFullYear();
  let due = new Date(baseYear, d.dueMonth - 1, d.dueDay).getTime();
  if (created && due < startOfDay(created) - DAY) {
    due = new Date(baseYear + 1, d.dueMonth - 1, d.dueDay).getTime();
  }
  return due;
}

function isUpcomingTodo(d, now) {
  if (!d || d.done) return false;
  const due = todoDueMs(d, now);
  if (due !== null) return due >= startOfDay(now) - 7 * DAY;
  const created = tsMs(d.timestamp);
  if (!created) return true;
  return now.getTime() - created <= 30 * DAY;
}

// 備忘內容裡的日期（YYYY/M/D 或 M/D）：回傳最近一次發生時間
function noteDateMs(content, now) {
  const s = String(content || "");
  let m = s.match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]).getTime();
  m = s.match(/(?:^|[^\d])(\d{1,2})\/(\d{1,2})(?:[^\d]|$)/);
  if (m) {
    const mo = +m[1], da = +m[2];
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
      let t = new Date(now.getFullYear(), mo - 1, da).getTime();
      if (t < startOfDay(now) - 7 * DAY) t = new Date(now.getFullYear() + 1, mo - 1, da).getTime();
      return t;
    }
  }
  return null;
}

function isUpcomingNote(d, now) {
  if (!d) return false;
  const nd = noteDateMs(d.content, now);
  if (nd !== null) return nd >= startOfDay(now) - 7 * DAY;
  const created = tsMs(d.timestamp);
  if (!created) return true;
  return now.getTime() - created <= 30 * DAY;
}

function isUpcomingShopping(d, now) {
  if (!d || d.done) return false;
  const created = tsMs(d.timestamp);
  if (!created) return true;
  return now.getTime() - created <= 90 * DAY;
}

function apptMs(d) {
  const m = String(d?.date || "").match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (!m) return null;
  const t = String(d?.time || "").match(/(\d{1,2}):(\d{2})/);
  return new Date(+m[1], +m[2] - 1, +m[3], t ? +t[1] : 23, t ? +t[2] : 59).getTime();
}
function isUpcomingAppt(d, now) {
  const ms = apptMs(d);
  return ms !== null && ms >= now.getTime() - 12 * 3600000;
}

// ---------- 統一排版 ----------
// 標題行、空行、逐項分行；金額千分位；分隔線一致
const SEP = "────────────";
const money = (n) => `$${Number(n || 0).toLocaleString("en-US")}`;
function title(t) { return t; }
function section(t, lines) {
  const body = (lines || []).filter((x) => x !== null && x !== undefined && x !== "");
  return body.length ? `${t}\n${body.join("\n")}` : t;
}
function joinBlocks(blocks) {
  return blocks.filter((b) => b !== null && b !== undefined && b !== "").join("\n\n");
}

module.exports = {
  DAY, tsMs, todoDueMs, isUpcomingTodo, noteDateMs, isUpcomingNote,
  isUpcomingShopping, apptMs, isUpcomingAppt, SEP, money, title, section, joinBlocks,
};
