// site/redirects.mjs
// 下架頁的轉址（2026-12-19）。
//
// 為什麼要有：課程、講師、場館頁跟著來源資料走，來源拿掉就 404。但 Bing 是這站唯一的搜尋流量來源，
// 有些下架頁 Bing 還在給曝光與點擊，直接 404 等於把那個名次丟掉。GitHub Pages 做不了 301，
// 所以在 dist 產生一頁「noindex＋canonical＋meta refresh 0 秒」指到接手的頁（搜尋引擎把它當轉址）。
//
// 清單在 overrides/redirects.json（人工維護、進版控）。守則：
//   1. 舊網址又有真的頁了（來源恢復）→ 不蓋，真的頁優先。
//   2. 目標不存在、帶 noindex（robots 或 googlebot）、或本身也是轉址頁 → 不產生，build log 逐筆指名。
//   （自動清單 data/course-redirects.json 例外：同一門課換網址，目標只擋 Google 也照樣產生。由 transform/relink.mjs 算出、emit 寫。）
//   3. 單筆有問題只跳過那一筆，不讓整個 build 失敗。
//
// 由 astro.config.mjs 的 khoRedirects() 在建置完成後呼叫；也可單獨跑：node site/redirects.mjs [dist 目錄]
import { readFileSync, existsSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REDIRECTS_FILE = path.join(ROOT, 'overrides', 'redirects.json');
export const AUTO_FILE = path.join(ROOT, 'data', 'course-redirects.json');
export const REDIRECT_MARK = 'data-kho-redirect';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
/** /venue/x.html、venue/x.html、編碼過的都轉成 venue/x.html（NFC） */
export const relOf = (p) => safeDecode(String(p ?? '')).replace(/^\/+/, '').normalize('NFC');

/** <head> 裡有沒有 robots／googlebot noindex */
export function headNoindex(html) {
  const head = String(html).split(/<\/head>/i)[0];
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    if (/\bname\s*=\s*["']?(robots|googlebot)\b/i.test(m[0]) && /\bcontent\s*=\s*["'][^"']*\b(noindex|none)\b/i.test(m[0])) return true;
  }
  return false;
}
export const isRedirectPage = (html) => String(html).includes(REDIRECT_MARK);

/** 轉址頁 HTML。toUrl 是完整網址（已編碼）。 */
export function redirectHtml(toUrl) {
  const u = esc(toUrl);
  return `<!doctype html>
<html lang="zh-Hant-TW" ${REDIRECT_MARK}>
<head>
<meta charset="utf-8">
<title>這一頁已經搬家</title>
<meta name="robots" content="noindex,follow">
<link rel="canonical" href="${u}">
<meta http-equiv="refresh" content="0;url=${u}">
<meta name="viewport" content="width=device-width,initial-scale=1">
</head>
<body>
<p>這一頁已經下架或換了網址，請改看 <a href="${u}">${u}</a>。</p>
</body>
</html>
`;
}

/**
 * 決定哪些要產生（純函式）。read(rel) 回該檔 HTML 或 null（不存在）。
 * 回 { write: [{ from, to }], skipped: [{ from, to, why }] }；from／to 是 dist 內相對路徑。
 */
export function planRedirects(list, read) {
  const write = [], skipped = [];
  const seen = new Set();
  for (const r of Array.isArray(list) ? list : []) {
    const from = relOf(r?.from), to = relOf(r?.to);
    const skip = (why) => skipped.push({ from, to, why });
    if (!from || !to || !from.endsWith('.html') || from.includes('..') || to.includes('..')) { skip('from／to 格式不對（要是站內 .html 路徑）'); continue; }
    if (from === to) { skip('from 與 to 相同'); continue; }
    if (seen.has(from)) { skip('同一個舊網址重複列了'); continue; }
    seen.add(from);
    const cur = read(from);
    if (cur !== null && !isRedirectPage(cur)) { skip('舊網址現在有真的頁，不蓋'); continue; }
    const target = read(to);
    if (target === null) { skip('目標頁不存在'); continue; }
    if (isRedirectPage(target)) { skip('目標頁本身是轉址頁'); continue; }
    if (!r.sameCourse && headNoindex(target)) { skip('目標頁帶 noindex'); continue; }
    write.push({ from, to });
  }
  return { write, skipped };
}

/** 在 dist 產生轉址頁。回 { written, skipped }。 */
export function writeRedirects({ dist, siteUrl, file = REDIRECTS_FILE, auto = AUTO_FILE }) {
  const load = (f) => (f && existsSync(f) ? JSON.parse(readFileSync(f, 'utf-8')).redirects ?? [] : []);
  // 同一門課的新網址比人工指的接手頁準，自動的排前面；重複的人工條目拿掉，不當成錯誤
  const same = load(auto).map((r) => ({ ...r, sameCourse: true }));
  const covered = new Set(same.map((r) => relOf(r.from)));
  const list = [...same, ...load(file).filter((r) => !covered.has(relOf(r.from)))];
  const read = (rel) => {
    const f = path.join(dist, rel);
    return existsSync(f) && statSync(f).isFile() ? readFileSync(f, 'utf-8') : null;
  };
  const { write, skipped } = planRedirects(list, read);
  for (const { from, to } of write) {
    const f = path.join(dist, from);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, redirectHtml(new URL(`/${to}`, siteUrl).href));
  }
  return { written: write, skipped };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dist = path.resolve(process.argv[2] ?? path.join(ROOT, 'dist'));
  const { SITE_URL } = await import('./jsonld.mjs');
  const { written, skipped } = writeRedirects({ dist, siteUrl: SITE_URL });
  console.log(`[redirects] 產生 ${written.length} 個轉址頁`);
  for (const s of skipped) console.warn(`[redirects] ⚠ 跳過 /${s.from} → /${s.to}：${s.why}`);
}
