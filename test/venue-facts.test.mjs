import { test } from 'node:test';
import assert from 'node:assert/strict';
import { venueFacts } from '../src/lib/venue-facts.mjs';

const T = '2026-12-23';
const isOpen = (c) => c.enrollment.status === 'open' && !(c.schedule.endDate && c.schedule.endDate < T);
const urlOf = (c) => c.url ?? '';
const mk = (o = {}) => ({
  title: o.title ?? '瑜珈', url: o.url ?? 'https://a.example/course?id=1',
  provider: { kind: o.kind ?? 'sports-center' },
  schedule: { startDate: '2026-11-03', endDate: '2026-12-29', ...o.schedule },
  enrollment: { status: o.status ?? 'open' },
});
const many = (n, o) => Array.from({ length: n }, (_, i) => mk(typeof o === 'function' ? o(i) : o));
const run = (list) => venueFacts(list, { isOpen, today: T, urlOf });

test('已開課與下一期分開算，月份照開課日', () => {
  const f = run([
    ...many(8), ...many(2, { status: 'full' }),
    ...many(4, { schedule: { startDate: '2027-01-08', endDate: '2027-02-26' } }),
    mk({ title: '兒童游泳', schedule: { startDate: '2027-02-01', endDate: '2027-02-26' } }),
  ]);
  assert.deepEqual([f.started, f.startedOpen, f.startedFull, f.next, f.nextOpen, f.nextKids], [10, 8, 2, 5, 5, 1]);
  assert.deepEqual(f.months, [['2027-01', 4], ['2027-02', 1]]);
  assert.equal(f.firstStart, '2027-01-08');
  assert.equal(f.lastEnd, '2026-12-29');
  assert.deepEqual(f.titleMonth, { month: '2027-01', n: 4 });
});

test('標題月份跳過零星提早開的課', () => {
  const f = run([...many(10), mk({ schedule: { startDate: '2026-12-24' } }), ...many(9, { schedule: { startDate: '2027-01-08', endDate: '2027-02-26' } })]);
  assert.equal(f.firstStart, '2026-12-24');
  assert.deepEqual(f.titleMonth, { month: '2027-01', n: 9 });
});

test('停開、上完、開課超過半年又沒寫結束日的不算', () => {
  const f = run([...many(10), mk({ status: 'cancelled' }), mk({ schedule: { endDate: '2026-12-01' } }),
    mk({ schedule: { startDate: '2026-03-03', endDate: undefined } })]);
  assert.equal(f.live, 10);
  assert.equal(run([...many(10), mk({ schedule: { endDate: '2050-12-31' } })]).lastEnd, '2026-12-29');
  assert.equal(f.next, 0);
  assert.equal(f.titleMonth, null);
});

test('報名網站：同一網址用原網址，單堂課網址用首頁，網站不集中就不寫', () => {
  assert.equal(run(many(10)).signupUrl, 'https://a.example/course?id=1');
  assert.equal(run(many(10, (i) => ({ url: `https://a.example/c/${i}` }))).signupUrl, 'https://a.example/');
  assert.equal(run(many(10, (i) => ({ url: `https://h${i}.example/` }))).signupUrl, null);
});

test('職訓等其他單位、課太少的地點不出這一塊', () => {
  assert.equal(run(many(12, { kind: 'vocational' })), null);
  assert.equal(run(many(9)), null);
});
