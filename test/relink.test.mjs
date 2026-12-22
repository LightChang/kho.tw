// 換來源後認回同一門課：網址沿用、多餘的轉址、認不準的不猜；來源被擋不可當成下架。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClusters, crsId } from '../transform/cluster.mjs';
import { courseRedirects, findLinks } from '../transform/relink.mjs';
import { planRedirects } from '../site/redirects.mjs';
import { parseHost } from '../ingest/sources/cc-shared-platform.mjs';
import { planBatch, emptyLedger } from '../site/bing-batch.mjs';

const ob = (src, id, o = {}) => ({ id: `${src}:${id}`, payload: { _source: src, _sourceRecordId: id, title: o.title ?? '古道探索', provider: { nameRaw: o.school ?? '新竹縣豐湖社區大學', kind: 'community-college' },
  ...(o.term === null ? {} : { term: { year: 115, season: o.term ?? 'autumn' } }), ...(o.teacher ? { teachers: [{ nameRaw: o.teacher }] } : {}),
  schedule: { startDate: o.date ?? '2026-09-13', slots: [{ weekday: o.wd ?? 7, ...(o.time ? { startTime: o.time } : {}) }] } } });
const T = '2026-12-22';
const relink = async (gone, active, issued, links = []) => {
  const before = await buildClusters(active, issued, links);
  const r = findLinks({ gone, clusters: before, byId: new Map(active.map((o) => [o.id, o])), issued, links, today: T });
  const all = [...links, ...r.links];
  return { ...r, all, clusters: await buildClusters(active, issued, all) };
};

test('同一門從別的來源回來：沿用舊網址，剛配的新網址轉過去；不同期的同名課不接', async () => {
  const old = ob('cc-shared-platform', 'a', { term: null });
  const back = ob('moe-cc-courses', '2'), spring = ob('moe-cc-courses', '1', { term: 'spring', date: '2026-03-08' });
  const issued = new Map([[crsId(old.id), '2026-09-12'], [crsId(back.id), T], [crsId(spring.id), '2026-09-12']]);
  const r = await relink([old], [spring, back], issued);
  assert.deepEqual(r.links, [{ old: old.id, to: back.id, use: 'keep', at: T }]);
  assert.deepEqual(new Set(r.clusters.map((c) => c.id)), new Set([crsId(old.id), crsId(spring.id)]));
  const reg = new Map([[crsId(old.id), { slug: 'old' }], [crsId(back.id), { slug: 'new' }], [crsId(spring.id), { slug: 'spring' }]]);
  assert.deepEqual(courseRedirects(r.clusters, r.all, reg), [{ from: '/course/new.html', to: '/course/old.html' }]);
  // 再跑一次不變；舊來源恢復也只有一頁；詳情到貨也不換
  const detail = { ...ob('moe-cc-detail', '2', { time: '08:00' }) };
  const again = await relink([], [spring, back, old, detail], issued, r.all);
  assert.equal(again.links.length, 0);
  assert.equal(again.clusters.length, 2);
  assert.ok(again.clusters.some((c) => c.id === crsId(old.id) && c.members.length === 3));
});

test('現役課早就有自己的網址：舊的轉過去，現役的不動', async () => {
  const old = ob('cc-shared-platform', 'a'), live = ob('taoyuan-cc-portal', 'x');
  const r = await relink([old], [live], new Map([[crsId(old.id), '2026-09-12'], [crsId(live.id), '2026-09-12']]));
  assert.equal(r.links[0].use, 'redirect'); assert.equal(r.clusters[0].id, crsId(live.id));
});

test('認不準的不猜：兩個候選、同來源兩門舊課、時段或講師矛盾、只有一項相同', async () => {
  const old = ob('cc-shared-platform', 'a');
  const go = async (gone, active) => (await relink(gone, active, new Map([...gone, ...active].map((o) => [crsId(o.id), '2026-09-12']))));
  let r = await go([old], [ob('moe-cc-courses', '1'), ob('moe-cc-courses', '2')]);
  assert.equal(r.links.length, 0); assert.equal(r.ambiguous, 1);
  r = await go([old, ob('cc-shared-platform', 'b')], [ob('moe-cc-courses', '1')]);
  assert.equal(r.links.length, 0); assert.equal(r.ambiguous, 2);
  assert.equal((await go([ob('cc-shared-platform', 'a', { time: '08:00' })], [ob('moe-cc-courses', '1', { time: '13:00' })])).links.length, 0);
  assert.equal((await go([ob('cc-shared-platform', 'a', { teacher: '甲' })], [ob('moe-cc-courses', '1', { teacher: '乙' })])).links.length, 0);
  // 兩個候選，但只有一個連星期、時刻、講師都對上
  const full = { time: '08:00', teacher: '甲' };
  r = await go([ob('cc-shared-platform', 'a', full)], [ob('moe-cc-courses', '1', full), ob('taoyuan-cc-portal', 'z')]);
  assert.equal(r.links[0].to, 'moe-cc-courses:1');
});

test('教育部列表與詳情同一個編號一定同一門', async () => {
  const c = ob('moe-cc-courses', '7'), d = ob('moe-cc-detail', '7');
  assert.equal((await buildClusters([c, d])).length, 1);
});

test('同一門課的轉址：目標只擋 Google 也產生；人工清單照舊不產生', () => {
  const read = (rel) => (rel === 'course/a.html' ? '<head><meta name="googlebot" content="noindex"></head>' : null);
  const row = { from: '/course/b.html', to: '/course/a.html' };
  assert.equal(planRedirects([{ ...row, sameCourse: true }], read).write.length, 1);
  assert.equal(planRedirects([row], read).write.length, 0);
});

test('改成轉址的舊網址從暫緩名單拿掉', () => {
  const r = planBatch({ items: [], ledger: { ...emptyLedger(), held: ['course/new.html', 'course/x.html'] }, retired: new Set(['course/new.html']), health: null, today: T });
  assert.deepEqual(r.ledger.held, ['course/x.html']);
});

test('驗證頁或 0 門都算抓取失敗', () => {
  assert.throws(() => parseHost('<title>安全性檢查</title>', 'h'), /真人驗證/);
  assert.throws(() => parseHost('<title>豐湖社大</title>', 'h'), /0 門/);
});
