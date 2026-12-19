/**
 * 本地日期工具：待办的 due 是「用户本地日历上的日期」（YYYY-MM-DD），
 * 不能拿 UTC 的 toISOString().slice(0,10) 算——东八区早上 8 点前 UTC 还是昨天，
 * 会把今天到期的算成逾期、本周窗口整体偏一天。
 */

/** 本地日期 YYYY-MM-DD；offsetDays 可为负（昨天）或正（明天）。base 可传时间戳/Date。 */
export function localYmd(offsetDays = 0, base = Date.now()) {
  const d = new Date(base);
  if (Number.isFinite(Number(offsetDays)) && Number(offsetDays)) d.setDate(d.getDate() + Number(offsetDays));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 本地时间 HH:MM。 */
export function localHm(base = Date.now()) {
  const d = new Date(base);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** "HH:MM" → 当天分钟数；非法返回 -1。 */
export function parseHm(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return -1;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh > 23 || mm > 59) return -1;
  return hh * 60 + mm;
}

/** 规范成 HH:MM；非法回落 fallback。 */
export function normalizeHm(value, fallback = '09:00') {
  const mins = parseHm(value);
  if (mins < 0) return fallback;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}
