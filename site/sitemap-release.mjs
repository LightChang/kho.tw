// site/sitemap-release.mjs
// sitemap 每日新網址上限：新網址分批進 sitemap，超出的延到後面幾天。
//
// 為什麼要有：2026-10-02 一次把講師頁、場館×細項等近九千個網址放進 sitemap，九天後整站搜尋曝光崩跌
// （seo-ops state/kho.tw/diagnosis-collapse-recovery.md）。之後收斂到只剩樞紐與 /learn/ 頁，
// 但資料每天在長，細項×地區頁跨過門檻就會自動多出一批網址——沒有上限的話，哪天門檻一調或來源一接，
// 又會一次湧進幾百上千頁。上限只管「多快進 sitemap」，不管頁面要不要產生、要不要收錄。
//
// 規則：
//   - 釋出帳本（data/sitemap-released.json）記每個網址第一次進 sitemap 的日子（臺北日期）。
//     帳本裡有的網址永遠留在 sitemap（只要頁面還在、還可收錄），不會因為上限消失。
//   - 帳本裡沒有的網址是「新網址」：每天最多放 cap 個，priority 高的先放，同分照網址排。
//   - 帳本只在每小時的正式建置（ops/run-host.sh 設 KHO_SITEMAP_LEDGER=write）寫回；
//     本機或 seo-ops gate 的建置只讀不寫，同一天算出來的結果相同。
//   - 帳本不存在時不設限（全部放行），寫入模式下順便建帳——寧可少擋一次，也不要讓既有網址從 sitemap 消失。
//
// 上限 cap 在 overrides/sitemap-release.json（理由寫在該檔 _note）。

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

/** 讀帳本：回 Map<rel, 日期字串>；檔案不存在回 null（＝還沒建帳，不設限）。 */
export function readLedger(file) {
  if (!existsSync(file)) return null;
  const j = JSON.parse(readFileSync(file, 'utf-8'));
  return new Map(Object.entries(j.released ?? {}));
}

/** 寫帳本：網址依字典序排，每天的 git diff 只有真正新增的那幾行。 */
export function writeLedger(file, released, note) {
  const sorted = Object.fromEntries([...released.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  writeFileSync(file, `${JSON.stringify({ _note: note, released: sorted }, null, 1)}\n`, 'utf-8');
}

/** 讀上限設定。 */
export function readCap(file) {
  const j = JSON.parse(readFileSync(file, 'utf-8'));
  const cap = Number(j.dailyNewUrlCap);
  if (!Number.isInteger(cap) || cap < 0) throw new Error(`${file} 的 dailyNewUrlCap 不是非負整數：${j.dailyNewUrlCap}`);
  return cap;
}

/**
 * 套用每日上限。純函式。
 * @param {Array<{name:string, entries:Array<{rel:string, priority?:string}>}>} groups  已濾掉 noindex／排除頁型的 sitemap 分組
 * @param {{ released: Map<string,string>|null, today: string, cap: number }} o
 * @returns {{ groups, released: Map<string,string>, added: string[], held: string[] }}
 *   groups＝實際進 sitemap 的分組；released＝更新後的帳本；added＝今天這次新放的；held＝延後的
 */
export function applyReleaseCap(groups, { released, today, cap }) {
  const all = groups.flatMap((g) => g.entries);
  if (released === null) {
    // 還沒建帳：全部放行，全部記成今天
    const next = new Map(all.map((e) => [e.rel, today]));
    return { groups, released: next, added: all.map((e) => e.rel), held: [] };
  }
  const usedToday = [...released.values()].filter((d) => d === today).length;
  const quota = Math.max(0, cap - usedToday);
  const fresh = all.filter((e) => !released.has(e.rel))
    .sort((a, b) => (Number(b.priority ?? 0) - Number(a.priority ?? 0)) || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const pick = new Set(fresh.slice(0, quota).map((e) => e.rel));
  const next = new Map(released);
  for (const rel of pick) next.set(rel, today);
  return {
    groups: groups.map((g) => ({ ...g, entries: g.entries.filter((e) => next.has(e.rel)) })),
    released: next,
    added: [...pick],
    held: fresh.slice(quota).map((e) => e.rel),
  };
}
