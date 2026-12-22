// site/check-bing-pages.mjs
// Bing 流量頁守門（建置後；2026-12-19）。
//
// 為什麼要有：Bing 是這站唯一的搜尋流量來源，場館頁是 Bing 第二大來源，而場館頁整個頁型「只對 Google」不收錄
// （<meta name="googlebot">＋只列在 sitemap-bing.xml）。哪天有人把它「簡化」成 <meta name="robots" noindex>
// 或把場館頁從 sitemap-bing 拿掉，Bing 流量會整批消失，而且不會有任何錯誤。
//
// 做法：讀 seo-ops 每日收集的 Bing 頁面資料（data/seo-daily/<日期>.json 的 bingSearch.pages；最近 7 份聯集，約 5 週，
// 讀法與 site/bing-open.mjs 共用），對有 Bing 點擊的頁逐頁看 dist：
//   · 不存在（上線會 404）→ 警示，指名（該加進 overrides/redirects.json）
//   · 場館頁帶 robots noindex（所有引擎都不收）或不在 sitemap-bing → 警示，指名
//   · 任何頁帶「分批給 Bing」的暫緩標記（data-bing-batch，site/bing-batch.mjs）→ 已經給過 Bing 的頁不可收回，
//     規則正常時不該出現；警示指名，5 頁以上擋部署
// 場館頁的違規「成批」出現（≥ 5 頁且佔有 Bing 點擊的場館頁三成以上）才判定是頁型規則被改掉，exit 1 擋部署；
// 零星幾頁只警示、不擋。
// 薄場館（地點沒課）原則上全引擎 noindex，但 Bing 有點擊的會自動改成只擋 Google（2026-12-20，規則見 site/bing-open.mjs），
// 所以「有 Bing 點擊的場館頁帶 robots noindex」在規則正常時不該出現，出現就是規則沒套到。
// 另外逐頁驗帳本 data/bing-open-venues.json 記的開放名單（expectOpen）：帳本只增不減（開了就不關），
// 名單上的頁就算這次沒有 Bing 點擊、沒有 Bing 資料也照驗，被關回 robots noindex 就指名；頁不在或已轉址的不算（下一輪建置會從帳本拿掉）。
// 沒有 Bing 資料（別台機器、還沒收集）就只驗帳本那幾頁，狀態檔記 bingOpen.warning。
// 結果寫 data/logs/bing-pages-status.json（不進版控）。
//
// 用法：node site/check-bing-pages.mjs [dist 目錄]
import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { relOfUrl, readBingPages, loadBingOpen, readBingOpenLedger } from './bing-open.mjs';
import { todayTaipei } from '../transform/_date.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAG = '[bing-pages]';
export const BLOCK_MIN_PAGES = 5;
export const BLOCK_MIN_SHARE = 0.3;

export { relOfUrl };

/** <head> 裡的 robots noindex（所有引擎）；googlebot 的不算 */
export function robotsNoindex(html) {
  const head = String(html).split(/<\/head>/i)[0];
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    if (/\bname\s*=\s*["']?robots\b/i.test(m[0]) && /\bcontent\s*=\s*["'][^"']*\b(noindex|none)\b/i.test(m[0])) return true;
  }
  return false;
}

/**
 * 判定（純函式）。pages＝[{ page, clicks, impressions }]（Bing）；read(rel) 回 HTML 或 null；inBingSitemap(rel) 回布林。
 * expectOpen＝帳本記的「Bing 有點擊所以只擋 Google 的薄場館」（rel 陣列）：不在 pages 裡的也照驗，點擊數記 0。
 * 回 { checked, venueChecked, missing, redirected, venueBlocked, block }。
 */
export function assessBingPages(pages, read, inBingSitemap, expectOpen = []) {
  const missing = [], redirected = [], venueBlocked = [], batchHeld = [];
  const seen = new Set();
  let checked = 0, venueChecked = 0;
  for (const p of Array.isArray(pages) ? pages : []) {
    if (!(Number(p?.clicks) > 0)) continue;
    const rel = relOfUrl(p.page);
    if (!rel || !rel.endsWith('.html')) continue;
    checked += 1;
    const isVenue = rel.startsWith('venue/');
    if (isVenue) venueChecked += 1;
    const row = { path: `/${rel}`, clicks: Number(p.clicks), impressions: Number(p.impressions ?? 0) };
    const html = read(rel);
    if (html === null) { missing.push(row); continue; }
    if (html.includes('data-kho-redirect')) { redirected.push(row); continue; }
    if (/\sdata-bing-batch\b/.test(html.split(/<\/head>/i)[0])) { batchHeld.push({ ...row, reasons: ['Bing 有點擊的頁被分批機制暫緩了（site/bing-batch.mjs）'] }); seen.add(rel); continue; }
    if (!isVenue) continue;
    const reasons = [];
    if (robotsNoindex(html)) reasons.push('帶 robots noindex（所有搜尋引擎都不收）；有 Bing 點擊的薄場館應自動改成只擋 Google，規則沒套到（site/bing-open.mjs）');
    else if (!inBingSitemap(rel)) reasons.push('不在 sitemap-bing');
    if (reasons.length) venueBlocked.push({ ...row, reasons });
    seen.add(rel);
  }
  // 帳本記的開放名單：頁還在就必須是 Bing 收得到的（頁不在＝地點整個下架，不歸這裡管）
  for (const raw of Array.isArray(expectOpen) ? expectOpen : []) {
    const rel = relOfUrl(`/${raw}`);
    if (!rel || seen.has(rel)) continue;
    seen.add(rel);
    const html = read(rel);
    if (html === null || html.includes('data-kho-redirect')) continue;
    const reasons = [];
    if (robotsNoindex(html)) reasons.push('在 Bing 開放名單（帳本，開了就不關）卻被關回 robots noindex');
    else if (!inBingSitemap(rel)) reasons.push('在 Bing 開放名單（帳本）卻不在 sitemap-bing');
    if (reasons.length) venueBlocked.push({ path: `/${rel}`, clicks: 0, impressions: 0, reasons });
  }
  const block = (venueBlocked.length >= BLOCK_MIN_PAGES && venueBlocked.length >= venueChecked * BLOCK_MIN_SHARE) || batchHeld.length >= BLOCK_MIN_PAGES;
  return { checked, venueChecked, missing, redirected, venueBlocked, batchHeld, block };
}

function bingSitemapSet(dist) {
  const set = new Set();
  for (const f of readdirSync(dist).filter((x) => /^sitemap-bing.*\.xml$/.test(x))) {
    const xml = readFileSync(path.join(dist, f), 'utf8');
    if (/<sitemapindex/i.test(xml)) continue;
    for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) { const r = relOfUrl(m[1].replace(/&amp;/g, '&')); if (r) set.add(r); }
  }
  return set;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const DIST = path.resolve(process.argv[2] ?? path.join(ROOT, 'dist'));
  const STATUS_FILE = path.join(process.env.KHO_LOG_DIR || path.join(ROOT, 'data', 'logs'), 'bing-pages-status.json');
  const writeStatus = (obj) => {
    try { mkdirSync(path.dirname(STATUS_FILE), { recursive: true }); writeFileSync(STATUS_FILE, JSON.stringify({ site: 'kho.tw', checkedAt: new Date().toISOString(), ...obj }, null, 1) + '\n'); }
    catch (e) { console.warn(`${TAG} 狀態檔寫不進 ${STATUS_FILE}：${e.message}`); }
  };
  let code = 0;
  try {
    const src = readBingPages(path.join(ROOT, 'data', 'seo-daily'));
    const ledger = readBingOpenLedger(ROOT);
    // 建置當下用的是哪一份名單（資料／帳本／都沒有）：不是讀資料的就把原因記進狀態檔，巡檢看得到
    const rule = loadBingOpen(ROOT, todayTaipei());
    const bingOpen = { source: rule.source, ledger: ledger?.venues ?? null, ...(rule.warning ? { warning: rule.warning } : {}) };
    if (rule.warning) console.warn(`${TAG} ⚠ ${rule.warning}`);
    if (!existsSync(DIST)) { console.warn(`${TAG} ⚠ 找不到 ${DIST}，沒檢查`); writeStatus({ ok: false, error: `找不到 ${DIST}`, bingOpen }); }
    else if (!src && !ledger?.venues.length) { console.log(`${TAG} 沒有 Bing 頁面資料（data/seo-daily），略過`); writeStatus({ ok: true, skipped: '沒有 Bing 頁面資料', bingOpen }); }
    else {
      const sm = bingSitemapSet(DIST);
      const read = (rel) => { const f = path.join(DIST, rel); return existsSync(f) && statSync(f).isFile() ? readFileSync(f, 'utf8') : null; };
      const r = assessBingPages(src?.pages ?? [], read, (rel) => sm.has(rel), ledger?.venues ?? []);
      const line = (x) => `  ${x.path}（Bing 點擊 ${x.clicks}、曝光 ${x.impressions}）${x.reasons ? `：${x.reasons.join('、')}` : ''}`;
      console.log(`${TAG} 有 Bing 點擊的頁 ${r.checked} 個（場館 ${r.venueChecked}；資料 ${src ? src.file : '無，只驗帳本'}）：已轉址 ${r.redirected.length}、不存在 ${r.missing.length}、場館頁 Bing 收不到 ${r.venueBlocked.length}；薄場館開給 Bing ${ledger?.venues.length ?? 0} 頁`);
      if (r.missing.length) { console.warn(`${TAG} ⚠ 有 Bing 點擊但上線會 404（加進 overrides/redirects.json 接住）：`); r.missing.forEach((x) => console.warn(line(x))); }
      if (r.venueBlocked.length) { console.warn(`${TAG} ⚠ 有 Bing 點擊的場館頁 Bing 收不到：`); r.venueBlocked.forEach((x) => console.warn(line(x))); }
      if (r.batchHeld.length) { console.warn(`${TAG} ⚠ Bing 有點擊的頁被分批機制暫緩（不該發生）：`); r.batchHeld.forEach((x) => console.warn(line(x))); }
      if (r.batchHeld.length >= BLOCK_MIN_PAGES) { console.error(`${TAG} ✗ 已經給過 Bing 的頁成批被暫緩（${r.batchHeld.length} 頁），不部署。查 data/bing-batch.json 與 site/bing-batch.mjs。`); code = 1; }
      else if (r.block) { console.error(`${TAG} ✗ 成批出現（${r.venueBlocked.length}/${r.venueChecked}）：場館頁型的收錄規則被改掉了？場館頁只能用 <meta name="googlebot"> 擋 Google，且要留在 sitemap-bing。不部署。`); code = 1; }
      writeStatus({ ok: !r.block, source: src?.file ?? null, ...r, bingOpen });
    }
  } catch (e) {
    console.warn(`${TAG} ⚠ 檢查本身出錯（不擋部署）：${e.message}`);
    writeStatus({ ok: false, error: e.message });
  }
  process.exit(code);
}
