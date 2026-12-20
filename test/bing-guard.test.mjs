// Bing 流量保護（2026-12-19）：下架頁轉址（site/redirects.mjs）、Bing 流量頁守門（site/check-bing-pages.mjs）、
// 場館頁型「只擋 Google」的寫法不被改成全引擎 noindex。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planRedirects, redirectHtml, headNoindex, isRedirectPage, relOf } from '../site/redirects.mjs';
import { assessBingPages, robotsNoindex } from '../site/check-bing-pages.mjs';
import { pageTypeGooglebot, NOINDEX_PAGE_TYPES } from '../src/lib/data.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readBingPages, clickedVenueRels, loadBingOpen, writeBingOpenLedger, nextBingOpenLedger, readBingOpenLedger, BING_OPEN_LEDGER } from '../site/bing-open.mjs';

const OK = '<html><head><title>x</title></head><body></body></html>';
const GB = '<html><head><meta name="googlebot" content="noindex,follow"></head></html>';
const RB = '<html><head><meta name="robots" content="noindex,follow"></head></html>';

test('轉址：目標要存在且可收錄；舊網址有真的頁就不蓋；有問題的逐筆指名', () => {
  const files = new Map([['city/新北市.html', OK], ['venue/活的.html', OK], ['course/薄.html', GB], ['old/轉.html', redirectHtml('https://kho.tw/city/x.html')]]);
  const read = (rel) => files.get(rel) ?? null;
  const { write, skipped } = planRedirects([
    { from: '/venue/永和-271be.html', to: '/city/新北市.html' },
    { from: '/venue/%E6%B4%BB%E7%9A%84.html', to: '/city/新北市.html' },
    { from: '/course/a.html', to: '/course/薄.html' },
    { from: '/course/b.html', to: '/沒有.html' },
    { from: '/course/c.html', to: '/old/轉.html' },
    { from: '/old/轉.html', to: '/city/新北市.html' },
    { from: '/venue/永和-271be.html', to: '/city/新北市.html' },
    { from: '/x', to: '/city/新北市.html' },
  ], read);
  assert.deepEqual(write, [{ from: 'venue/永和-271be.html', to: 'city/新北市.html' }, { from: 'old/轉.html', to: 'city/新北市.html' }]);
  assert.deepEqual(skipped.map((s) => s.why), ['舊網址現在有真的頁，不蓋', '目標頁帶 noindex', '目標頁不存在', '目標頁本身是轉址頁', '同一個舊網址重複列了', 'from／to 格式不對（要是站內 .html 路徑）']);
});

test('轉址頁：noindex＋canonical＋meta refresh，看得出是轉址頁', () => {
  const h = redirectHtml('https://kho.tw/city/%E6%96%B0%E5%8C%97%E5%B8%82.html');
  assert.ok(isRedirectPage(h) && headNoindex(h));
  assert.match(h, /<link rel="canonical" href="https:\/\/kho\.tw\/city\/%E6%96%B0%E5%8C%97%E5%B8%82\.html">/);
  assert.match(h, /<meta http-equiv="refresh" content="0;url=https:\/\/kho\.tw\/city\//);
  assert.equal(relOf('/venue/%E6%B4%BB.html'), 'venue/活.html');
});

test('overrides/redirects.json：格式正確、沒有重複的舊網址', () => {
  const list = JSON.parse(readFileSync(new URL('../overrides/redirects.json', import.meta.url), 'utf8')).redirects;
  assert.ok(Array.isArray(list) && list.length > 0);
  const froms = list.map((r) => relOf(r.from));
  assert.equal(new Set(froms).size, froms.length);
  for (const r of list) { assert.match(r.from, /^\/.+\.html$/); assert.match(r.to, /^\/.+\.html$/); assert.match(r.addedAt, /^\d{4}-\d{2}-\d{2}$/); assert.ok(r.reason); }
});

test('場館頁型只擋 Google：googlebot 而不是 robots，Bing 版 sitemap 照列', () => {
  assert.ok(NOINDEX_PAGE_TYPES.includes('venue'));
  assert.equal(pageTypeGooglebot('venue/隨便一個場館-00000.html'), 'noindex,follow');
  const head = readFileSync(new URL('../src/components/Head.astro', import.meta.url), 'utf8');
  assert.match(head, /const googlebot = robots \? undefined : \(pageTypeGooglebot\(Astro\.url\.pathname\)/);
  assert.match(head, /<meta name="googlebot" content=\{googlebot\}/);
  // 場館頁自己只在「薄場館」時才給 robots noindex，不得無條件給
  const venue = readFileSync(new URL('../src/pages/venue/[slug].astro', import.meta.url), 'utf8');
  // 例外：Bing 有點擊的薄場館（bingOpen）不給 robots，改給 googlebot（2026-12-20，site/bing-open.mjs）
  assert.match(venue, /robots=\{noindex && !bingOpen \? 'noindex,follow' : undefined\} googlebot=\{bingOpen \? 'noindex,follow' : undefined\}/);
  // sitemap-bing 用含 googlebot-noindex 頁的完整清單（all），不是濾過的 eligible
  const sm = readFileSync(new URL('../src/lib/sitemap-integration.mjs', import.meta.url), 'utf8');
  assert.match(sm, /groups: all\.map\([\s\S]{0,120}index: 'sitemap-bing\.xml'/);
  assert.match(sm, /filter\(\(p\) => !p\.noindex \|\| p\.bingOpen\)[\s\S]{0,260}bingOpen \? \{ gb: true \}/);
});

test('Bing 流量頁守門：零星只警示，成批（≥5 頁且 ≥3 成）才擋', () => {
  assert.ok(robotsNoindex(RB) && !robotsNoindex(GB) && !robotsNoindex(OK));
  const mk = (n, html) => Array.from({ length: n }, (_, i) => [`venue/v${html === RB ? 'r' : 'g'}${i}.html`, html]);
  const run = (nGood, nBad, extra = []) => {
    const files = new Map([...mk(nGood, GB), ...mk(nBad, RB), ...extra]);
    const pages = [...files.keys()].map((rel) => ({ page: `https://kho.tw/${encodeURI(rel)}`, clicks: 2, impressions: 10 }));
    pages.push({ page: 'https://kho.tw/course/gone.html', clicks: 3, impressions: 9 }, { page: 'https://kho.tw/venue/noclick.html', clicks: 0, impressions: 50 });
    return assessBingPages(pages, (rel) => files.get(rel) ?? null, (rel) => !rel.includes('nositemap'));
  };
  const a = run(18, 2);
  assert.equal(a.venueBlocked.length, 2); assert.equal(a.block, false);
  assert.deepEqual(a.missing.map((x) => x.path), ['/course/gone.html']);
  assert.match(a.venueBlocked[0].reasons[0], /robots noindex/);
  assert.equal(run(4, 16).block, true);   // 頁型被改成全引擎 noindex
  assert.equal(run(1, 4).block, false);   // 不到 5 頁不擋
  const c = run(3, 0, [['venue/nositemap1.html', GB], ['old.html', redirectHtml('https://kho.tw/a.html')]]);
  assert.deepEqual(c.venueBlocked.map((x) => x.reasons[0]), ['不在 sitemap-bing']);
  assert.equal(c.redirected.length, 1);
});

// 2026-12-20 用戶決定：Bing 有實際點擊的薄場館頁只擋 Google，以後自動比照（site/bing-open.mjs）。
// 要防的退化：資料讀不到時 build 壞掉、或把已經開給 Bing 的頁安靜地關回全引擎 noindex。
test('薄場館 × Bing 點擊：近幾份每日檔聯集、點擊 ≥1 的場館頁；壞檔跳過', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'kho-bing-open-'));
  try {
    const dir = path.join(root, 'data', 'seo-daily');
    mkdirSync(dir, { recursive: true });
    const day = (f, pages) => writeFileSync(path.join(dir, f), JSON.stringify({ bingSearch: { pages } }));
    const u = (rel) => `https://kho.tw/${encodeURI(rel)}`;
    day('2026-12-19.json', [{ page: u('venue/育仁路-b0976.html'), clicks: 8, impressions: 24 }, { page: u('venue/沒人點-00001.html'), clicks: 0, impressions: 9 }, { page: u('course/有人點.html'), clicks: 3, impressions: 5 }]);
    day('2026-12-14.json', [{ page: u('venue/上週才有-00002.html'), clicks: 1, impressions: 2 }, { page: u('venue/育仁路-b0976.html'), clicks: 5, impressions: 30 }]);
    writeFileSync(path.join(dir, '2026-12-18.json'), '{壞掉');
    writeFileSync(path.join(dir, '2026-12-17.json'), JSON.stringify({ bingSearch: { error: 'quota' } }));
    const src = readBingPages(dir);
    assert.equal(src.file, '2026-12-19.json');
    assert.deepEqual(src.files, ['2026-12-19.json', '2026-12-14.json']);
    assert.deepEqual(src.pages.find((p) => p.page.includes('b0976')), { page: u('venue/育仁路-b0976.html'), clicks: 8, impressions: 30 });
    assert.deepEqual([...clickedVenueRels(src.pages)].sort(), ['venue/上週才有-00002.html', 'venue/育仁路-b0976.html']);
    const r = loadBingOpen(root, '2026-12-20');
    assert.equal(r.source, 'data'); assert.equal(r.warning, null); assert.ok(r.rels.has('venue/育仁路-b0976.html'));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('薄場館 × Bing 點擊：資料讀不到或太舊就照帳本維持現狀，都沒有就空名單；一律不丟例外、附警示', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'kho-bing-open-'));
  try {
    mkdirSync(path.join(root, 'data'), { recursive: true });
    const none = loadBingOpen(root, '2026-12-20');
    assert.equal(none.source, 'none'); assert.equal(none.rels.size, 0); assert.match(none.warning, /維持全引擎 noindex/);
    const all = new Set(['venue/a.html', 'venue/b.html']);
    assert.deepEqual(writeBingOpenLedger(root, ['venue/b.html', 'venue/a.html'], all, { source: '2026-12-19.json', today: '2026-12-20' }), { added: ['venue/a.html', 'venue/b.html'], removed: [] });
    assert.equal(writeBingOpenLedger(root, ['venue/a.html', 'venue/b.html'], all, { source: '2026-12-20.json', today: '2026-12-21' }), null); // 清單沒變不重寫
    assert.equal(writeBingOpenLedger(root, [], all, { source: '2026-12-21.json', today: '2026-12-22' }), null); // 這次都沒點擊：帳本不縮
    assert.deepEqual(readBingOpenLedger(root), { source: '2026-12-19.json', updatedAt: '2026-12-20', venues: ['venue/a.html', 'venue/b.html'] });
    const led = loadBingOpen(root, '2026-12-20');
    assert.equal(led.source, 'ledger'); assert.deepEqual([...led.rels], ['venue/a.html', 'venue/b.html']); assert.match(led.warning, /照帳本/);
    // 資料停太久（收集壞了）也照帳本，不拿舊資料當現況
    const dir = path.join(root, 'data', 'seo-daily');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, '2026-11-01.json'), JSON.stringify({ bingSearch: { pages: [{ page: 'https://kho.tw/venue/c.html', clicks: 2 }] } }));
    const stale = loadBingOpen(root, '2026-12-20');
    assert.equal(stale.source, 'ledger'); assert.match(stale.warning, /停在 2026-11-01/);
    // 帳本壞掉：當作沒有
    writeFileSync(path.join(root, BING_OPEN_LEDGER), '{壞');
    assert.equal(loadBingOpen(root, '2026-12-20').source, 'none');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('repo 裡的帳本格式正確，守門認得帳本名單：開放名單的頁不得是 robots noindex、要在 sitemap-bing', () => {
  const led = JSON.parse(readFileSync(new URL('../data/bing-open-venues.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(led.venues));
  for (const v of led.venues) assert.match(v, /^venue\/.+\.html$/);
  const files = new Map([['venue/開了.html', GB], ['venue/沒套到.html', RB], ['venue/漏了-nositemap.html', GB], ['venue/點過也在帳本.html', RB]]);
  const pages = [{ page: `https://kho.tw/${encodeURI('venue/點過也在帳本.html')}`, clicks: 2, impressions: 5 }];
  const r = assessBingPages(pages, (rel) => files.get(rel) ?? null, (rel) => !rel.includes('nositemap'),
    ['venue/開了.html', 'venue/沒套到.html', 'venue/漏了-nositemap.html', 'venue/點過也在帳本.html', 'venue/下架了.html']);
  assert.deepEqual(r.venueBlocked.map((x) => x.path), ['/venue/點過也在帳本.html', '/venue/沒套到.html', '/venue/漏了-nositemap.html']);
  assert.match(r.venueBlocked[0].reasons[0], /規則沒套到/);
  assert.match(r.venueBlocked[1].reasons[0], /帳本.*開了就不關.*robots noindex/);
  assert.match(r.venueBlocked[2].reasons[0], /不在 sitemap-bing/);
  assert.equal(r.venueChecked, 1); assert.equal(r.block, false);
});

// 2026-12-20 用戶追加：開了就不關。要防的退化：點擊掉出窗口就把頁關回全引擎 noindex，頁開開關關被 Bing 丟掉。
test('薄場館 × Bing 點擊：開了就不關——帳本只增不減，點擊掉出窗口照樣開；頁沒了或轉址才拿掉', () => {
  const existing = new Set(['venue/舊的還在.html', 'venue/新的.html', 'venue/不薄了.html']);
  const n = nextBingOpenLedger(['venue/舊的還在.html', 'venue/下架了.html', 'venue/不薄了.html'], ['venue/新的.html'], existing);
  assert.deepEqual(n.venues, ['venue/不薄了.html', 'venue/新的.html', 'venue/舊的還在.html'].sort());
  assert.deepEqual(n.added, ['venue/新的.html']);
  assert.deepEqual(n.removed, ['venue/下架了.html']);
  // 建置用的名單＝這次有點擊的 ∪ 帳本：帳本上的頁這次資料裡沒點擊也還在名單裡
  const root = mkdtempSync(path.join(tmpdir(), 'kho-bing-open-'));
  try {
    const dir = path.join(root, 'data', 'seo-daily');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, '2026-12-19.json'), JSON.stringify({ bingSearch: { pages: [{ page: 'https://kho.tw/venue/new.html', clicks: 1 }, { page: 'https://kho.tw/venue/old.html', clicks: 0 }] } }));
    writeBingOpenLedger(root, ['venue/old.html'], new Set(['venue/old.html']), { source: '2026-11-01.json', today: '2026-11-02' });
    const r = loadBingOpen(root, '2026-12-20');
    assert.equal(r.source, 'data');
    assert.deepEqual([...r.rels].sort(), ['venue/new.html', 'venue/old.html']);
    // 下一輪寫回：old 沒點擊但頁還在 → 留；new 加入
    assert.deepEqual(writeBingOpenLedger(root, [...r.rels], new Set(['venue/old.html', 'venue/new.html']), { source: r.file, today: '2026-12-20' }), { added: ['venue/new.html'], removed: [] });
    // old 的頁沒了 → 拿掉
    assert.deepEqual(writeBingOpenLedger(root, ['venue/new.html'], new Set(['venue/new.html']), { source: r.file, today: '2026-12-21' }), { added: [], removed: ['venue/old.html'] });
    assert.deepEqual(readBingOpenLedger(root).venues, ['venue/new.html']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
