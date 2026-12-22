// ingest/sources/ntpc-cc.mjs
// 新北市社區大學聯合資訊網－課程查詢。伺服器端 HTML，每頁 10 筆、共 1742 頁（2026-09-12 實測）。
// 列表依開課日期新到舊排序：page 1 是 2026-11、page 500 約 2025-09、page 1742 是 2021-03。
// 所以只抓到 CUTOFF_DAYS 之前就停，不必每次翻 1742 頁（那要 58 分鐘）。
// 要補歷史時跑一次 `node ingest/sources/ntpc-cc.mjs --all`。
//
// 列表沒有費用、上課時刻與名額，那些在 detail（index.php?code=list&ids=25&class_id=N），
// 一課一次請求、共一萬多課，不值得每輪都抓；L1 就先只帶列表層欄位。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fetchWithRetry, htmlText, runAsScript } from './_util.mjs';

const BASE = 'https://cci.ntpc.edu.tw/cht/index.php?code=list&ids=15';
const CUTOFF_DAYS = 180;
// 防呆上限，正常會先碰到截止日就停。5,000 門約是這個網站 14 個月的量（2026-09 實測第 500 頁約 2025-09），近 180 天（含已上架的下一期）遠少於這個數。
// 原本 150 頁：2026-12-22 剛好抓滿 1,500 門、只到 2026-07-20，春季班一上架就會把還在上的秋季班擠出去。
// 台灣主機的 ops/fetch-taiwan.py NTPC_PAGES 要一樣。
const MAX_PAGES = 500;
const ALL_MAX_PAGES = 1800;

export const meta = {
  id: 'ntpc-cc',
  name: '新北市社區大學聯合資訊網－課程查詢',
  org: '新北市政府教育局',
  homepage: 'https://cci.ntpc.edu.tw/',
  license: 'UNVERIFIED（站方未標示）',
  updateFreq: 'UNVERIFIED（實測有 11 月才開課的課程，為即時層）',
  format: 'html',
  entity: 'course',
  cadence: { kind: 'course-live', boostMonths: [1, 2, 7, 8] },
  viaTaiwan: { maxAgeDays: 3 }, // 2026-12-12 起擋境外 IP，台灣主機每天抓，見 ingest/intake.mjs
  endpoints: [`${BASE}&page=1`],
  recordCount: 1500, // 每輪抓近 180 天；全站 1742 頁約 17420 筆
  verifiedAt: '2026-09-12',
};

// <tr data-href="index.php?code=list&ids=25&class_id=23114">
//   <td data-th="開課日期">2026-08-31</td> … <td data-th="開課狀況">開課中</td>
// </tr>
function parsePage(html) {
  const rows = [];
  for (const m of html.matchAll(/<tr[^>]*data-href="([^"]*class_id=(\d+))"[^>]*>([\s\S]*?)<\/tr>/g)) {
    const [, href, classId, body] = m;
    const row = { classId, detailPath: href.replace(/&amp;/g, '&') };
    for (const c of body.matchAll(/<td[^>]*data-th="([^"]+)"[^>]*>([\s\S]*?)<\/td>/g)) {
      row[c[1]] = htmlText(c[2]);
    }
    rows.push(row);
  }
  return rows;
}

const cutoffAt = (at) => new Date(at - CUTOFF_DAYS * 86400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' });
const dedupe = (rows) => {
  // 同一課可能因分頁邊界重複出現
  const seen = new Set();
  return rows.filter((r) => !seen.has(r.classId) && seen.add(r.classId));
};
/** 這一頁最早的開課日 */
const oldestOf = (rows) => rows.map((r) => r['開課日期']).filter(Boolean).sort()[0];

/**
 * 沒翻到截止日就停了（抓滿上限，或中途某頁沒有課）：更早的課是沒抓到，不是下架。
 * 截止日到「這次抓到最早那天」之間（含那天，可能只抓到一半）上一份有、這次沒有的，沿用上一份，
 * 並掛 partial 警示（schedule-state 的 partial → 每日巡檢；同 _util.mjs fetchParts）。
 */
function keepUnreached(rows, cutoff, prev) {
  const oldest = oldestOf(rows);
  if (!oldest || oldest < cutoff) return rows;
  const have = new Set(rows.map((r) => r.classId));
  const kept = prev.filter((r) => r['開課日期'] >= cutoff && r['開課日期'] <= oldest && !have.has(r.classId));
  const reason = `只抓到 ${oldest}，沒到截止日 ${cutoff}（${rows.length} 門；上限 ${MAX_PAGES} 頁不夠或中途有頁沒課）`;
  process.stderr.write(`[ntpc-cc] ⚠ ${reason}；更早的沿用上一份 ${kept.length} 筆\n`);
  return Object.assign([...rows, ...kept], { partial: [{ name: '較早開課的課', reason }] });
}

/**
 * 台灣主機送來的原始頁（ops/fetch-taiwan.py）→ 與 fetchRaw 相同的陣列。截止日用抓取當時算，不用收件時間。
 * @param {Array<{url: string, fetchedAt: string, text: string}>} files
 * @param {object[]} [prev]  上一份解析結果
 */
export function parseRaw(files, prev = []) {
  const pages = files.map((f) => ({ ...f, page: Number(new URL(f.url).searchParams.get('page')) })).sort((a, b) => a.page - b.page);
  const cutoff = cutoffAt(Date.parse(pages[0].fetchedAt));
  const out = [];
  for (const p of pages) {
    const rows = parsePage(p.text);
    if (!rows.length) break;
    out.push(...rows);
    const oldest = oldestOf(rows);
    if (oldest && oldest < cutoff) break;
  }
  return keepUnreached(dedupe(out), cutoff, prev);
}

export async function fetchRaw({ all = process.argv.includes('--all') } = {}) {
  // 門檻要用台北日期：列表的開課日是台灣日曆，用 toISOString()（UTC）比對的話，
  // 本地清晨 0–8 點跑會整整早一天砍掉，而排程正好常在那個時段跑。
  // 這裡不從 transform/ 匯入共用模組——取得層不依賴轉換層（見 ingest/CONTRACT.md）。
  const cutoff = cutoffAt(Date.now());
  const maxPages = all ? ALL_MAX_PAGES : MAX_PAGES;
  const out = [];
  for (let page = 1; page <= maxPages; page++) {
    const html = await (await fetchWithRetry(`${BASE}&page=${page}`)).text();
    const rows = parsePage(html);
    if (rows.length === 0) break;
    out.push(...rows);
    const oldest = oldestOf(rows);
    if (!all && oldest && oldest < cutoff) {
      process.stderr.write(`[ntpc-cc] 第 ${page} 頁已到 ${oldest}（早於 ${cutoff}），停止\n`);
      break;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (all) return dedupe(out);
  const prev = JSON.parse(await readFile(path.resolve(import.meta.dirname, '..', 'raw', `${meta.id}.json`), 'utf-8').catch(() => '[]'));
  return keepUnreached(dedupe(out), cutoff, prev);
}

await runAsScript(import.meta.url, meta, fetchRaw);
