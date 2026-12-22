// 台灣主機代抓：收件驗證、壞投遞沿用上一份、不多開收錄。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { importIntake } from '../ingest/intake.mjs';
import { heldPages, isIntakeNew } from '../site/intake-hold.mjs';
import { quartersAt } from '../ingest/sources/moe-cc-courses.mjs';

const mods = [{ meta: { id: 'x', name: 'X', cadence: { kind: 'course-live' }, viaTaiwan: { maxAgeDays: 3 } } }];
const now = new Date('2026-12-23T00:00:00Z');
async function setup(rows, over = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'kho-in-')), rawDir = await mkdtemp(path.join(tmpdir(), 'kho-raw-'));
  await writeFile(path.join(rawDir, 'x.json'), '[{"old":1}]');
  const body = JSON.stringify(rows);
  await writeFile(path.join(dir, 'x.json'), over.body ?? body);
  await writeFile(path.join(dir, 'x.json.sha256'), `${createHash('sha256').update(body).digest('hex')}  x.json\n`);
  await writeFile(path.join(dir, 'x.json.meta.json'), JSON.stringify({ sourceId: 'x', fetchedAt: '2026-12-22T18:00:00Z', recordCount: rows.length, bytes: Buffer.byteLength(body), ...over.meta }));
  return { dir, rawDir, run: (state) => importIntake({ mods, state, now, dir, rawDir, log: () => {} }), raw: async () => JSON.parse(await readFile(path.join(rawDir, 'x.json'), 'utf-8')) };
}
const prev = () => ({ x: { recordCount: 4, lastFetchedAt: '2026-12-12T00:00:00.000Z', consecutiveFailures: 0 } });

test('收：驗過就換 raw、更新 state；同一份不重收', async () => {
  const t = await setup([1, 2, 3, 4].map((a) => ({ a }))); const state = prev();
  assert.equal(await t.run(state), true);
  assert.equal((await t.raw()).length, 4);
  assert.equal(state.x.lastFetchedAt, '2026-12-22T18:00:00.000Z');
  assert.equal(await t.run(state), false);
});

test('不收：大小、雜湊、筆數、縮水、未來時間，都沿用上一份；同一份壞檔只算一次失敗', async () => {
  const four = [1, 2, 3, 4].map((a) => ({ a }));
  for (const [rows, over, why] of [
    [four, { body: '[]' }, /大小/], [four, { body: JSON.stringify(four).replace('1', '9') }, /sha256/],
    [four, { meta: { recordCount: 9 } }, /筆數不符/], [[{ a: 1 }], {}, /縮水/], [four, { meta: { fetchedAt: '2027-01-05T00:00:00Z' } }, /未來/],
  ]) {
    const t = await setup(rows, over); const state = prev();
    assert.equal(await t.run(state), false); await t.run(state);
    assert.match(state.x.lastError, why);
    assert.equal(state.x.consecutiveFailures, 1);
    assert.deepEqual(await t.raw(), [{ old: 1 }]);
  }
});

test('代抓的新課不會讓彙整頁變成可收錄', () => {
  const cfg = { sources: ['tw'], since: '2026-12-22' };
  const c = (n, id, seen) => Array.from({ length: n }, () => ({ sources: [{ id }], seen }));
  const isNew = (x) => isIntakeNew(x, x.seen, cfg);
  const old = c(5, 'tw', '2026-09-13'), fresh = c(9, 'tw', '2026-12-23'), other = c(8, 'other', '2026-12-23');
  const held = heldPages([
    { rel: 'a', list: [...old, ...fresh], min: 8 }, { rel: 'b', list: [...other, ...fresh], min: 8 },
    { rel: 'c', list: [...old, ...fresh], min: 8 }, { rel: 'd', list: [...other, ...fresh], min: 8, cityList: [...other, ...fresh, ...fresh] },
  ], { isNew, keep: new Set(['c']) });
  assert.deepEqual([...held], ['a', 'd']);
});

test('教育部期別跟著日期走：涵蓋下一個春季班', () => {
  assert.deepEqual(quartersAt(new Date('2026-12-22T00:00:00Z')), ['1151', '1152', '1153', '1154', '1161', '1162', '1163', '1164']);
  assert.deepEqual(quartersAt(new Date('2027-08-01T00:00:00Z')), ['1161', '1162', '1163', '1164']);
});
