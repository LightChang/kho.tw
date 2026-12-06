// src/lib/reindex-pilot.mjs
// 課程／講師／場館頁「補獨有內容後分批開放收錄」第一批試點（2026-12-06 用戶當面決定）。
//
// 試點與對照清單在 data/reindex-pilot-2026-12.json（挑選依據寫在該檔 _method）。
//   - 試點頁：拿掉頁型 noindex、放回 sitemap，頁面多出下面算出來的區塊。
//   - 對照組：維持 noindex、頁面不改，用來比對「補內容＋開放」有沒有差。
//   - 其餘課程／講師／場館頁：照 2026-11-01 收斂方案 A，不動。
//
// 這裡的區塊只用站內已收錄的課程欄位算：同縣市同類課的學費與時段分布、附近（直線距離）同類課、
// 講師在各地點開的課、報名截止日與名額。不寫評價、不寫推薦語、不推測來源沒給的事。
// 名額與報名期間照來源寫，附上來源最後確認日。
import { getData, hasEnded, TODAY, isVenueCurrent } from './data.mjs';

// ── 共用計算 ─────────────────────────────────────────
const median = (a) => (a.length ? (a.length % 2 ? a[(a.length - 1) / 2] : Math.round((a[a.length / 2 - 1] + a[a.length / 2]) / 2)) : undefined);
const prices = (list) => list.map((c) => c.price).filter((p) => Number.isFinite(p) && p > 0).sort((a, b) => a - b);
export const slotKind = (c) => {
  const s = c.schedule?.slots?.[0];
  if (!s?.weekday) return null;
  if (s.weekday >= 6) return '週末';
  return s.startTime && s.startTime >= '17:00' ? '週間晚上' : '週間白天';
};
const KINDS = ['週間白天', '週間晚上', '週末'];
const kmBetween = (a, b) => {
  const r = Math.PI / 180;
  const x = Math.sin(((b.lat - a.lat) * r) / 2) ** 2
    + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(x));
};
const daysUntil = (d) => Math.round((Date.parse(String(d).slice(0, 10)) - Date.parse(TODAY)) / 864e5);
const enrollVerifiedAt = (c) => (c.sources ?? []).filter((s) => s.provides?.includes('enrollment') && s.lastVerifiedAt)
  .map((s) => s.lastVerifiedAt).sort().at(-1);

let idx;
function index() {
  if (idx) return idx;
  const { courses, venues, actsByCourse, learnByName } = getData();
  const live = courses.filter((c) => !hasEnded(c));
  const liveByCity = new Map();
  for (const c of live) {
    const city = c.venue?.city;
    if (!city) continue;
    if (!liveByCity.has(city)) liveByCity.set(city, []);
    liveByCity.get(city).push(c);
  }
  const label = (name) => learnByName.get(name)?.activity.label.split('・')[0] ?? name;
  idx = { venues, actsByCourse, liveByCity, label };
  return idx;
}

/**
 * 同縣市、同細項（對不到細項就同分類）、還沒上完的課，不含 self 本身與 excludeIds。
 * 回 { peers, basis }，basis 是給讀者看的比較基準說明。
 */
function peersOf(c, excludeIds = new Set()) {
  const { actsByCourse, liveByCity, label } = index();
  const city = c.venue?.city;
  if (!city) return { peers: [], basis: '' };
  const pool = (liveByCity.get(city) ?? []).filter((o) => o.id !== c.id && !excludeIds.has(o.id));
  for (const name of actsByCourse.get(c.id) ?? []) {
    const peers = pool.filter((o) => (actsByCourse.get(o.id) ?? []).includes(name));
    if (peers.length >= 3) return { peers, basis: `${city}${label(name)}`, act: name };
  }
  if (c.category) {
    const peers = pool.filter((o) => o.category === c.category);
    if (peers.length >= 3) return { peers, basis: `${city}${c.category}類` };
  }
  return { peers: [], basis: '' };
}

function priceLine(list) {
  const p = prices(list);
  const free = list.filter((c) => c.isFree).length;
  return { n: p.length, min: p[0], max: p.at(-1), median: median(p), free };
}

function kindCounts(list) {
  const m = new Map(KINDS.map((k) => [k, 0]));
  for (const c of list) { const k = slotKind(c); if (k) m.set(k, m.get(k) + 1); }
  return KINDS.map((k) => [k, m.get(k)]).filter(([, n]) => n > 0);
}

/** 附近（直線距離 maxKm 內、不同地點）的同類課，近的在前 */
function nearbyOf(origin, peers, maxKm, n) {
  const { venues } = index();
  if (!Number.isFinite(origin?.lat) || !Number.isFinite(origin?.lng)) return [];
  return peers.map((o) => ({ o, v: venues.get(o.venue?.id) }))
    .filter(({ v }) => v && v.id !== origin.id && Number.isFinite(v.lat) && Number.isFinite(v.lng))
    .map((x) => ({ ...x, km: kmBetween(origin, x.v) }))
    // 50 公尺內視為同一個地點（同地點的課頁面上另有「同地點的其他課程」），不列
    .filter((x) => x.km >= 0.05 && x.km <= maxKm)
    .sort((a, b) => a.km - b.km || String(a.o.schedule?.startDate ?? '').localeCompare(String(b.o.schedule?.startDate ?? '')))
    .slice(0, n);
}

/**
 * 報名提醒：還沒上完的課裡，報名截止日還沒到的（近的在前），以及來源有給剩餘名額的課的額滿／快額滿數。
 * 名額是來源最後確認那天的數字，at 是那個日期。
 */
const LOW_SEATS = 5;
function seatsOf(list, n) {
  const live = list.filter((c) => !hasEnded(c) && c.enrollment?.status !== 'cancelled');
  const deadlines = live
    .map((c) => ({ c, close: c.enrollment?.closesAt ? String(c.enrollment.closesAt).slice(0, 10) : '' }))
    .filter((r) => r.close && r.close >= TODAY)
    .map((r) => ({ ...r, left: daysUntil(r.close) }))
    .sort((a, b) => a.left - b.left || a.c.title.localeCompare(b.c.title))
    .slice(0, n);
  const known = live.filter((c) => Number.isFinite(c.enrollment?.available));
  const full = known.filter((c) => c.enrollment.available <= 0).length;
  const low = known.filter((c) => c.enrollment.available > 0 && c.enrollment.available <= LOW_SEATS)
    .sort((a, b) => a.enrollment.available - b.enrollment.available || a.title.localeCompare(b.title)).slice(0, n);
  const at = known.map(enrollVerifiedAt).filter(Boolean).sort().at(-1);
  return { deadlines, known: known.length, full, low, at, lowMax: LOW_SEATS };
}

// ── 課程頁 ───────────────────────────────────────────
export function courseFacts(c) {
  if (hasEnded(c)) return null;
  const { venues } = index();
  const { peers, basis } = peersOf(c);
  if (!peers.length) return null;
  const pr = priceLine(peers);
  const mine = Number.isFinite(c.price) && c.price > 0 ? c.price : null;
  const cheaper = mine ? prices(peers).filter((p) => p < mine).length : 0;
  const pricier = mine ? prices(peers).filter((p) => p > mine).length : 0;
  const kinds = kindCounts(peers);
  const myKind = slotKind(c);
  const sameKind = myKind ? peers.filter((o) => slotKind(o) === myKind).length : 0;
  const providers = new Set(peers.map((o) => o.provider?.nameRaw).filter(Boolean)).size;
  const nearby = nearbyOf(venues.get(c.venue?.id), peers, 5, 5);
  const close = c.enrollment?.closesAt ? String(c.enrollment.closesAt).slice(0, 10) : '';
  const deadline = close && close >= TODAY ? { close, left: daysUntil(close) } : null;
  const avail = Number.isFinite(c.enrollment?.available) ? { n: c.enrollment.available, cap: c.enrollment.capacity, at: enrollVerifiedAt(c) } : null;
  return { basis, n: peers.length, providers, pr, mine, cheaper, pricier, kinds, myKind, sameKind, nearby, deadline, avail, free: c.isFree };
}

// ── 講師頁 ───────────────────────────────────────────
export function teacherFacts(list) {
  const { venues } = index();
  const byVenue = new Map();
  for (const c of list) {
    const v = venues.get(c.venue?.id);
    const key = v?.id ?? `name:${c.venue?.name ?? '來源未提供地點'}`;
    if (!byVenue.has(key)) byVenue.set(key, { v, name: v?.name ?? c.venue?.name ?? '來源未提供地點', list: [] });
    byVenue.get(key).list.push(c);
  }
  const venuesRows = [...byVenue.values()].map((r) => {
    const live = r.list.filter((c) => !hasEnded(c));
    const p = prices(r.list);
    return { ...r, live, price: p.length ? [p[0], p.at(-1)] : null };
  }).sort((a, b) => b.live.length - a.live.length || b.list.length - a.list.length);

  // 同縣市同類比較：拿這位講師還沒上完的課，各自找同縣市同細項的其他課（不含這位講師自己的課）
  const own = new Set(list.map((c) => c.id));
  const live = list.filter((c) => !hasEnded(c));
  const compare = [];
  const seen = new Set();
  for (const c of live) {
    const { peers, basis } = peersOf(c, own);
    if (!peers.length || seen.has(basis)) continue;
    seen.add(basis);
    const mine = prices(live.filter((o) => peersOf(o, own).basis === basis));
    compare.push({ basis, n: peers.length, pr: priceLine(peers), kinds: kindCounts(peers), mine: mine.length ? [mine[0], mine.at(-1)] : null });
    if (compare.length >= 3) break;
  }
  const seats = seatsOf(list, 6);
  if (!live.length) return null;
  return { venuesRows, compare, seats, liveCount: live.length };
}

// ── 場館頁 ───────────────────────────────────────────
export function venueFacts(v, list) {
  const { actsByCourse, liveByCity, label } = index();
  const current = list.filter(isVenueCurrent).filter((c) => !hasEnded(c));
  if (!current.length) return null;
  const counts = new Map();
  for (const c of current) for (const a of actsByCourse.get(c.id) ?? []) counts.set(a, (counts.get(a) ?? 0) + 1);
  const top = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3);
  const cityPool = (liveByCity.get(v.city) ?? []).filter((c) => c.venue?.id !== v.id);
  const acts = top.map(([name, n]) => {
    const here = current.filter((c) => (actsByCourse.get(c.id) ?? []).includes(name));
    const cityPeers = cityPool.filter((c) => (actsByCourse.get(c.id) ?? []).includes(name));
    // 附近同類課依地點聚合：一個地點一列
    const near = nearbyOf(v, cityPeers, 3, 400);
    const byV = new Map();
    for (const x of near) {
      if (!byV.has(x.v.id)) byV.set(x.v.id, { v: x.v, km: x.km, list: [] });
      byV.get(x.v.id).list.push(x.o);
    }
    const nearVenues = [...byV.values()].slice(0, 4).map((r) => ({ ...r, pr: priceLine(r.list) }));
    return { name, label: label(name), n, here: priceLine(here), city: priceLine(cityPeers), cityN: cityPeers.length, nearVenues };
  }).filter((a) => a.cityN > 0);
  const seats = seatsOf(current, 8);
  if (!acts.length && !seats.deadlines.length && !seats.known) return null;
  return { acts, seats, city: v.city, currentN: current.length };
}

export const kmText = (km) => (km < 1 ? `${Math.round(km * 1000 / 50) * 50} 公尺` : `${km.toFixed(1)} 公里`);
