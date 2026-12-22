// site/bing-open.mjs
// 「Bing 有實際點擊的薄場館頁改成只擋 Google」的規則（2026-12-20 用戶當面決定，以後出現同樣情況自動比照）。
//
// 背景：薄場館頁（≤2 門課且全部已結束，data.mjs 的 isThinVenue）原則上對所有搜尋引擎 noindex。
// 但 Bing 是這站主要的搜尋流量來源，有些薄場館頁在 Bing 真的有人點（例：/venue/臺北市北投區育仁路16號-b0976.html）。
// 這種頁擋全部引擎等於只損失 Bing，所以改成跟其他場館頁一樣：只下 <meta name="googlebot" noindex>，並列進 sitemap-bing.xml。
//
// 判準：近 5 週 Bing 點擊 ≥ 1。資料是 seo-ops 每日收集的 data/seo-daily/<日期>.json 的 bingSearch.pages
// （每份涵蓋近 28 天；取最近 7 份聯集，約 5 週）——跟 site/check-bing-pages.mjs 守門讀的是同一份。
//
// 資料讀不到（別台機器、seo-ops gate 的建置目錄、收集停了超過 STALE_DAYS 天、檔案壞掉）時**維持現狀**：
// 用帳本 data/bing-open-venues.json 記的上一次結果，不讓 build 失敗、也不把已經開給 Bing 的頁關回去。
// 帳本只在正式建置（ops/run-host.sh，KHO_SITEMAP_LEDGER=write）更新，隨 data/ 一起 commit。
//
// **開了就不關**（2026-12-20 用戶追加）：帳本只增不減，點擊掉出 5 週窗口的頁照樣維持只擋 Google——
// 開開關關 Bing 會把頁丟掉。唯一會從帳本拿掉的情況是頁本身沒了（場館頁不再產生，或已改成轉址頁）。
// 所以建置用的名單永遠是「這次資料裡有點擊的場館頁 ∪ 帳本」。
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const BING_OPEN_MIN_CLICKS = 1;
export const BING_OPEN_FILES = 7;      // 取最近幾份每日檔聯集
export const BING_OPEN_STALE_DAYS = 14; // 最新一份比今天舊超過這麼多天就當作讀不到
export const BING_OPEN_LEDGER = path.join('data', 'bing-open-venues.json');
const LEDGER_NOTE = 'Bing 有過點擊、所以改成只擋 Google 的薄場館頁（規則見 site/bing-open.mjs）。只增不減，頁本身沒了才拿掉。'
  + '由 ops/run-host.sh 的正式建置寫回，讀不到 Bing 資料時建置照這份走；人工不要改。';

const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
/** 網址或路徑 → dist 相對路徑（venue/x.html，NFC）；不是合法網址回 null */
export const relOfUrl = (u) => { try { return safeDecode(new URL(u, 'https://kho.tw').pathname).replace(/^\/+/, '').normalize('NFC'); } catch { return null; } };

/**
 * 讀最近幾份每日檔的 Bing 頁面層並聯集（同一頁取各份的最大點擊／曝光）。
 * 回 { file: 最新一份檔名, files: [...], pages: [{ page, clicks, impressions }] }；沒有可用資料回 null。不丟例外。
 */
export function readBingPages(dir, { maxFiles = BING_OPEN_FILES } = {}) {
  try {
    if (!existsSync(dir)) return null;
    const names = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse().slice(0, maxFiles);
    const merged = new Map();
    const used = [];
    for (const f of names) {
      try {
        const b = JSON.parse(readFileSync(path.join(dir, f), 'utf8')).bingSearch;
        if (!b || b.error || !Array.isArray(b.pages) || !b.pages.length) continue;
        used.push(f);
        for (const p of b.pages) {
          if (typeof p?.page !== 'string') continue;
          const cur = merged.get(p.page);
          const clicks = Number(p.clicks) || 0, impressions = Number(p.impressions) || 0;
          if (!cur) merged.set(p.page, { page: p.page, clicks, impressions });
          else { cur.clicks = Math.max(cur.clicks, clicks); cur.impressions = Math.max(cur.impressions, impressions); }
        }
      } catch { /* 壞檔換下一個 */ }
    }
    return used.length ? { file: used[0], files: used, pages: [...merged.values()] } : null;
  } catch { return null; }
}

/** 每日檔全部歷史裡 Bing 有過曝光或點擊的頁（dist 相對路徑的 Set）。讀不到回空的。 */
export const readBingSeen = (dir) => new Set((readBingPages(dir, { maxFiles: Infinity })?.pages ?? [])
  .filter((p) => p.clicks > 0 || p.impressions > 0).map((p) => relOfUrl(p.page)).filter(Boolean));

/** Bing 點擊達門檻的場館頁（dist 相對路徑的 Set）。純函式。 */
export function clickedVenueRels(pages, minClicks = BING_OPEN_MIN_CLICKS) {
  const out = new Set();
  for (const p of Array.isArray(pages) ? pages : []) {
    if (!(Number(p?.clicks) >= minClicks)) continue;
    const rel = relOfUrl(p.page);
    if (rel && rel.startsWith('venue/') && rel.endsWith('.html')) out.add(rel);
  }
  return out;
}

/** 讀帳本；沒有或壞掉回 null。 */
export function readBingOpenLedger(root) {
  try {
    const j = JSON.parse(readFileSync(path.join(root, BING_OPEN_LEDGER), 'utf8'));
    if (!Array.isArray(j.venues)) return null;
    return { source: j.source ?? null, updatedAt: j.updatedAt ?? null, venues: j.venues.filter((x) => typeof x === 'string').map((x) => x.normalize('NFC')) };
  } catch { return null; }
}

/**
 * 建置用：這次要用哪一份「有 Bing 點擊的場館頁」清單。不丟例外。
 * 回 { source: 'data' | 'ledger' | 'none', rels: Set<rel>, file, warning }。
 *   data   ＝讀到 seo-daily，rels 是點擊達門檻的全部場館頁（薄不薄由 data.mjs 判）∪ 帳本（開了就不關）
 *   ledger ＝seo-daily 讀不到或太舊，rels 是帳本記的上一次結果（維持現狀）
 *   none   ＝兩邊都沒有，rels 是空的（薄場館全部維持全引擎 noindex）
 */
export function loadBingOpen(root, today) {
  const src = readBingPages(path.join(root, 'data', 'seo-daily'));
  let why = '沒有 Bing 頁面資料（data/seo-daily）';
  if (src) {
    const age = (Date.parse(today) - Date.parse(src.file.slice(0, 10))) / 864e5;
    if (!(age > BING_OPEN_STALE_DAYS)) {
      const rels = clickedVenueRels(src.pages);
      for (const v of readBingOpenLedger(root)?.venues ?? []) rels.add(v);
      return { source: 'data', rels, file: src.file, warning: null };
    }
    why = `Bing 頁面資料停在 ${src.file.slice(0, 10)}（超過 ${BING_OPEN_STALE_DAYS} 天沒更新）`;
  }
  const ledger = readBingOpenLedger(root);
  if (ledger) return { source: 'ledger', rels: new Set(ledger.venues), file: ledger.source, warning: `${why}，薄場館的 Bing 開放名單照帳本（${ledger.venues.length} 頁，${ledger.updatedAt ?? '日期不明'} 更新）` };
  return { source: 'none', rels: new Set(), file: null, warning: `${why}，也沒有帳本（${BING_OPEN_LEDGER}），薄場館全部維持全引擎 noindex` };
}

/**
 * 帳本的下一版（純函式）：只增不減。上一版的頁只要還在（existing 有它）就留著，不管這次有沒有點擊、還薄不薄；
 * 頁本身沒了（場館頁不再產生或已改成轉址頁，existing 沒有它）才拿掉。
 * @param {string[]} prev     上一版帳本的 venues
 * @param {string[]} opened   這次實際開放的薄場館頁
 * @param {Set<string>} existing 這次建置真的有產出的場館頁（dist 相對路徑，不含轉址頁）
 * @returns {{ venues: string[], added: string[], removed: string[] }}
 */
export function nextBingOpenLedger(prev, opened, existing) {
  const nfc = (x) => x.normalize('NFC');
  const has = new Set([...existing].map(nfc));
  const before = new Set((prev ?? []).map(nfc));
  const kept = [...before].filter((v) => has.has(v));
  const venues = [...new Set([...kept, ...opened.map(nfc)])].sort();
  return { venues, added: venues.filter((v) => !before.has(v)), removed: [...before].filter((v) => !has.has(v)).sort() };
}

/**
 * 正式建置寫回帳本：清單有變才寫（免得每輪都產生 commit）。寫不進去只回 null，不丟例外。
 * @param {string[]} opened 這次實際開放的薄場館頁（dist 相對路徑）
 * @param {Set<string>} existing 這次建置真的有產出的場館頁（不含轉址頁）
 * @returns {{ added: string[], removed: string[] } | null} 有寫才回內容
 */
export function writeBingOpenLedger(root, opened, existing, { source, today }) {
  try {
    const prev = readBingOpenLedger(root);
    const next = nextBingOpenLedger(prev?.venues ?? [], opened, existing);
    if (prev && JSON.stringify(prev.venues.slice().sort()) === JSON.stringify(next.venues)) return null;
    writeFileSync(path.join(root, BING_OPEN_LEDGER), JSON.stringify({ _note: LEDGER_NOTE, source: source ?? prev?.source ?? null, updatedAt: today, venues: next.venues }, null, 1) + '\n');
    return { added: next.added, removed: next.removed };
  } catch { return null; }
}
