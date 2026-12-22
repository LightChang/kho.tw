// 後來多一個來源，課程的網址不能變。
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClusters, clusterIdOf } from '../transform/cluster.mjs';

const ob = (src, id) => ({ id: `${src}:${id}`, payload: { _source: src, _sourceRecordId: id, title: '太極拳', provider: { nameRaw: '臺北市大安社區大學', kind: 'community-college' },
  term: { raw: '1152', year: 115, season: 'autumn' }, schedule: { slots: [{ weekday: 1, startTime: '19:00' }] } } });

test('排序更前面的來源後來才加入：沿用先登記的網址', async () => {
  const [old] = await buildClusters([ob('taipei-cc', 'a')]);
  const issued = new Map([[old.id, '2026-09-12']]);
  const [both, ...rest] = await buildClusters([ob('taipei-cc', 'a'), ob('moe-cc-courses', '1')], issued);
  assert.equal(rest.length, 0); assert.equal(both.members.length, 2);
  assert.equal(both.id, old.id);
  // 沒有登記紀錄時照舊用字典序最小的
  const [plain] = await buildClusters([ob('taipei-cc', 'a'), ob('moe-cc-courses', '1')]);
  assert.notEqual(plain.id, old.id);
  // 以前就用 root 上線的不回頭改；之後才登記的 root 讓位給更早的
  assert.equal(clusterIdOf('moe-cc-courses:1', ['moe-cc-courses:1', 'taipei-cc:a'], new Map([[old.id, '2026-09-12'], [plain.id, '2026-10-01']])), plain.id);
  assert.equal(clusterIdOf('moe-cc-courses:1', ['moe-cc-courses:1', 'taipei-cc:a'], new Map([[old.id, '2026-09-12'], [plain.id, '2026-12-28']])), old.id);
});
