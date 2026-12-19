// Bing 流量保護（2026-12-19）：下架頁轉址（site/redirects.mjs）、Bing 流量頁守門（site/check-bing-pages.mjs）、
// 場館頁型「只擋 Google」的寫法不被改成全引擎 noindex。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { planRedirects, redirectHtml, headNoindex, isRedirectPage, relOf } from '../site/redirects.mjs';
import { assessBingPages, robotsNoindex } from '../site/check-bing-pages.mjs';
import { pageTypeGooglebot, NOINDEX_PAGE_TYPES } from '../src/lib/data.mjs';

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
  assert.match(venue, /robots=\{noindex \? 'noindex,follow' : undefined\}/);
  // sitemap-bing 用含 googlebot-noindex 頁的完整清單（all），不是濾過的 eligible
  const sm = readFileSync(new URL('../src/lib/sitemap-integration.mjs', import.meta.url), 'utf8');
  assert.match(sm, /groups: all\.map\([\s\S]{0,120}index: 'sitemap-bing\.xml'/);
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
