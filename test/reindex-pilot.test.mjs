// 2026-12-06 補內容後分批開放：只有試點頁解除頁型 noindex，對照組與其他課程／講師／場館頁照舊。
import test from 'node:test';
import assert from 'node:assert/strict';
import { pageTypeGooglebot, REINDEX_PILOT, isPilot } from '../src/lib/data.mjs';

test('試點頁解除頁型 noindex，網址編碼與否都認得', () => {
  for (const list of Object.values(REINDEX_PILOT.pilot)) {
    assert.ok(list.length > 0);
    for (const x of list) {
      assert.equal(pageTypeGooglebot(x.path), undefined, x.path);
      assert.equal(pageTypeGooglebot(new URL(x.url).pathname), undefined, x.url);
      assert.ok(isPilot(x.path.slice(1)));
    }
  }
});

test('對照組與其他頁維持 googlebot noindex,follow', () => {
  for (const list of Object.values(REINDEX_PILOT.control)) {
    for (const x of list) assert.equal(pageTypeGooglebot(x.path), 'noindex,follow', x.path);
  }
  assert.equal(pageTypeGooglebot('/course/不存在的課-x-00000.html'), 'noindex,follow');
  assert.equal(pageTypeGooglebot('/learn/瑜珈.html'), undefined);
});

test('試點與對照不重疊，三種頁型各自只放自己的網址', () => {
  const p = new Set(Object.values(REINDEX_PILOT.pilot).flat().map((x) => x.path));
  for (const x of Object.values(REINDEX_PILOT.control).flat()) assert.ok(!p.has(x.path), x.path);
  for (const kind of ['pilot', 'control']) {
    for (const [t, list] of Object.entries(REINDEX_PILOT[kind])) for (const x of list) assert.ok(x.path.startsWith(`/${t}/`), x.path);
  }
});
