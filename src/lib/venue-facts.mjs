// src/lib/venue-facts.mjs
// 社大與運動中心場館頁頂端「報名與下一期」要用的數字，全部從課程清單算，不經人工或 AI 改寫。
//
// 2026-12-23 起：搜「萬華社大」「淡水運動中心」的人想知道的是現在還報不報得到、下一期什麼時候開、去哪裡報。
// 這些字在 Bing 有曝光幾乎沒人點；頁面原本先給幾十個細項標籤，運動中心的標題還把 1 月開課的下一期一起算進「2026 秋季」。
//
// 只用來源給的開課日與報名狀態，不推測「春季班何時報名」。下一期還沒上架就照實寫，請讀者看開課單位的公告。
import { KID_TITLE } from './city-facts.mjs';

export const VENUE_FACTS_KINDS = Object.freeze(['community-college', 'sports-center']);
/** 課太少的地點課表一眼看完，不必再加一塊 */
export const VENUE_FACTS_MIN = 10;
/** 下一期佔這麼多才寫進標題，免得一兩門零星的課就說成「下一期」 */
const NEXT_TITLE_SHARE = 0.2;
/** 沒寫結束日、又開課超過半年的課多半早就上完，不拿來回答「現在」的問題 */
const STALE_DAYS = 180;

// 2026-12-22 起另一項改動觀察中（報名連結），到 2027-01-02。判定後把這兩頁拿掉就會套用。
// 收錄試點與對照頁由呼叫端用 inPilotStudy 排除（到 2027-01-06）。
export const VENUE_FACTS_HOLD = new Set(['venue/校本部-c1192.html', 'venue/金甌總校區-7c123.html']);

const top = (values) => {
  const m = new Map();
  for (const v of values) if (v) m.set(v, (m.get(v) ?? 0) + 1);
  const [value, n] = [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0] ?? [null, 0];
  return { value, n };
};
// 單堂課的網址改連網站首頁。首頁打不開（2026-12-23 逐一查過）、只有 IP、或是縣市政府入口這種找不到社大的，不猜
const NO_HOME = new Set(['www.ylsxcu.url.tw']);
const originOf = (url) => {
  try {
    const u = new URL(url);
    return NO_HOME.has(u.hostname) || /^[\d.]+$/.test(u.hostname) || u.hostname.endsWith('.gov.tw') ? null : `${u.origin}/`;
  } catch { return null; }
};

/**
 * @param {object[]} list  這個地點的本期課程
 * @param {object} p
 * @param {(c: object) => boolean} p.isOpen
 * @param {string} p.today  台北日期 YYYY-MM-DD
 * @param {(c: object) => string} p.urlOf  報名網址（沒有就回空字串）
 * @returns {object|null}  不是社大／運動中心、或課太少時回 null（不出這一塊）
 */
export function venueFacts(list, { isOpen, today, urlOf }) {
  const start = (c) => c.schedule?.startDate ?? '';
  const staleBefore = new Date(Date.parse(`${today}T00:00:00Z`) - STALE_DAYS * 864e5).toISOString().slice(0, 10);
  const yearAhead = new Date(Date.parse(`${today}T00:00:00Z`) + 365 * 864e5).toISOString().slice(0, 10);
  const live = list.filter((c) => c.enrollment?.status !== 'cancelled'
    && !(c.schedule?.endDate && c.schedule.endDate < today)
    && !(!c.schedule?.endDate && start(c) && start(c) < staleBefore));
  if (live.length < VENUE_FACTS_MIN) return null;
  const kind = top(live.map((c) => c.provider?.kind));
  if (!VENUE_FACTS_KINDS.includes(kind.value) || kind.n / live.length < 0.8) return null;

  const started = live.filter((c) => start(c) && start(c) <= today);
  const next = live.filter((c) => start(c) > today);
  const months = [...next.reduce((m, c) => m.set(start(c).slice(0, 7), (m.get(start(c).slice(0, 7)) ?? 0) + 1), new Map())]
    .sort((a, b) => a[0].localeCompare(b[0]));
  const count = (xs, status) => xs.filter((c) => c.enrollment?.status === status).length;

  // 開課單位的網站：這個地點六成以上的課都指到同一個網站才寫。整批課同一個網址就用那個網址（單堂課的網址用網站首頁）
  const urls = live.map(urlOf).filter(Boolean);
  const exact = top(urls);
  const host = top(urls.map(originOf));
  const signupUrl = exact.n / live.length >= 0.6 ? exact.value : host.n / live.length >= 0.6 ? host.value : null;

  return {
    kind: kind.value, live: live.length,
    started: started.length, startedOpen: started.filter(isOpen).length, startedFull: count(started, 'full'),
    next: next.length, nextOpen: next.filter(isOpen).length, nextFull: count(next, 'full'),
    nextKids: next.filter((c) => KID_TITLE.test(c.title ?? '')).length,
    months, firstStart: next.map(start).sort()[0] ?? null,
    // 有的來源用 2050-12-31 代表沒有結束日，超過一年的不算
    lastEnd: started.map((c) => c.schedule?.endDate).filter((d) => d && d <= yearAhead).sort().at(-1) ?? null,
    signupUrl,
    // 標題寫的月份與門數：下一期裡第一個佔兩成以上的月份（少數幾門提早開的不代表整期）
    titleMonth: next.length / live.length >= NEXT_TITLE_SHARE
      ? (([month, n]) => ({ month, n }))(months.find(([, n]) => n / next.length >= NEXT_TITLE_SHARE) ?? months[0]) : null,
  };
}
