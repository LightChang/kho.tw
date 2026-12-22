// transform/relink.mjs
// 換來源時認回同一門課：已下架的舊課，跟現在的課是同一門時接起來，網址不斷（2026-12-22）。
//
// 為什麼：網址的根是「來源:編號」。來源壞掉、課改由另一支來源回來時編號全換，舊頁變 404、同一門課拿到新網址。
// 2026-12-12 cc-shared-platform（社大共用平台）被擋、12-22 教育部社大網接回來，就是這種情況；分群只看現役的觀測，認不出來。
//
// 認定（寧可漏、不可錯接）：社大與課名（正規化後）相同，開課日或期別至少一項相同、五項裡至少兩項相同；開課日、期別、星期、時刻、講師
//   只要兩邊都有就必須相同（同名不同期、不同時段的班不會接在一起）。候選不只一個時，只有星期、時刻、講師也全部對上的
//   那一個且唯一才算；同一支來源有兩門舊課都指到同一門現役課也不算。不唯一的不猜，只計數。
//
// 接上之後（帳本 data/course-links.ndjson，只增不改）：
//   use=keep　　現役課是剛出現的（FRESH_DAYS 天內才配網址）→ 沿用舊網址；剛配的新網址改成轉址。
//   use=redirect　現役課早就有自己的網址，或同一門有好幾個舊網址 → 舊網址轉到現用的那個。
//   之後舊來源恢復時，帳本也讓兩邊併成同一群，不會變成兩頁。
// 轉址清單由 emit 寫進 data/course-redirects.json，site/redirects.mjs 產生轉址頁。
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { normSchool, normTitle, crsId } from './cluster.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
export const LINKS_FILE = path.join(ROOT, 'data', 'course-links.ndjson');
export const FRESH_DAYS = 2;

const ndjson = async (f) => (await readFile(f, 'utf-8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
export const loadLinks = () => ndjson(LINKS_FILE);
export async function saveLinks(links) {
  const rows = [...links].sort((a, b) => (a.old < b.old ? -1 : a.old > b.old ? 1 : 0));
  await writeFile(LINKS_FILE, rows.length ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '', 'utf-8');
}

const FIELDS = ['date', 'term', 'weekday', 'time', 'teacher'];
function traits(p) {
  const s = p.schedule?.slots?.[0] ?? {};
  const t = p.term;
  return {
    date: p.schedule?.startDate || null, term: t?.year && t?.season ? `${t.year}${t.season}` : null,
    weekday: s.weekday ?? null, time: s.startTime || null, teacher: normTitle(p.teachers?.[0]?.nameRaw) || null,
  };
}
const nameKey = (p) => {
  const school = normSchool(p.provider?.nameRaw), title = normTitle(p.title);
  return school && title ? `${school}|${title}` : null;
};

/** 舊課對一群現役觀測：有矛盾、或相同的不到兩項回 0；認得出回相同欄位數；全部對上（強）回 9。 */
export function score(oldPayload, payloads) {
  const a = traits(oldPayload);
  const same = new Set();
  for (const p of payloads) {
    const b = traits(p);
    for (const k of FIELDS) {
      if (a[k] === null || b[k] === null) continue;
      if (a[k] !== b[k]) return 0;
      same.add(k);
    }
  }
  if ((!same.has('date') && !same.has('term')) || same.size < 2) return 0;
  return same.has('weekday') && same.has('time') && same.has('teacher') ? 9 : same.size;
}

/**
 * 找新的連結（純函式）。
 * @param {object} o
 * @param {object[]} o.gone      已下架的課程觀測
 * @param {object[]} o.clusters  這次的分群（buildClusters 的結果）
 * @param {Map<string, object>} o.byId   現役觀測 id → 觀測
 * @param {Map<string, string>} o.issued  crs id → 登記日
 * @param {object[]} o.links     已有的帳本
 * @param {Set<string>} [o.seen]  Bing 看過的課程 crs id（同一門有好幾個舊網址時優先留）
 * @returns {{links: object[], ambiguous: number}}
 */
export function findLinks({ gone, clusters, byId, issued, links, seen = new Set(), today }) {
  const live = new Set(clusters.map((c) => c.id));
  const linked = new Set(links.map((l) => l.old));
  const index = new Map();
  for (const c of clusters) {
    const payloads = c.members.map((m) => byId.get(m.observationId).payload);
    for (const k of new Set(payloads.map(nameKey))) {
      if (!k) continue;
      if (!index.has(k)) index.set(k, []);
      index.get(k).push({ c, payloads });
    }
  }
  let ambiguous = 0;
  const hits = new Map();   // cluster id → 指到它的舊課
  for (const o of gone) {
    const id = crsId(o.id);
    if (!issued.has(id) || live.has(id) || linked.has(o.id)) continue;
    const found = (index.get(nameKey(o.payload)) ?? []).map((x) => ({ ...x, s: score(o.payload, x.payloads) })).filter((x) => x.s > 0);
    if (!found.length) continue;
    const strong = found.filter((x) => x.s === 9);
    const pick = found.length === 1 ? found[0] : strong.length === 1 ? strong[0] : null;
    if (!pick) { ambiguous += 1; continue; }
    if (!hits.has(pick.c.id)) hits.set(pick.c.id, { c: pick.c, olds: [] });
    hits.get(pick.c.id).olds.push({ o, id });
  }
  const fresh = (d) => !d || (Date.parse(today) - Date.parse(d)) / 86400_000 <= FRESH_DAYS;
  const out = [];
  for (const { c, olds } of hits.values()) {
    const perSource = new Map();
    for (const x of olds) perSource.set(x.o.payload._source, (perSource.get(x.o.payload._source) ?? 0) + 1);
    const good = olds.filter((x) => perSource.get(x.o.payload._source) === 1);
    ambiguous += olds.length - good.length;
    good.sort((a, b) => seen.has(b.id) - seen.has(a.id) || (issued.get(a.id) < issued.get(b.id) ? -1 : issued.get(a.id) > issued.get(b.id) ? 1 : 0) || (a.id < b.id ? -1 : 1));
    good.forEach((x, i) => {
      const keep = i === 0 && fresh(issued.get(c.id)) && !fresh(issued.get(x.id));
      out.push({ old: x.o.id, to: c.members[0].observationId, use: keep ? 'keep' : 'redirect', at: today });
    });
  }
  return { links: out, ambiguous };
}

/** 現役課用不到的舊網址 → 現用網址。registry：slug 登記簿 byId（id → { slug }）。 */
export function courseRedirects(clusters, links, registry) {
  const live = new Set(clusters.map((c) => c.id));
  const olds = new Map();
  for (const l of links) olds.set(l.to, [...(olds.get(l.to) ?? []), l.old]);
  const out = new Map();
  for (const c of clusters) {
    const to = registry.get(c.id)?.slug;
    if (!to) continue;
    for (const m of c.members) {
      for (const obs of [m.observationId, ...(olds.get(m.observationId) ?? [])]) {
        const id = crsId(obs);
        const from = registry.get(id)?.slug;
        if (from && !live.has(id)) out.set(from, to);
      }
    }
  }
  return [...out].map(([from, to]) => ({ from: `/course/${from}.html`, to: `/course/${to}.html` })).sort((a, b) => (a.from < b.from ? -1 : 1));
}
