// site/intake-hold.mjs
// 台灣主機代抓的課（教育部社大網、新北社大）讓彙整頁跨過門檻時，不因此多開 Google 收錄。
//
// 為什麼：2026-11-01 用戶拍板把可收錄頁收斂到樞紐＋/learn/，恢復前不自動擴大。那兩個來源停了三個月，
// 2026-12-22 接回來會一次多出上萬門課，/learn/、/cc/ 等頁會成批跨過課數門檻變成新的可收錄頁（用戶同日：不可因此多開收錄）。
// 規則：接回當天不在線上主 sitemap（data/intake-hold-baseline.json）的彙整頁，扣掉「只有代抓來源、而且 since 之後才出現」的課
//   仍達原門檻才算可收錄；不達的頁照常產生、站內連得到、進 sitemap-bing，只對 Google noindex、不進主 sitemap。
//   不用釋出帳本當名單：帳本裡有以前放行過、後來課不夠而下架的頁，會跟著代抓的課一起回來（模擬 79 頁）。
// 當天就在線上的頁不受影響。設定在 overrides/intake-hold.json；要放行是用戶的決定（seo-ops playbooks/kho.tw.md）。

/** 這門課只靠代抓來源撐著，而且是 since 之後才出現的 */
export const isIntakeNew = (course, firstSeen, { sources, since }) => (course.sources ?? []).length > 0
  && course.sources.every((s) => sources.includes(s.id)) && String(firstSeen ?? '') >= since;

/**
 * @param {Array<{rel: string, list: object[], min: number, cityList?: object[]}>} pages
 *   cityList 給了＝行政區頁：課數等於整個縣市時本來就不收錄，扣掉代抓的課後也要用同一條判
 * @returns {Set<string>} 要壓住的 rel
 */
export function heldPages(pages, { isNew, keep }) {
  const base = (l) => l.filter((c) => !isNew(c)).length;
  return new Set(pages.filter(({ rel, list, min, cityList }) => {
    if (keep.has(rel)) return false;
    const n = base(list);
    return n < min || (cityList ? n >= base(cityList) : false);
  }).filter(({ list }) => list.some(isNew)).map((p) => p.rel));
}
