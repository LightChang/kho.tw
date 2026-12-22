// 大量新課分批給 Bing：平常更新不擋、暫緩的分批放、給過的不收回。
import test from 'node:test';
import assert from 'node:assert/strict';
import { planBatch, canRelease, emptyLedger } from '../site/bing-batch.mjs';
import { assessBingPages } from '../site/check-bing-pages.mjs';

const add = (d, n) => new Date(Date.parse(d) + n * 86400_000).toISOString().slice(0, 10);
const item = (id, first, o = {}) => ({ rel: `course/${id}.html`, first, intake: false, course: { schedule: { startDate: o.start, endDate: o.end } }, ...(o.intake ? { intake: true } : {}) });
// 5,000 門舊課；近 8 週每 14 天新增 60 門
const OLD = [...Array(5000)].map((_, i) => item(`old${i}`, '2026-09-12'));
for (let k = 0; k < 5; k++) for (let i = 0; i < 60; i++) OLD.push(item(`w${k}-${i}`, add('2026-12-23', -14 * k - 3)));
const good = (date, inIndex = 1000) => ({ date, inIndex, weeks: Array(5).fill({ imp: 1000, clk: 100 }) });
const flood = (n, first) => [...Array(n)].map((_, i) => item(`tw${String(i).padStart(4, '0')}`, first, { intake: true, start: add('2027-02-01', i % 300) }));
const run = (items, ledger, today, o = {}) => planBatch({ items, ledger, today, health: good(today), ...o });

test('平常的新課直接放；舊課永遠不暫緩', () => {
  let l = emptyLedger(), items = [...OLD];
  for (let d = 0; d < 40; d++) {
    const today = add('2026-12-23', d);
    items = [...items, ...[...Array(5)].map((_, i) => item(`n${d}-${i}`, today))];
    const r = run(items, l, today);
    assert.equal(r.held.size, 0, today);
    l = r.ledger;
  }
});

test('湧入：放一批、開課近的先、其餘暫緩；同一天重建結果不變；14 天且 Bing 正常才放下一批；放過的不收回', () => {
  const items = [...OLD, ...flood(1000, '2026-12-23')];
  const a = run(items, emptyLedger(), '2026-12-23');
  assert.equal(a.info.size, 260);                       // min(5300×10%, 200) + 60
  assert.equal(a.info.released, 260);
  assert.equal(a.held.size, 740);
  assert.ok(!a.held.has('course/tw0000.html') && a.held.has('course/tw0299.html'), '開課近的先');
  const b = run(items, a.ledger, '2026-12-23');
  assert.deepEqual(b.held, a.held);
  // 14 天內：沒額度不放，平常的新課照放
  const c = run([...items, item('plain', '2026-12-30')], b.ledger, '2026-12-30');
  assert.equal(c.held.size, 740); assert.ok(!c.held.has('course/plain.html'));
  // 滿 14 天但 Bing 掉了、沒資料 → 不放
  const bad = { ...good('2027-01-06'), weeks: [{ imp: 700, clk: 100 }, ...Array(4).fill({ imp: 1000, clk: 100 })] };
  for (const health of [bad, null, good('2026-12-20'), good('2027-01-06', 700)]) assert.equal(run(items, c.ledger, '2027-01-06', { health }).info.released, 0);
  // 之後每批放完為止，任何頁放過就不再暫緩
  let l = c.ledger, seen = new Set(items.map((i) => i.rel).filter((x) => !c.held.has(x)));
  for (let n = 14; n < 140; n++) {
    const r = run(items, l, add('2026-12-23', n));
    for (const x of seen) assert.ok(!r.held.has(x), `${x} 被收回`);
    items.forEach((i) => { if (!r.held.has(i.rel)) seen.add(i.rel); });
    l = r.ledger;
  }
  assert.equal(l.held.length, 0);
  assert.equal(l.batches.length, 5);                    // 260 一批，之後沒有平常增量、每批 200
});

test('代抓每天多出的幾門：這一批還有額度就直接放', () => {
  const a = run([...OLD, ...flood(100, '2026-12-22')], emptyLedger(), '2026-12-22');
  assert.equal(a.held.size, 0);
  const more = item('later', '2026-12-24', { intake: true, start: '2027-03-01' });
  const b = run([...OLD, ...flood(100, '2026-12-22'), more], a.ledger, '2026-12-24');
  assert.equal(b.held.size, 0);
  assert.equal(b.ledger.batches.length, 1);
});

test('非代抓來源一次湧進幾千門也分批', () => {
  const r = run([...OLD, ...[...Array(3000)].map((_, i) => item(`x${i}`, '2027-01-10', { start: '2027-03-01' }))], emptyLedger(), '2027-01-10');
  assert.equal(r.info.normalUsed, 260);
  assert.equal(r.held.size, 3000 - 260 - 260);
});

test('講師、場館等頁跟著課走；Bing 已有曝光的頁不暫緩', () => {
  const items = [...OLD, ...flood(1000, '2026-12-23')];
  const others = [{ rel: 'teacher/a.html', rels: ['course/tw0000.html', 'course/old1.html'] }, { rel: 'teacher/b.html', rels: ['course/tw0299.html'] }, { rel: 'venue/c.html', rels: ['course/old2.html'] }];
  const r = run(items, emptyLedger(), '2026-12-23', { others });
  assert.ok(!r.held.has('teacher/a.html') && r.held.has('teacher/b.html') && !r.held.has('venue/c.html'));
  assert.equal(r.ledger.batches[0].pages, r.ledger.batches[0].n + 1, '跟著放的頁算進這一批');
  assert.deepEqual(r.ledger.pages, ['teacher/a.html', 'venue/c.html']);
  const s = run(items, emptyLedger(), '2026-12-23', { others, seen: new Set(['course/tw0298.html', 'teacher/b.html']) });
  assert.ok(!s.held.has('course/tw0298.html') && !s.held.has('teacher/b.html'));
});

test('來源暫時沒回傳的暫緩頁，回來時仍在排隊', () => {
  const items = [...OLD, ...flood(1000, '2026-12-23')];
  const a = run(items, emptyLedger(), '2026-12-23');
  const b = run(OLD, a.ledger, '2026-12-24');
  assert.equal(b.ledger.held.length, 740);
  assert.equal(run(items, b.ledger, '2027-02-20', { health: null }).held.size, 740);
});

test('canRelease：第一批不看 Bing', () => {
  assert.equal(canRelease({ ledger: emptyLedger(), health: null, today: '2026-12-23' }).go, true);
});

test('守門：Bing 有點擊的頁帶暫緩標記要抓出來，成批就擋', () => {
  const html = '<head><meta name="robots" content="noindex,follow" data-bing-batch></head>';
  const pages = [...Array(5)].map((_, i) => ({ page: `https://kho.tw/course/${i}.html`, clicks: 1, impressions: 3 }));
  assert.equal(assessBingPages(pages, () => html, () => true).block, true);
  const one = assessBingPages(pages.slice(0, 1), () => html, () => true);
  assert.equal(one.batchHeld.length, 1); assert.equal(one.block, false);
  assert.equal(assessBingPages(pages, () => '<head></head>', () => true).block, false);
});
