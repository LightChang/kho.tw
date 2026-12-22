// 台灣主機代抓：抓取器原封送出、收件驗證、解析結果與改寫前一致、壞投遞沿用上一份、不多開收錄。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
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

test('原始檔 → 解析結果與改寫前一致，收完就刪原始檔', async () => {
  const dir = await runFetcher(IDS);
  const state = {};
  const { rawDir, changed } = await run(dir, state);
  assert.equal(changed, true);
  for (const [i, id] of IDS.entries()) {
    const text = await readFile(path.join(rawDir, `${id}.json`), 'utf-8');
    assert.equal(state[id].lastError, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(norms[i].normalize(JSON.parse(text), { fetchedAt: 'T' }))), EXPECTED[id], id);
    assert.doesNotMatch(text, /contact_|李大華|02-12345678|a@example\.org/, `${id} 不收非公開的聯絡欄位`);
    assert.match(text, /09\d{2}[- ]?\d{3}[- ]?\d{3}/, `${id} 來源公開寫的電話照原樣保留`);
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
  assert.equal(files.length, 13, '夾一筆舊課不停；連續 10 頁都是舊的才停');
  assert.match(files[0].text, /&amp; B 讀書會<br>/);
  for (const k of ['url', 'fetchedAt', 'status', 'sha256', 'bytes', 'method']) assert.ok(files[0][k] !== undefined, k);
  await assert.rejects(runFetcher(['ntpc-cc'], { breakPage: 2 }));
});

test('ntpc-cc 抓滿上限還沒到截止日：列警示，沒抓到的舊課沿用上一份；抓齊後警示消失', async () => {
  const page = (rows) => rows.map(([id, d]) => `<tr data-href="index.php?code=list&amp;ids=25&amp;class_id=${id}"><td data-th="開課日期">${d}</td></tr>`).join('');
  const file = (n, rows) => ({ url: `https://x/?page=${n}`, fetchedAt: '2026-12-22T00:00:00Z', text: page(rows) });
  const prev = [['50', '2026-12-01'], ['40', '2026-09-05'], ['30', '2026-08-01'], ['29', '2026-11-01'], ['20', '2026-06-01']].map(([classId, d]) => ({ classId, 開課日期: d }));
  const cut = mods[0].parseRaw([file(1, [['60', '2027-03-01'], ['45', '2026-06-01']]), file(2, [['40', '2026-09-05']])], prev);
  // 50＝抓得到的編號範圍內不見了，真的下架；30、29＝編號更小、沒抓到；20＝早於截止日
  assert.deepEqual(cut.map((r) => r.classId), ['60', '40', '30', '29']);
  assert.match(cut.partial[0].reason, /翻了 2 頁還沒到 2026-06-25 以前/);
  const old = [...Array(10)].map((_, i) => file(2 + i, [[String(19 - i), '2026-01-01']]));
  const full = mods[0].parseRaw([file(1, [['40', '2026-09-05']]), ...old], prev);
  assert.deepEqual(full.map((r) => r.classId), ['40']); assert.equal(full.partial, undefined);
  // 收件：partial 進 state（保留起始日），抓齊那次清掉
  const rawDir = await mkdtemp(path.join(tmpdir(), 'kho-raw-'));
  const state = { 'ntpc-cc': { recordCount: 5, partial: { since: '2026-12-20T00:00:00.000Z', parts: [] } } };
  process.env.KHO_TEST_NTPC_PAGES = '2';
  try { await run(await runFetcher(['ntpc-cc']), state, { rawDir }); } finally { delete process.env.KHO_TEST_NTPC_PAGES; }
  assert.equal(state['ntpc-cc'].partial.since, '2026-12-20T00:00:00.000Z'); assert.equal(state['ntpc-cc'].partial.parts.length, 1);
  state['ntpc-cc'].lastFetchedAt = null;   // 兩次在同一秒內抓完會被當成收過的
  await run(await runFetcher(['ntpc-cc']), state, { rawDir });
  assert.equal(state['ntpc-cc'].partial, undefined); assert.equal(state['ntpc-cc'].lastError, undefined);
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

test('空的期別不算壞；讀不懂的大回應才算', () => {
  const f = (q, text) => ({ body: new URLSearchParams({ json_str_aes: JSON.stringify({ quarter: q }) }).toString(), text, bytes: Buffer.byteLength(text) });
  const schools = { body: new URLSearchParams({ json_str: '{}' }).toString(), text: '[{"school_list":[{"school_id":7,"region_name":"新北市"}]}]', bytes: 60 };
  const one = f('1152', JSON.stringify([{ course_id: 1, course_name: 'x' }, { s_echo: 1 }]));
  for (const empty of ['[{"s_echo":1,"i_total_records":0,"i_total_display_records":0}]', '{"s_echo":1}', '', 'null', '查無資料']) {
    assert.deepEqual(mods[1].parseRaw([schools, one, f('1161', empty)]).slice(1).map((r) => r.course_id), [1], empty);
  }
  assert.throws(() => mods[1].parseRaw([schools, one, f('1161', `<html>${'x'.repeat(600)}</html>`)]), /1161/);
});

test('容得下 2.6 萬筆明細與 9 MB 的單一回應', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'kho-big-'));
  const tarOf = (files) => gzipSync(Buffer.concat([...files.flatMap(([name, b]) => {
    const h = Buffer.alloc(512); h.write(name); h.write('0000600\0', 100); h.write(`${b.length.toString(8).padStart(11, '0')}\0`, 124); h.write('0', 156); h.write('ustar\0', 257);
    return [h, b, Buffer.alloc((512 - (b.length % 512)) % 512)];
  }), Buffer.alloc(1024)]));
  const put = async (id, files) => {
    const bundle = tarOf(files.map(([n, b]) => [n, b]));
    const hash = (b) => createHash('sha256').update(b).digest('hex');
    await writeFile(path.join(dir, `${id}.tar.gz`), bundle);
    await writeFile(path.join(dir, `${id}.manifest.json`), JSON.stringify({ sourceId: id, finishedAt: new Date().toISOString(), bundle: { bytes: bundle.length, sha256: hash(bundle) },
      files: files.map(([name, b, body]) => ({ name, body, bytes: b.length, sha256: hash(b), status: 200, url: 'x', fetchedAt: 'x' })) }));
  };
  const course = (i) => ({ course_id: i, course_name: `課程${i}`, course_intro: '簡介'.repeat(200), school_id: 7 });
  await put('moe-cc-detail', [...Array(25855)].map((_, i) => [`${i + 1}.bin`, Buffer.from(JSON.stringify(course(i + 1))), 'x']));
  const list = Buffer.from(JSON.stringify([...Array(7000)].map((_, i) => course(i + 1))));
  assert.ok(list.length > 8.6e6);
  await put('moe-cc-courses', [['schools.bin', Buffer.from('[{"school_list":[{"school_id":7,"region_name":"新北市"}]}]'), 'json_str=%7B%7D'],
    ['quarter-1152.bin', list, new URLSearchParams({ json_str_aes: '{"quarter":"1152"}' }).toString()]]);
  const state = { 'moe-cc-detail': { recordCount: 13010 }, 'moe-cc-courses': { recordCount: 13011 } };
  const { changed } = await run(dir, state);
  assert.equal(changed, true);
  assert.equal(state['moe-cc-detail'].recordCount, 25855); assert.equal(state['moe-cc-courses'].recordCount, 7001);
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
