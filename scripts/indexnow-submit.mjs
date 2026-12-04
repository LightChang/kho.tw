// IndexNow 提交（Bing / Yandex / Seznam / Naver 共用的即時收錄協定）。
// ⚠ Google 不吃 IndexNow——Google 靠 robots.txt 的 Sitemap 行與 GSC 自己爬。
//
// 不送整份 sitemap（那是洗版，對方也不會因此多爬），只送這次部署真的有變的網址：
//   1. sitemap 裡新出現的網址
//   2. lastmod 跟線上版不同的網址（本站 lastmod 是內容實際變更日，不是建置日）
// 比對要在部署之前算（部署後線上就是新的了），所以分兩步：先算清單，上線後才送。
//
// 用法：
//   node scripts/indexnow-submit.mjs --plan out.txt    # 上線前：比對 dist 與線上 sitemap，寫出要送的網址
//   node scripts/indexnow-submit.mjs --send out.txt    # 上線後：送出那份清單
//   加 --dry 只印不送。
// 環境變數：SITE_URL（含 https://）、INDEXNOW_KEY（32 hex，對應 public/<key>.txt）、DIST（預設 dist）、
//   WAIT_LIVE_SECONDS（--send 前最多等幾秒，直到線上金鑰檔回 200、線上 sitemap 跟 dist 一致；預設 0＝不等）。
//   gh-pages 分支部署要等 Pages 自己建完才上線，平常一分鐘、慢的時候十幾分鐘，先送的話對方抓到的是舊頁、金鑰檔 404。
// 任何失敗都 exit 0，不擋部署——收錄提交不值得讓整條產線紅燈。
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const mode = args.includes('--send') ? 'send' : 'plan';
const file = args.find((a) => !a.startsWith('--')) ?? 'indexnow-urls.txt';

const SITE_URL = process.env.SITE_URL;
const KEY = process.env.INDEXNOW_KEY;
const DIST = process.env.DIST ?? 'dist';
if (!SITE_URL || !KEY) { console.error('缺 SITE_URL 或 INDEXNOW_KEY，略過 IndexNow。'); process.exit(0); }
const site = new URL(SITE_URL.endsWith('/') ? SITE_URL : `${SITE_URL}/`);
const MAX = 1000;                         // 一次最多送幾個（協定上限 10,000），任何一天都不爆量
const INDEX_NAMES = ['sitemap-index.xml', 'sitemap.xml'];
const unesc = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
// <url> 區塊 → Map(loc → lastmod)
const urlMap = (xml) => new Map([...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => [
  unesc(/<loc>\s*([^<\s]+)\s*<\/loc>/.exec(m[1])?.[1] ?? ''),
  /<lastmod>\s*([^<\s]+)\s*<\/lastmod>/.exec(m[1])?.[1] ?? '',
]).filter(([u]) => u));
const childLocs = (xml) => [...xml.matchAll(/<sitemap>[\s\S]*?<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => unesc(m[1]));

// 讀一份 sitemap（index 或 urlset）；get(urlOrName) 回 XML 字串或 null
async function collect(get) {
  for (const name of INDEX_NAMES) {
    const xml = await get(name);
    if (!xml) continue;
    if (!/<sitemapindex/i.test(xml)) return urlMap(xml);
    const all = new Map();
    for (const child of childLocs(xml)) {
      const sub = await get(child);
      if (sub === null) throw new Error(`讀不到分檔 ${child}`);
      for (const [u, d] of urlMap(sub)) all.set(u, d);
    }
    return all;
  }
  return new Map();
}

const localGet = async (nameOrUrl) => {
  const name = /^https?:/.test(nameOrUrl) ? new URL(nameOrUrl).pathname.replace(/^\//, '') : nameOrUrl;
  return readFile(join(DIST, name), 'utf-8').catch(() => null);
};
const liveGet = async (nameOrUrl) => {
  const r = await fetch(new URL(nameOrUrl, site).href, { signal: AbortSignal.timeout(30000) });
  return r.ok ? r.text() : null;
};

if (mode === 'plan') {
  let nw, old;
  try { nw = await collect(localGet); } catch (e) { console.error(`讀 ${DIST} 的 sitemap 失敗，這次不送：${e.message}`); nw = new Map(); }
  try { old = await collect(liveGet); } catch (e) { console.error(`讀線上 sitemap 失敗，這次不送：${e.message}`); old = new Map(); }
  // 線上讀不到舊 sitemap 時不要把全站當新頁送——那就是洗版
  const changed = old.size ? [...nw].filter(([u, d]) => !old.has(u) || old.get(u) !== d).map(([u]) => u) : [];
  const added = changed.filter((u) => !old.has(u)).length;
  const list = changed.slice(0, MAX);
  await writeFile(file, list.length ? `${list.join('\n')}\n` : '');
  console.error(`IndexNow 清單：新網址 ${added} 個＋lastmod 有變 ${changed.length - added} 個 → 送 ${list.length} 個`
    + `${old.size ? '' : '（線上 sitemap 讀不到，這次不送）'}，寫進 ${file}`);
  process.exit(0);
}

const list = (await readFile(file, 'utf-8').catch(() => '')).split('\n').map((s) => s.trim()).filter(Boolean);
if (!list.length) { console.error('IndexNow：清單是空的，略過。'); process.exit(0); }
const WAIT = Number(process.env.WAIT_LIVE_SECONDS ?? 0);
if (WAIT > 0) {
  const bust = () => `?t=${Date.now()}`;
  const isLive = async () => {
    try {
      const k = await fetch(new URL(`${KEY}.txt`, site).href + bust(), { signal: AbortSignal.timeout(20000) });
      if (!k.ok || (await k.text()).trim() !== KEY) return false;
      for (const name of INDEX_NAMES) {
        const local = await localGet(name);
        if (!local) continue;
        const r = await fetch(new URL(name, site).href + bust(), { signal: AbortSignal.timeout(20000) });
        return r.ok && (await r.text()) === local;
      }
      return true;
    } catch { return false; }
  };
  const until = Date.now() + WAIT * 1000;
  let ok = await isLive();
  while (!ok && Date.now() < until) { await new Promise((r) => setTimeout(r, 15000)); ok = await isLive(); }
  if (!ok) { console.error(`IndexNow：等了 ${WAIT} 秒線上還不是這一版（金鑰檔或 sitemap 對不上），這次不送。`); process.exit(0); }
}
const payload = { host: site.host, key: KEY, keyLocation: new URL(`${KEY}.txt`, site).href, urlList: list };
console.error(`IndexNow：送 ${list.length} 個網址 → ${payload.keyLocation}`);
if (dry) { console.error(JSON.stringify(payload, null, 2)); process.exit(0); }
try {
  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000),
  });
  console.error(`IndexNow 回應：${res.status}（200／202 為受理；403／422 多半是金鑰檔還沒上線）`);
} catch (e) {
  console.error(`IndexNow 送出失敗（不擋部署）：${e.message}`);
}
process.exit(0);
