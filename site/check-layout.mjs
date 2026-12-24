// site/check-layout.mjs
// 首頁版面檢查腳本（給瀏覽器驅動用的 JS 字串，也可貼進主控台）。至少在 390／768／1440 三種寬度跑，並同時看截圖。
// 空白頁會讓「有沒有溢出」全過，所以一定要求關鍵區塊真的在場。
export const CHECK_LAYOUT = `(() => {
  const de = document.scrollingElement || document.documentElement;
  const vw = de.clientWidth;
  const missing = ['.gh', '.hero h1', '.find form', '.nowbar', '.hot li', '.kind', '.tw a', '.gf'].filter((s) => !document.querySelector(s));
  if ((document.body.innerText || '').trim().length < 200) missing.push('頁面文字太少，可能是空白頁');
  const badLinks = [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')).filter((h) => !h || /undefined|null|NaN/.test(h));
  const brokenImages = [...document.images].filter((i) => i.complete && !i.naturalWidth).map((i) => i.src);
  const wide = [...document.querySelectorAll('body *')].filter((e) => { const b = e.getBoundingClientRect(); return b.width && b.right > vw + 1; }).map((e) => e.className || e.tagName).slice(0, 10);
  const scrollX = de.scrollWidth > vw || wide.length > 0;
  return { viewport: vw + 'x' + window.innerHeight, missing, badLinks, brokenImages, wide, pass: !missing.length && !badLinks.length && !brokenImages.length && !scrollX };
})()`;
