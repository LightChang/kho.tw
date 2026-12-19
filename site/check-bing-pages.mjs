// site/check-bing-pages.mjs
// Bing 流量頁守門（建置後；2026-12-19）。
//
// 為什麼要有：Bing 是這站唯一的搜尋流量來源，場館頁是 Bing 第二大來源，而場館頁整個頁型「只對 Google」不收錄
// （<meta name="googlebot">＋只列在 sitemap-bing.xml）。哪天有人把它「簡化」成 <meta name="robots" noindex>
// 或把場館頁從 sitemap-bing 拿掉，Bing 流量會整批消失，而且不會有任何錯誤。
//
// 做法：讀 seo-ops 每日收集的 Bing 頁面資料（data/seo-daily/<最新>.json 的 bingSearch.pages，近 28 天），
// 對有 Bing 點擊的頁逐頁看 dist：
//   · 不存在（上線會 404）→ 警示，指名（該加進 overrides/redirects.json）
//   · 場館頁帶 robots noindex（所有引擎都不收）或不在 sitemap-bing → 警示，指名
// 場館頁的違規「成批」出現（≥ 5 頁且佔有 Bing 點擊的場館頁三成以上）才判定是頁型規則被改掉，exit 1 擋部署；
// 零星幾頁（例：地點沒課被判薄場館）只警示、不擋。沒有 Bing 資料（別台機器、還沒收集）就略過。
// 結果寫 data/logs/bing-pages-status.json（不進版控）。
//
// 用法：node site/check-bing-pages.mjs [dist 目錄]
import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TAG = '[bing-pages]';
export const BLOCK_MIN_PAGES = 5;
export const BLOCK_MIN_SHARE = 0.3;

const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
export const relOfUrl = (u) => { try { return safeDecode(new URL(u).pathname).replace(/^\/+/, '').normalize('NFC'); } catch { return null; } };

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
 * 回 { checked, venueChecked, missing, redirected, venueBlocked, block }。
 */
export function assessBingPages(pages, read, inBingSitemap) {
  const missing = [], redirected = [], venueBlocked = [];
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
    if (!isVenue) continue;
    const reasons = [];
    if (robotsNoindex(html)) reasons.push('帶 robots noindex（所有搜尋引擎都不收）');
    else if (!inBingSitemap(rel)) reasons.push('不在 sitemap-bing');
    if (reasons.length) venueBlocked.push({ ...row, reasons });
  }
  const block = venueBlocked.length >= BLOCK_MIN_PAGES && venueBlocked.length >= venueChecked * BLOCK_MIN_SHARE;
  return { checked, venueChecked, missing, redirected, venueBlocked, block };
}

function latestBingPages(dir) {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse();
  for (const f of files.slice(0, 7)) {
    try {
      const b = JSON.parse(readFileSync(path.join(dir, f), 'utf8')).bingSearch;
      if (b && !b.error && Array.isArray(b.pages) && b.pages.length) return { file: f, pages: b.pages };
    } catch { /* 壞檔換下一個 */ }
  }
  return null;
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
    const src = latestBingPages(path.join(ROOT, 'data', 'seo-daily'));
    if (!src) { console.log(`${TAG} 沒有 Bing 頁面資料（data/seo-daily），略過`); writeStatus({ ok: true, skipped: '沒有 Bing 頁面資料' }); }
    else if (!existsSync(DIST)) { console.warn(`${TAG} ⚠ 找不到 ${DIST}，沒檢查`); writeStatus({ ok: false, error: `找不到 ${DIST}` }); }
    else {
      const sm = bingSitemapSet(DIST);
      const read = (rel) => { const f = path.join(DIST, rel); return existsSync(f) && statSync(f).isFile() ? readFileSync(f, 'utf8') : null; };
      const r = assessBingPages(src.pages, read, (rel) => sm.has(rel));
      const line = (x) => `  ${x.path}（Bing 點擊 ${x.clicks}、曝光 ${x.impressions}）${x.reasons ? `：${x.reasons.join('、')}` : ''}`;
      console.log(`${TAG} 有 Bing 點擊的頁 ${r.checked} 個（場館 ${r.venueChecked}；資料 ${src.file}）：已轉址 ${r.redirected.length}、不存在 ${r.missing.length}、場館頁 Bing 收不到 ${r.venueBlocked.length}`);
      if (r.missing.length) { console.warn(`${TAG} ⚠ 有 Bing 點擊但上線會 404（加進 overrides/redirects.json 接住）：`); r.missing.forEach((x) => console.warn(line(x))); }
      if (r.venueBlocked.length) { console.warn(`${TAG} ⚠ 有 Bing 點擊的場館頁 Bing 收不到：`); r.venueBlocked.forEach((x) => console.warn(line(x))); }
      if (r.block) { console.error(`${TAG} ✗ 成批出現（${r.venueBlocked.length}/${r.venueChecked}）：場館頁型的收錄規則被改掉了？場館頁只能用 <meta name="googlebot"> 擋 Google，且要留在 sitemap-bing。不部署。`); code = 1; }
      writeStatus({ ok: !r.block, source: src.file, ...r });
    }
  } catch (e) {
    console.warn(`${TAG} ⚠ 檢查本身出錯（不擋部署）：${e.message}`);
    writeStatus({ ok: false, error: e.message });
  }
  process.exit(code);
}
