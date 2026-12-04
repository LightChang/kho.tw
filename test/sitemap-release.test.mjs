// sitemap 每日新網址上限（site/sitemap-release.mjs）。
// 釘三件事：已釋出的網址永遠留著、新網址每天最多 cap 個（同一天多次建置合計）、沒帳本時不設限。
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyReleaseCap } from '../site/sitemap-release.mjs';

const g = (...rels) => [{ name: 'pages', entries: rels.map((r) => (typeof r === 'string' ? { rel: r, priority: '0.6' } : r)) }];
const rels = (groups) => groups.flatMap((x) => x.entries.map((e) => e.rel));

test('已釋出的網址全部留著，新網址只放 cap 個，priority 高的先', () => {
  const released = new Map([['a.html', 'seed'], ['b.html', '2026-12-01']]);
  const r = applyReleaseCap(g('a.html', 'b.html', 'n1.html', 'n2.html', { rel: 'n3.html', priority: '0.9' }),
    { released, today: '2026-12-04', cap: 2 });
  assert.deepEqual(rels(r.groups), ['a.html', 'b.html', 'n1.html', 'n3.html']);
  assert.deepEqual(r.added, ['n3.html', 'n1.html']);
  assert.deepEqual(r.held, ['n2.html']);
  assert.equal(r.released.get('n3.html'), '2026-12-04');
  assert.ok(!r.released.has('n2.html'));
});

test('同一天第二次建置：今天已放的算進額度，不會再多放', () => {
  const released = new Map([['a.html', 'seed'], ['n1.html', '2026-12-04'], ['n3.html', '2026-12-04']]);
  const r = applyReleaseCap(g('a.html', 'n1.html', 'n2.html', 'n3.html'), { released, today: '2026-12-04', cap: 2 });
  assert.deepEqual(r.added, []);
  assert.deepEqual(r.held, ['n2.html']);
  const next = applyReleaseCap(g('a.html', 'n1.html', 'n2.html', 'n3.html'), { released, today: '2026-12-05', cap: 2 });
  assert.deepEqual(next.added, ['n2.html']);
});

test('頁面消失就不在 sitemap；之後回來因為帳本有它，直接放回、不佔額度', () => {
  const released = new Map([['a.html', 'seed'], ['gone.html', 'seed']]);
  assert.deepEqual(rels(applyReleaseCap(g('a.html'), { released, today: '2026-12-04', cap: 0 }).groups), ['a.html']);
  assert.deepEqual(rels(applyReleaseCap(g('a.html', 'gone.html'), { released, today: '2026-12-04', cap: 0 }).groups), ['a.html', 'gone.html']);
});

test('沒有帳本：不設限，全部放行並記成今天', () => {
  const r = applyReleaseCap(g('a.html', 'b.html', 'c.html'), { released: null, today: '2026-12-04', cap: 1 });
  assert.deepEqual(rels(r.groups), ['a.html', 'b.html', 'c.html']);
  assert.equal(r.held.length, 0);
  assert.equal(r.released.size, 3);
});

test('上限設定檔：值存在且是保守的非負整數', async () => {
  const { readCap } = await import('../site/sitemap-release.mjs');
  const cap = readCap(new URL('../overrides/sitemap-release.json', import.meta.url));
  assert.ok(Number.isInteger(cap) && cap >= 0 && cap <= 42, `cap=${cap}：7 天合計要低於 seo-ops 6e 擴頁警報的 300`);
});
