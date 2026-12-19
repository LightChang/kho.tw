import { defineConfig } from 'astro/config';
import khoSitemap from './src/lib/sitemap-integration.mjs';
import { SITE_URL } from './site/jsonld.mjs';
import { fileURLToPath } from 'node:url';
import { writeRedirects } from './site/redirects.mjs';

// 下架後還有搜尋流量的舊網址：建置完成後在 dist 產生轉址頁（清單 overrides/redirects.json，規則見 site/redirects.mjs）。
// 有問題的單筆只跳過並指名，不讓 build 失敗。
const khoRedirects = () => ({
  name: 'kho-redirects',
  hooks: {
    'astro:build:done': ({ dir, logger }) => {
      try {
        const { written, skipped } = writeRedirects({ dist: fileURLToPath(dir), siteUrl: SITE_URL });
        logger.info(`轉址頁：產生 ${written.length} 個`);
        for (const s of skipped) logger.warn(`轉址頁跳過 /${s.from} → /${s.to}：${s.why}`);
      } catch (e) { logger.warn(`轉址頁沒產生（不擋 build）：${e.message}`); }
    },
  },
});

export default defineConfig({
  // canonical、sitemap 與 JSON-LD 全站都吃這個值，由 KHO_SITE_URL 覆寫（見 site/jsonld.mjs）
  site: SITE_URL,
  // 網址維持 /course/<slug>.html：slug 登記簿（data/slugs.ndjson）保證網址穩定，
  // 已經進 sitemap 與搜尋引擎的網址不能因為換框架而變成 /course/<slug>/。
  build: { format: 'file', inlineStylesheets: 'never' },
  trailingSlash: 'ignore',
  integrations: [khoSitemap(), khoRedirects()],
  vite: {
    build: { chunkSizeWarningLimit: 2000 },
  },
});
