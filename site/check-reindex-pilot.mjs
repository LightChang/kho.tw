// site/check-reindex-pilot.mjs
// 收錄試點守門（建置後，只警示不擋）。
//
// 為什麼要有：data/reindex-pilot-2026-12.json 的 pilot 是「要開放收錄」的頁。試點頁會中途失效——
// 課下架變 404、場館課上完被判薄場館而 noindex——12/14、12/16 兩次都是等 GSC 拒絕才知道。
// 這支在每次 build 後逐頁看 dist：檔案存在、沒有 robots／googlebot noindex、有列在主 sitemap（Google 那份）。
//
// 有失效頁只印警示、exit 0（不擋部署：失效頁要照試點規則換頁，不是擋整站上線）。
// 結果寫到 data/logs/reindex-pilot-status.json（不進版控），每日巡檢（/root/.claude/patrol/patrol-daily.py）讀它。
//
// 用法：node site/check-reindex-pilot.mjs [dist 目錄]
import { readFileSync, readdirSync, existsSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const DIST = path.resolve(process.argv[2] ?? path.join(ROOT, 'dist'));
const PILOT_FILE = path.join(ROOT, 'data', 'reindex-pilot-2026-12.json');
const STATUS_FILE = path.join(process.env.KHO_LOG_DIR || path.join(ROOT, 'data', 'logs'), 'reindex-pilot-status.json');
const TAG = '[reindex-pilot]';

const writeStatus = (obj) => {
  try {
    mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
    writeFileSync(STATUS_FILE, JSON.stringify({ site: 'kho.tw', checkedAt: new Date().toISOString(), ...obj }, null, 1) + '\n');
  } catch (e) {
    console.warn(`${TAG} 狀態檔寫不進 ${STATUS_FILE}：${e.message}`);
  }
};

const norm = (p) => {
  let s = p;
  try { s = decodeURIComponent(p); } catch { /* 已是解碼後 */ }
  return s.normalize('NFC');
};

function fileFor(pathname) {
  const p = norm(pathname).replace(/^\/+/, '');
  const cands = p === '' ? ['index.html']
    : p.endsWith('/') ? [p + 'index.html']
    : /\.[a-z0-9]+$/i.test(p) ? [p] : [p + '/index.html', p + '.html'];
  return cands.map((c) => path.join(DIST, c)).find((c) => existsSync(c) && statSync(c).isFile()) || null;
}

function noindexOf(html) {
  const head = String(html).split(/<\/head>/i)[0];
  const out = [];
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    if (!/\bcontent\s*=\s*["'][^"']*\b(noindex|none)\b/i.test(tag)) continue;
    const name = tag.match(/\bname\s*=\s*["']?(robots|googlebot)\b/i);
    if (name) out.push(name[1].toLowerCase());
  }
  return out;
}

// 主 sitemap（Google 讀的那份；sitemap-bing* 是給 Bing 的，不算）裡所有網址的解碼後路徑
function sitemapPaths() {
  const set = new Set();
  const files = readdirSync(DIST).filter((f) => /^sitemap.*\.xml$/.test(f) && !/^sitemap-bing/.test(f));
  for (const f of files) {
    const xml = readFileSync(path.join(DIST, f), 'utf8');
    if (/<sitemapindex/i.test(xml)) continue;
    for (const m of xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) {
      try { set.add(norm(new URL(m[1].replace(/&amp;/g, '&')).pathname)); } catch { /* 壞網址由 check-sitemap 抓 */ }
    }
  }
  return { set, files: files.length };
}

function main() {
  if (!existsSync(PILOT_FILE)) { console.log(`${TAG} 沒有試點清單，略過`); return; }
  if (!existsSync(DIST)) {
    console.warn(`${TAG} ⚠ 找不到 ${DIST}，沒檢查`);
    writeStatus({ ok: false, error: `找不到 ${DIST}` });
    return;
  }
  const pilot = JSON.parse(readFileSync(PILOT_FILE, 'utf8')).pilot || {};
  const pages = Object.entries(pilot).flatMap(([type, arr]) => (arr || []).map((x) => ({ type, path: x.path })));
  const sm = sitemapPaths();
  const failures = [];
  for (const pg of pages) {
    const reasons = [];
    const f = fileFor(pg.path);
    if (!f) reasons.push('dist 沒有這頁（上線會 404）');
    else {
      const ni = noindexOf(readFileSync(f, 'utf8'));
      if (ni.length) reasons.push(`帶 ${[...new Set(ni)].join('／')} noindex`);
    }
    if (!sm.set.has(norm(pg.path))) reasons.push('不在 sitemap');
    if (reasons.length) failures.push({ type: pg.type, path: pg.path, reasons });
  }
  if (failures.length) {
    console.warn(`${TAG} ⚠ 試點 ${pages.length} 頁中 ${failures.length} 頁失效（不擋部署；照試點規則換頁）：`);
    for (const x of failures) console.warn(`  [${x.type}] ${x.path}：${x.reasons.join('、')}`);
  } else {
    console.log(`${TAG} ✓ 試點 ${pages.length} 頁都在：存在、沒有 noindex、在 sitemap`);
  }
  writeStatus({ ok: true, pilotFile: path.relative(ROOT, PILOT_FILE), total: pages.length, failing: failures.length, failures });
}

try {
  main();
} catch (e) {
  console.warn(`${TAG} ⚠ 檢查本身出錯（不擋部署）：${e.message}`);
  writeStatus({ ok: false, error: e.message });
}
process.exit(0);
