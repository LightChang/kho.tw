// site/bing-batch.mjs
// 一次新增大量課程頁時，分批給 Bing（2026-12-22 用戶選「分批給 Bing」）。
//
// 為什麼：Bing 是這站主要的搜尋流量來源。教育部社大網、新北社大改由台灣主機代抓後，會一次多出上萬個課程頁。
// 做法：超出的頁照常上線、站內查得到，但先對全部搜尋引擎暫緩（robots noindex＋不進 sitemap-bing），分批放。
//   Google 那邊不變：課程頁本來就只對 Google noindex（data.mjs 的 NOINDEX_PAGE_TYPES）；新的彙整頁見 site/intake-hold.mjs。
//
// 誰會被暫緩（只看課程頁；其他頁見最後一段）
//   新課＝代抓來源且 intake-hold 的 since 起才出現的，或初見日在 START 以後的。更早的都已經給過 Bing，永不收回。
//   平常的新課（非代抓）：近 14 天已放的加上這次，不超過「200＋近 8 週最多的 14 天新增量」就直接放，平常的更新不會被擋；
//     超過的（某個來源一次湧進幾千門）跟代抓的一起排隊。
//   排隊的：每批「min(現有頁數 10%, 200)＋近 8 週每 14 天新增量的中位數」頁（算法同 scripts/page-gate.mjs），先放開課時間近的。
//     第一批在第一次出現時就放，14 天內沒用完的額度可以繼續用；之後每一批要同時符合（比照 seo-ops lib/page-release.mjs，但全部看 Bing，這站 Google 幾乎是 0）：
//       離上一批 ≥ 14 天；最近一週 Bing 曝光、點擊都沒有比前 4 週平均少兩成；Bing 收錄總數沒有比上一批那天少兩成。
//     讀不到 Bing 資料或資料超過 7 天沒更新：不放，維持現狀。
//   一放就記進帳本 data/bing-batch.json，之後不會再收回。帳本只在正式建置（KHO_SITEMAP_LEDGER=write）寫，其他建置只讀。
//
// 其他頁（講師、場館、彙整頁）：不在 data/bing-batch-baseline.json（當天已給 Bing 的）也沒放過，而且還列著暫緩中的課，
//   就跟著暫緩；課都放了它就跟著放。每批的頁數把跟著放的頁一起算進去。
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const START = '2026-12-23';
export const BATCH = { pct: 0.1, abs: 200, windowDays: 14, weeks: 8, drop: 0.2, minImp: 50, minClk: 10, staleDays: 7, keepDays: 30 };
export const LEDGER = path.join('data', 'bing-batch.json');
const NOTE = '課程頁分批給 Bing 的帳本（規則見 site/bing-batch.mjs）。held＝暫緩中；open＝近期放行的（日期，b＝分批放的）；pages＝跟著放行的其他頁。'
  + '由 ops/run-host.sh 的正式建置寫回，人工不要改；要提前全部放行是用戶的決定。';
const DAY = 86400_000;
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const gap = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf-8')); } catch { return null; } };

export const emptyLedger = () => ({ horizon: START, lastBatch: null, batches: [], held: [], open: {}, pages: [] });
export function readLedger(root) {
  const file = path.join(root, LEDGER);
  if (!existsSync(file)) return emptyLedger();
  const j = readJson(file);
  // 壞掉不能當成空的：那會把暫緩中的上萬頁一次放出去
  if (!j || !Array.isArray(j.held) || typeof j.open !== 'object') throw new Error(`${LEDGER} 讀不出來，先修好再建置`);
  return { ...emptyLedger(), ...j };
}

/** 最近一份有 Bing 數字的每日檔：{ date, weeks:[{imp,clk}]（新到舊）, inIndex }；讀不到回 null。 */
export function readBingHealth(root) {
  const dir = path.join(root, 'data', 'seo-daily');
  if (!existsSync(dir)) return null;
  for (const f of readdirSync(dir).filter((x) => /^\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort().reverse().slice(0, 7)) {
    const j = readJson(path.join(dir, f));
    const weekly = j?.bingSearch?.weekly, inIndex = j?.bingIndex?.latest?.inIndex;
    if (!Array.isArray(weekly) || weekly.length < 5 || !(inIndex > 0)) continue;
    return { date: f.slice(0, 10), inIndex,
      weeks: [...weekly].sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 5).map((w) => ({ imp: Number(w.impressions) || 0, clk: Number(w.clicks) || 0 })) };
  }
  return null;
}

/** 能不能放下一批。回 { go, why }。 */
export function canRelease({ ledger, health, today, rule = BATCH }) {
  if (!ledger.lastBatch) return { go: true, why: '第一批' };
  const d = gap(ledger.lastBatch, today);
  if (d < rule.windowDays) return { go: false, why: `離上一批 ${d} 天，要滿 ${rule.windowDays} 天` };
  if (!health || gap(health.date, today) > rule.staleDays) return { go: false, why: '讀不到最近的 Bing 資料' };
  const avg = (k) => health.weeks.slice(1, 5).reduce((s, w) => s + w[k], 0) / 4;
  const low = (k, min) => avg(k) >= min && health.weeks[0][k] <= avg(k) * (1 - rule.drop);
  if (low('imp', rule.minImp)) return { go: false, why: `Bing 最近一週曝光 ${health.weeks[0].imp}，比前 4 週平均 ${Math.round(avg('imp'))} 少兩成以上` };
  if (low('clk', rule.minClk)) return { go: false, why: `Bing 最近一週點擊 ${health.weeks[0].clk}，比前 4 週平均 ${Math.round(avg('clk'))} 少兩成以上` };
  const was = ledger.batches.at(-1)?.inIndex;
  if (was && health.inIndex <= was * (1 - rule.drop)) return { go: false, why: `Bing 收錄 ${health.inIndex}，比上一批那天 ${was} 少兩成以上` };
  return { go: true, why: `滿 ${d} 天、Bing 曝光點擊收錄正常` };
}

/** 開課近的先：還沒開的由近到遠 → 進行中 → 日期不明 → 已結束的由新到舊 */
function priority(c, today) {
  const s = c.schedule?.startDate, e = c.schedule?.endDate;
  if (e && e < today) return [3, -Date.parse(e)];
  if (!s) return [2, 0];
  return s >= today ? [0, Date.parse(s)] : [1, -Date.parse(s)];
}

/**
 * 純函式：這次建置哪些課程頁要暫緩、帳本的下一版。
 * @param {object} o
 * @param {Array<{rel: string, course: object, first: string, intake: boolean}>} o.items  會給 Bing 的課程頁（不含全引擎 noindex 的）
 * @param {Set<string>} [o.seen]  已經給過 Bing 的頁（有過曝光點擊、或分批之前就上線過）：不管帳本怎麼記都不暫緩
 * @param {Set<string>} [o.retired]  已經改成轉址的舊網址：從暫緩名單拿掉
 * @param {Array<{rel: string, rels: string[]}>} o.others  不在 baseline 的其他頁 → 它列的課程頁
 */
export function planBatch({ items, others = [], ledger, health, seen = new Set(), retired = new Set(), today, rule = BATCH }) {
  const held0 = new Set(ledger.held);
  const byRel = new Map(items.map((i) => [i.rel, i]));
  // 代抓的從 intake-hold 的 since 起算，比 START 早一天；過了 keepDays 之後兩者都看 horizon
  const isNew = (i) => i.first >= ledger.horizon || (i.intake && ledger.horizon <= START);
  const queued = items.filter((i) => !ledger.open[i.rel] && !seen.has(i.rel) && (held0.has(i.rel) || isNew(i)));
  const wasBatch = (rel) => held0.has(rel) || ledger.open[rel]?.b;

  // 平常每 14 天新增幾門：不算代抓的、分批的
  const counts = [];
  for (let k = 1; k <= rule.weeks / 2; k++) {
    const [a, b] = [addDays(today, -14 * (k + 1)), addDays(today, -14 * k)];
    counts.push(items.filter((i) => !i.intake && !wasBatch(i.rel) && i.first > a && i.first <= b).length);
  }
  counts.sort((a, b) => a - b);
  const extra = Math.min(Math.round((items.length - queued.length) * rule.pct), rule.abs);
  const size = extra + counts[Math.floor((counts.length - 1) / 2)];
  const normalCap = extra + counts.at(-1);

  const open = { ...ledger.open };
  const sort = (l) => l.map((i) => [priority(i.course, today), i]).sort(([a, x], [b, y]) => a[0] - b[0] || a[1] - b[1] || (x.rel < y.rel ? -1 : 1)).map(([, i]) => i);
  // ① 平常的新課
  let used = Object.values(ledger.open).filter((o) => !o.b && o.d > addDays(today, -rule.windowDays)).length;
  const rest = [];
  for (const i of sort(queued)) {
    if (!i.intake && used < normalCap) { open[i.rel] = { d: today }; used += 1; } else rest.push(i);
  }
  // ② 排隊的
  const next = { ...ledger, batches: [...ledger.batches], lastBatch: ledger.lastBatch };
  let gate = rest.length ? canRelease({ ledger, health, today, rule }) : { go: false, why: '沒有暫緩中的頁' };
  const cur = next.batches.at(-1);
  // 這一批還有額度：同一批接著放（代抓每天多出的幾門不必等 14 天）
  const left = !gate.go && rest.length && cur && gap(cur.d, today) < rule.windowDays ? cur.size - cur.pages : 0;
  let released = 0;
  if (gate.go || left > 0) {
    const quota = gate.go ? size : left;
    const waiting = new Set(rest.map((i) => i.rel));
    const blockers = others.map((o) => new Set(o.rels.filter((r) => waiting.has(r)))).filter((s) => s.size);
    const users = new Map();
    for (const s of blockers) for (const r of s) users.set(r, [...(users.get(r) ?? []), s]);
    let n = 0;
    while (rest.length && n < quota) {
      const i = rest.shift();
      open[i.rel] = { d: today, b: 1 };
      released += 1;
      n += 1;
      for (const s of users.get(i.rel) ?? []) { s.delete(i.rel); if (!s.size) n += 1; }
    }
    if (gate.go) {
      next.lastBatch = today;
      next.batches.push({ d: today, size, n: released, pages: n, why: gate.why, inIndex: health?.inIndex ?? null });
    } else next.batches[next.batches.length - 1] = { ...cur, n: cur.n + released, pages: cur.pages + n };
    if (left > 0) gate = { go: false, why: rest.length ? `這一批的額度用完，${gate.why}` : '這一批還有額度，直接放' };
  }
  const heldNow = new Set(rest.map((i) => i.rel));
  const doneOther = new Set(ledger.pages);
  const heldOthers = new Set(others.filter((o) => !doneOther.has(o.rel) && !seen.has(o.rel) && o.rels.some((r) => heldNow.has(r))).map((o) => o.rel));
  // 這次不在產出裡的課（來源暫時沒回傳）留在 held，回來時不會被當成早就放過的
  next.held = [...rest.map((i) => i.rel), ...ledger.held.filter((r) => !byRel.has(r) && !retired.has(r))].sort();
  next.pages = [...new Set([...ledger.pages, ...others.filter((o) => !heldOthers.has(o.rel)).map((o) => o.rel)])].sort();
  // open 只需要留到 horizon 之後的：更早初見、又不在 held 的，本來就算放過
  next.horizon = [ledger.horizon, [addDays(today, -rule.keepDays), ledger.lastRun ?? START].sort()[0]].sort().at(-1);
  next.lastRun = today;
  next.open = Object.fromEntries(Object.entries(open).filter(([rel, o]) => o.d >= addDays(today, -rule.keepDays - 7) || (byRel.get(rel)?.first ?? '') >= next.horizon).sort(([a], [b]) => (a < b ? -1 : 1)));
  return { held: new Set([...heldNow, ...heldOthers]), ledger: next, info: { held: heldNow.size, heldOthers: heldOthers.size, released, normalUsed: used, normalCap, size, why: gate.why } };
}

/** 寫回帳本；內容沒變（只有 lastRun 不同）就不寫。 */
export function writeLedger(root, next, prev) {
  const strip = ({ lastRun, horizon, _note, ...x }) => JSON.stringify(x);
  if (strip(next) === strip(prev) && next.horizon === prev.horizon && prev.lastRun && gap(prev.lastRun, next.lastRun) < 7) return false;
  writeFileSync(path.join(root, LEDGER), `${JSON.stringify({ _note: NOTE, ...next }, null, 0).replace(/("held":\[|"open":\{|"pages":\[|"batches":\[)/g, '\n$1').replace(/","/g, '",\n"')}\n`, 'utf-8');
  return true;
}
