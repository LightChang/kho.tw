// src/lib/sitemap-integration.mjs
// Astro 建置完成後產出 sitemap index、分檔 sitemap 與 robots.txt。
//
// 不用 @astrojs/sitemap：它給不了本站要的三件事——依資料日期的 lastmod、依報名狀態的
// priority／changefreq、以及 pages／courses／venues／teachers 分組分檔（理由見 site/sitemap.mjs）。
// XML 本身仍由 site/sitemap.mjs 的 writeSitemaps() 產生，site/check-sitemap.mjs 照舊驗。
//
// 條目由資料推出來，再逐一確認檔案真的在 dist/ 裡：KHO_LIMIT 開發模式只產部分課程頁，
// 不這樣過濾的話 sitemap 會收到指向不存在檔案的網址。
import { existsSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getData, learnRel, ccRel, certRel, programRel, freeRel, seniorRel, seniorDistrictRel, venueActRel, hasEnded, isBingHeld, isNoindex, pageTypeGooglebot } from './data.mjs';
import { SITE_URL } from '../../site/jsonld.mjs';
import { writeSitemaps, courseHint, maxDate, isSitemapExcluded } from '../../site/sitemap.mjs';
import { readLedger, writeLedger, readCap, applyReleaseCap } from '../../site/sitemap-release.mjs';
import { todayTaipei } from '../../transform/_date.mjs';
import { writeBingOpenLedger } from '../../site/bing-open.mjs';
import { writeLedger as writeBatchLedger } from '../../site/bing-batch.mjs';

// 每日新網址上限（2026-12-04 起，規則見 site/sitemap-release.mjs，上限值與理由在 overrides/sitemap-release.json）
// 與 data.mjs 一致用 cwd：astro.config 載入時會被打包，import.meta.url 不一定指回原檔位置
const ROOT = process.cwd();
const LEDGER_FILE = path.join(ROOT, 'data', 'sitemap-released.json');
const CAP_FILE = path.join(ROOT, 'overrides', 'sitemap-release.json');
const LEDGER_NOTE = '每個網址第一次進 sitemap 的臺北日期（seed＝2026-12-04 建帳時已在線上 sitemap）。'
  + '由 ops/run-host.sh 的正式建置寫回，人工不要改；規則見 site/sitemap-release.mjs。';

// lastmod 用資料實際的更新日期，不用 build 當下的時間（理由見 site/sitemap.mjs）。
// 彙整頁取它收錄的課程的最大值。
// 2026-09-27 起取「內容真正變更」的日子（data/observation 的 lastChangedAt），不是最後確認日——
// 後者每輪抓取都刷新，會讓全站天天標今天。規則見 site/sitemap.mjs 的 courseChangedAt()。
//
// gb: true 的條目是「只對 Google noindex」的頁（2026-12-07 用戶決定，<meta name="googlebot">）：
// 不進主 sitemap（給 Google），只進 sitemap-bing.xml。robots noindex 的頁（課上完滿一年、薄場館）兩份都不進；
// Bing 有點擊的薄場館（bingOpen）例外，比照 gb。
function entries(d) {
  const courseLastmod = (c) => d.changedAt.get(c.id);
  const listLastmod = (list) => maxDate(list.map(courseLastmod));
  const allLastmod = listLastmod(d.courses);
  const pages = [
    { rel: 'index.html', lastmod: allLastmod, changefreq: 'daily', priority: '1.0' },
    { rel: 'open.html', lastmod: listLastmod(d.openCourses), changefreq: 'daily', priority: '0.9' },
    { rel: 'types.html', lastmod: listLastmod(d.courses), changefreq: 'weekly', priority: '0.7' },
    ...d.types.map((k) => ({ rel: `type/${k.kind}.html`, lastmod: listLastmod(k.list), changefreq: 'weekly', priority: '0.7' })),
    { rel: 'topics.html', lastmod: listLastmod(d.courses), changefreq: 'weekly', priority: '0.8' },
    ...d.topics.map((t) => ({ rel: `topic/${t.name}.html`, lastmod: listLastmod(t.list), changefreq: 'weekly', priority: '0.7' })),
    { rel: 'cities.html', lastmod: listLastmod(d.courses), changefreq: 'weekly', priority: '0.7' },
    ...d.cities.map((c) => ({ rel: `city/${c.name}.html`, lastmod: listLastmod(c.list), changefreq: 'weekly', priority: '0.7' })),
    { rel: 'map.html', lastmod: allLastmod, changefreq: 'weekly', priority: '0.8' },
    { rel: 'teachers.html', lastmod: listLastmod(d.courses), changefreq: 'weekly', priority: '0.6' },
    { rel: 'search.html', lastmod: allLastmod, changefreq: 'monthly', priority: '0.6' },
    // 細項（皮拉提斯、水電…）與證照班：全國、縣市、行政區三層，門檻見 data.mjs 的 FACET_MIN
    { rel: 'learn.html', lastmod: listLastmod(d.courses), changefreq: 'weekly', priority: '0.8' },
    ...d.learn.flatMap((l) => [
      { rel: learnRel(l.activity.name), lastmod: listLastmod(l.list), changefreq: 'weekly', priority: '0.7' },
      // 行政區頁 noindex 的不進主 sitemap（2026-12-06 收錄門檻，見 data.mjs 的 FACET_MIN.districtIndex），只進 Bing 版
      ...[...l.cities, ...l.districts].map((x) => ({
        rel: learnRel(l.activity.name, x.area), lastmod: listLastmod(x.list), changefreq: 'weekly', priority: '0.6',
        ...(x.noindex ? { gb: true } : {}),
      })),
    ]),
    // 社大 × 縣市（2026-12-05）
    ...d.ccCities.map((x) => ({ rel: ccRel(x.city), lastmod: listLastmod(x.list), changefreq: 'weekly', priority: '0.7' })),
    { rel: certRel(), lastmod: listLastmod(d.cert.list), changefreq: 'weekly', priority: '0.7' },
    ...d.cert.cities.map((x) => ({ rel: certRel(x.city), lastmod: listLastmod(x.list), changefreq: 'weekly', priority: '0.6' })),
    // 需求專題（2026-09-28）：職訓方案、免費課、銀髮課；報名狀態每天在變，給 daily
    ...d.programs.flatMap((p) => [
      { rel: programRel(p.key), lastmod: listLastmod(p.list), changefreq: 'daily', priority: '0.8' },
      ...p.cities.map((x) => ({ rel: programRel(p.key, x.city), lastmod: listLastmod(x.list), changefreq: 'daily', priority: '0.7' })),
    ]),
    ...[[d.free, freeRel], [d.senior, seniorRel]].flatMap(([h, rel]) => [
      { rel: rel(), lastmod: listLastmod(h.list), changefreq: 'daily', priority: '0.8' },
      ...h.cities.map((x) => ({ rel: rel(x.city), lastmod: listLastmod(x.list), changefreq: 'daily', priority: '0.7' })),
    ]),
    // 銀髮 × 行政區（/senior/<縣市>/<行政區>）2026-10-27 起 noindex、不進主 sitemap（用戶拍板，見 data.mjs 的 PAUSED_ROBOTS），只進 Bing 版
    ...d.senior.districts.map((x) => ({
      rel: seniorDistrictRel(x.city, x.district), lastmod: listLastmod(x.list), changefreq: 'weekly', priority: '0.5', gb: true,
    })),
  ];
  // 停開與已截止的課仍然收錄，只是 priority 低、changefreq 長（見 site/sitemap.mjs）。
  // 上課已經結束的課比照「已截止」：來源常把狀態留在「狀態未知」或「開課中」，
  // 照報名狀態給會讓一萬多頁過期課拿到 0.5–0.6、每週回抓，跟招生中的課搶抓取預算。
  // 報名狀態本身不動（頁面照來源寫），這裡只調給搜尋引擎的提示。
  // 結束滿一年的課程頁是 noindex，不進 sitemap（site/check-sitemap.mjs 會驗兩邊一致）
  const courses = d.courses.filter((c) => !isNoindex(c)).map((c) => ({
    rel: `course/${c.slug}.html`, lastmod: courseLastmod(c),
    ...courseHint(hasEnded(c) && c.enrollment?.status !== 'cancelled' ? 'closed' : c.enrollment?.status),
  }));
  // 薄場館頁（≤2 門課且全部已結束）是 noindex，不進 sitemap（規則見 data.mjs 的 isThinVenue）
  // 例外：Bing 有點擊的薄場館（bingOpen，2026-12-20，規則見 site/bing-open.mjs）只擋 Google，標 gb 進 Bing 版
  const venues = d.venuePages.filter((p) => !p.noindex || p.bingOpen).map(({ venue, list, bingOpen }) => ({
    rel: `venue/${venue.slug}.html`, lastmod: listLastmod(list), changefreq: 'weekly', priority: '0.5',
    ...(bingOpen ? { gb: true } : {}),
  }));
  const teachers = d.teachers.map(({ teacher, list }) => ({
    rel: `teacher/${teacher.slug}.html`, lastmod: listLastmod(list), changefreq: 'weekly', priority: '0.5',
  }));
  // 場館 × 細項（/at/，2026-10-02 新增）：2026-10-27 起 noindex、不進主 sitemap（用戶拍板，見 data.mjs 的 PAUSED_ROBOTS），只進 Bing 版
  const at = d.venueActs.map((x) => ({
    rel: venueActRel(x.venue.slug, x.activity.name), lastmod: listLastmod(x.list), changefreq: 'weekly', priority: '0.4', gb: true,
  }));
  // 整型 noindex 的頁型（課程／講師／場館，試點除外）也是只對 Google，標 gb
  for (const e of [...pages, ...courses, ...venues, ...teachers]) if (pageTypeGooglebot(e.rel)) e.gb = true;
  return { pages, courses, venues, teachers, at };
}

export default function khoSitemap() {
  return {
    name: 'kho-sitemap',
    hooks: {
      'astro:build:done': async ({ dir, logger }) => {
        const dist = fileURLToPath(dir);
        // public/ 會整包複製進 dist/，但 home.json 是 emit 給建置用的中間檔、不是給讀者的
        await rm(path.join(dist, 'home.json'), { force: true });
        // 排除頁型不進 sitemap，清單見 site/sitemap.mjs 的 SITEMAP_EXCLUDED_DIRS（2026-10-02 起為空；講師頁 2026-10-27 用戶確認留在 sitemap）
        // 薄場館的 Bing 開放名單（site/bing-open.mjs）：正式建置且讀得到 Bing 資料時寫回帳本，之後資料讀不到就照它維持現狀
        const d = getData();
        const opened = d.venuePages.filter((p) => p.bingOpen).map((p) => `venue/${p.venue.slug}.html`);
        logger.info(`bing-open：薄場館 ${d.venuePages.filter((p) => p.noindex).length} 頁，其中 Bing 有過點擊、只擋 Google 的 ${opened.length} 頁（依據：${d.bingOpen.source === 'data' ? d.bingOpen.file : d.bingOpen.source === 'ledger' ? '帳本，Bing 資料讀不到' : '無資料'}）`);
        // 帳本只增不減（開了就不關）；頁本身沒了（不再產生或已是轉址頁）才拿掉。兩邊資料都沒有（none）時不動帳本。
        if (process.env.KHO_SITEMAP_LEDGER === 'write' && d.bingOpen.source !== 'none') {
          const isRealPage = (rel) => { const f = path.join(dist, rel); return existsSync(f) && !readFileSync(f, 'utf8').includes('data-kho-redirect'); };
          const existing = new Set(d.venuePages.map((p) => `venue/${p.venue.slug}.html`).filter(isRealPage));
          const w = writeBingOpenLedger(ROOT, opened, existing, { source: d.bingOpen.source === 'data' ? d.bingOpen.file : undefined, today: todayTaipei() });
          if (w) logger.info(`bing-open：帳本 data/bing-open-venues.json 已更新（新增 ${w.added.length}、頁已不在而移除 ${w.removed.length}${w.removed.length ? `：${w.removed.join('、')}` : ''}）`);
        }
        // 大量新課分批給 Bing：暫緩中的頁兩份 sitemap 都不進（site/bing-batch.mjs）；帳本只在正式建置寫
        const { info } = d.batch;
        logger.info(`bing-batch：平常的新課近 14 天放 ${info.normalUsed}／${info.normalCap}；排隊的這次放 ${info.released}（每批 ${info.size}），暫緩 ${info.held} 門課＋${info.heldOthers} 個相關頁：${info.why}`);
        if (process.env.KHO_SITEMAP_LEDGER === 'write') writeBatchLedger(ROOT, d.batch.ledger, d.batchPrev);
        const all = Object.entries(entries(d)).map(([name, list]) => ({
          name,
          entries: list.filter((e) => !isSitemapExcluded(e.rel) && !isBingHeld(e.rel) && existsSync(path.join(dist, e.rel))),
        }));
        // 主 sitemap（給 Google）：googlebot noindex 的頁（gb）不進，判準與 Head.astro 同一個
        const eligible = all.map((g) => ({ ...g, entries: g.entries.filter((e) => !e.gb) }));
        const ledger = readLedger(LEDGER_FILE);
        const { groups, released, added, held } = applyReleaseCap(eligible, {
          released: ledger, today: todayTaipei(), cap: readCap(CAP_FILE),
        });
        if (process.env.KHO_SITEMAP_LEDGER === 'write' && (ledger === null || added.length)) {
          writeLedger(LEDGER_FILE, released, LEDGER_NOTE);
        }
        // 收錄試點頁（主 sitemap 裡的課程／講師／場館頁，其餘同頁型都是 gb、不在這份）：頁面在放行那天多了試點區塊、
        // 拿掉 noindex，那天就是內容變更日。資料日期比放行日舊的，lastmod 取放行日。
        // 2026-12-20 實測：60 頁試點有 33 頁 lastmod 停在 9～11 月（早於 Google 上次抓取），兩週內沒有任何一頁被重抓。
        const PILOT_GROUPS = new Set(['courses', 'venues', 'teachers']);
        const main = groups.map((g) => (PILOT_GROUPS.has(g.name)
          ? { ...g, entries: g.entries.map((e) => ({ ...e, lastmod: maxDate([e.lastmod, released.get(e.rel)]) })) }
          : g));
        const sitemap = await writeSitemaps({ dist, siteUrl: SITE_URL, groups: main });
        // Bing 版（2026-12-07）：主 sitemap 的全部可收錄頁＋googlebot noindex 的頁，不受每日上限，不寫進 robots.txt，
        // 靠 Bing Webmaster API 提交（seo-ops bin/bing-webmaster.mjs --submit-sitemap）。
        const bing = await writeSitemaps({
          dist, siteUrl: SITE_URL, groups: all.map(({ name, entries: list }) => ({ name, entries: list.map(({ gb, ...e }) => e) })),
          index: 'sitemap-bing.xml', prefix: 'sitemap-bing', robotsTxt: false,
        });
        const counts = groups.map((g) => `${g.name} ${g.entries.length}`).join('、');
        logger.info(`sitemap：${sitemap.total} 個 URL（${counts}），分 ${sitemap.files.length} 檔 ＋ robots.txt`);
        logger.info(`sitemap-bing：${bing.total} 個 URL，分 ${bing.files.length} 檔（不受每日上限）`);
        logger.info(`sitemap 新網址：這次放 ${added.length} 個、延後 ${held.length} 個${ledger === null ? '（帳本不存在，不設限）' : ''}`
          + `${process.env.KHO_SITEMAP_LEDGER === 'write' ? '' : '（帳本唯讀）'}`);
      },
    },
  };
}
