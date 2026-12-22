// 台灣主機代抓：抓取器原封送出、收件驗證、解析結果與改寫前一致、壞投遞沿用上一份、不多開收錄。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { importIntake, openDelivery } from '../ingest/intake.mjs';
import { heldPages, isIntakeNew } from '../site/intake-hold.mjs';
import { quartersAt } from '../ingest/sources/moe-cc-courses.mjs';
import { fakeSources, redirectFetch } from './helpers-taiwan.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const IDS = ['ntpc-cc', 'moe-cc-courses', 'moe-cc-detail'];
const mods = await Promise.all(IDS.map((id) => import(`../ingest/sources/${id}.mjs`)));
const norms = await Promise.all(IDS.map((id) => import(`../transform/normalize/${id}.mjs`)));
// 改寫前的 fetchRaw＋normalize（commit c2ac897966）對同一組假伺服器回應的結果，凍結在檔案裡
const EXPECTED = JSON.parse(await readFile(path.join(import.meta.dirname, 'fixtures/taiwan/expected-l1.json'), 'utf-8'));
const noPhone = (x) => JSON.parse(JSON.stringify(x), (_k, v) => (typeof v === 'string' ? v.replace(/09\d{2}[-\s]?\d{3}[-\s]?\d{3}/g, '').trim() : v));

/** 真的跑 ops/fetch-taiwan.py（--dry），回傳打包結果所在的目錄 */
async function runFetcher(ids, opt = {}) {
  const s = await fakeSources(opt);
  const dir = opt.dir ?? await mkdtemp(path.join(tmpdir(), 'kho-tw-'));
  const env = path.join(dir, 'env');
  await writeFile(env, `KHO_STATE_DIR=${dir}\n`);
  try {
    await promisify(execFile)('python3', [path.join(ROOT, 'ops/fetch-taiwan.py'), '--dry', ...ids],
      { env: { ...process.env, KHO_FETCH_ENV: env, KHO_TEST_NTPC: s.url, KHO_TEST_MOE: s.url, KHO_TEST_GAP: '0' } });
  } finally { opt.hits?.push(...s.hits); await s.close(); }
  return path.join(dir, 'out');
}
const exists = (p) => access(p).then(() => true, () => false);
const run = async (dir, state, o = {}) => {
  const rawDir = o.rawDir ?? await mkdtemp(path.join(tmpdir(), 'kho-raw-'));
  return { rawDir, changed: await importIntake({ mods: o.mods ?? mods, state, dir, rawDir, now: o.now, log: () => {} }) };
};

test('原始檔 → 解析結果與改寫前一致（手機號碼除外），收完就刪原始檔', async () => {
  const dir = await runFetcher(IDS);
  const state = {};
  const { rawDir, changed } = await run(dir, state);
  assert.equal(changed, true);
  for (const [i, id] of IDS.entries()) {
    const text = await readFile(path.join(rawDir, `${id}.json`), 'utf-8');
    assert.equal(state[id].lastError, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(norms[i].normalize(JSON.parse(text), { fetchedAt: 'T' }))), noPhone(EXPECTED[id]), id);
    assert.doesNotMatch(text, /0912|0987|contact|李大華|example\.org"?,?\s*"region/, `${id} 不留聯絡資料`);
    assert.equal(await exists(path.join(dir, `${id}.tar.gz`)), false);
    assert.equal(await exists(path.join(dir, `${id}.manifest.json`)), false);
  }
});

test('本機直接抓的 fetchRaw 也跟改寫前一致', async () => {
  const s = await fakeSources();
  const undo = redirectFetch(s.url);
  try {
    for (const i of [0, 1]) assert.deepEqual(JSON.parse(JSON.stringify(norms[i].normalize(await mods[i].fetchRaw(), { fetchedAt: 'T' }))), EXPECTED[IDS[i]]);
  } finally { undo(); await s.close(); }
});

test('抓取器：回應原封不動、清單有網址／時間／狀態／雜湊；來源回錯就不打包', async () => {
  const dir = await runFetcher(['ntpc-cc']);
  const manifest = JSON.parse(await readFile(path.join(dir, 'ntpc-cc.manifest.json'), 'utf-8'));
  const files = openDelivery({ id: 'ntpc-cc', manifest, bundle: await readFile(path.join(dir, 'ntpc-cc.tar.gz')) });
  assert.equal(files.length, 5, '第 5 頁沒有課才停');
  assert.match(files[0].text, /&amp; B 讀書會<br>/);
  for (const k of ['url', 'fetchedAt', 'status', 'sha256', 'bytes', 'method']) assert.ok(files[0][k] !== undefined, k);
  await assert.rejects(runFetcher(['ntpc-cc'], { breakPage: 2 }));
});

test('detail 中斷可接續：抓到的留著，下次只補沒抓到的；沒補齊不打包', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'kho-tw-'));
  await assert.rejects(runFetcher(['moe-cc-courses', 'moe-cc-detail'], { dir, breakDetail: [2] }));
  assert.equal(await exists(path.join(dir, 'out/moe-cc-detail.manifest.json')), false);
  const raw = path.join(dir, 'raw/moe-cc-detail');
  // 寫到一半被砍：只有 .bin 沒有 .json，要重抓
  await rm(path.join(raw, '3.json')); await writeFile(path.join(raw, '3.bin'), 'half');
  await writeFile(path.join(raw, '3.tmp'), 'half');
  const hits = [];
  const out = await runFetcher(['moe-cc-detail'], { dir, hits });
  assert.deepEqual(hits.map(([, , b]) => JSON.parse(new URLSearchParams(b).get('json_str')).course_id), [2, 3]);
  const { rawDir } = await run(out, {}, { mods: [mods[2]] });
  assert.deepEqual(JSON.parse(await readFile(path.join(rawDir, 'moe-cc-detail.json'), 'utf-8')).map((r) => r.course_id), [1, 2, 3]);
});

test('不收：整包、單檔、狀態、筆數、時間不對都沿用上一份；同一份只算一次失敗', async () => {
  const good = await runFetcher(['ntpc-cc']);
  const mf = path.join(good, 'ntpc-cc.manifest.json'), bf = path.join(good, 'ntpc-cc.tar.gz');
  const m0 = JSON.parse(await readFile(mf, 'utf-8')), b0 = await readFile(bf);
  const one = [mods[0]];
  for (const [why, edit, body, prev] of [
    [/大小不符/, (m) => m, b0.subarray(0, 100)],
    [/整包 sha256/, (m) => { m.bundle.sha256 = '0'.repeat(64); return m; }],
    [/與清單不符/, (m) => { m.files[1].sha256 = '0'.repeat(64); return m; }],
    [/檔數不符/, (m) => { m.files.pop(); return m; }],
    [/HTTP 500/, (m) => { m.files[0].status = 500; return m; }],
    [/抓取時間/, (m) => { m.finishedAt = '2999-01-01T00:00:00Z'; return m; }],
    [/縮水 100/, (m) => m, undefined, { recordCount: 100 }],
  ]) {
    await writeFile(mf, JSON.stringify(edit(structuredClone(m0)))); await writeFile(bf, body ?? b0);
    const rawDir = await mkdtemp(path.join(tmpdir(), 'kho-raw-'));
    await writeFile(path.join(rawDir, 'ntpc-cc.json'), '[{"old":1}]');
    const state = { 'ntpc-cc': { consecutiveFailures: 0, ...prev } };
    assert.equal((await run(good, state, { mods: one, rawDir })).changed, false);
    await run(good, state, { mods: one, rawDir });
    assert.match(state['ntpc-cc'].lastError, why);
    assert.equal(state['ntpc-cc'].consecutiveFailures, 1);
    assert.equal(await readFile(path.join(rawDir, 'ntpc-cc.json'), 'utf-8'), '[{"old":1}]');
  }
  // 沒過的原始檔留 7 天後刪
  await run(good, { 'ntpc-cc': { recordCount: 100 } }, { mods: one, now: new Date(Date.now() + 8 * 86400_000) });
  assert.equal(await exists(bf), false);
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
