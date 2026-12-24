// src/lib/activity-photos.mjs
// 改版用的活動照片：哪個細項／課名配哪一張。照片是同類活動的示意，不是開課單位的現場，頁尾會寫明並列出處。
// 圖檔在 public/photos/<file>-s.webp（480 寬）、-l.webp（最寬 1120）；出處與授權在 photo-credits.json（與檔案同步維護）。
import credits from './photo-credits.json';

// name：overrides/activities.json 的細項名（「閱讀」是圖書館用，不是細項）。title：從課名認活動，首頁快額滿用。
// 順序有意義：越專門的寫越前面（「瑜珈提斯」先認瑜珈、「曲線雕塑飛輪」認飛輪）。
const RULES = [
  { file: 'reformer', names: ['器械皮拉提斯'], title: /器械皮拉提斯|大器械/ },
  { file: 'spin', names: ['飛輪'], title: /飛輪/ },
  { file: 'yoga', names: ['瑜珈'], title: /瑜[珈伽]/ },
  { file: 'pilates', names: ['皮拉提斯'], title: /皮拉提斯/ },
  { file: 'taichi', names: ['太極拳'], title: /太極/ },
  { file: 'swim', names: ['游泳'], title: /游泳|泳訓|水中|自由式|蛙式/ },
  { file: 'badminton', names: ['羽球'], title: /羽球/ },
  { file: 'tabletennis', names: ['桌球'], title: /桌球/ },
  { file: 'weights', names: ['肌力訓練'], title: /肌力|重訓|壺鈴|TRX|啞鈴|增肌|核心/i },
  { file: 'boxing', names: ['拳擊'], title: /拳擊|拳肌|踢拳/ },
  { file: 'ballroom', names: ['國標舞'], title: /國標|社交舞|拉丁|探戈/ },
  { file: 'zumba', names: [], title: /ZUMBA|尊巴/i },
  { file: 'dance', names: ['有氧運動'], title: /有氧|TABATA/i },
  { file: 'stretch', names: ['伸展', '體態雕塑'], title: /伸展|筋膜|雕塑|塑身/ },
  { file: 'notes', names: ['日語', '英語', '韓語'], title: /[日韓英]語|日文|英文|會話/ },
  { file: 'computer', names: ['AI應用', 'Excel', '程式設計'], title: /AI|電腦|Excel|文書/i },
  { file: 'pottery', names: ['陶藝'], title: /陶/ },
  { file: 'calligraphy', names: ['書法'], title: /書法/ },
  { file: 'ukulele', names: ['烏克麗麗'], title: /烏克麗麗/ },
  { file: 'guitar', names: ['吉他'], title: /吉他/ },
  { file: 'cook', names: ['料理'], title: /料理|烹飪|中餐|西餐|美食/ },
  { file: 'coffee', names: ['咖啡'], title: /咖啡/ },
  { file: 'sewing', names: ['拼布'], title: /拼布|縫紉/ },
  { file: 'oil', names: ['油畫'], title: /油畫|壓克力畫/ },
  { file: 'knit', names: ['編織'], title: /編織|毛線|鉤針/ },
  { file: 'wood', names: ['木工'], title: /木工/ },
  { file: 'library', names: ['閱讀'], title: null },
];
const FILES = new Map(credits.map((c) => [c.file, c]));
const ready = RULES.filter((r) => FILES.has(r.file));

export const creditOf = (p) => FILES.get(p.file);
export const photoSet = (p) => ({
  src: `/photos/${p.file}-l.webp`,
  srcset: `/photos/${p.file}-s.webp 480w, /photos/${p.file}-l.webp ${p.w}w`,
});

/** 一頁一個 picker：同一張照片只給一次，沒有合適的就回 null（版面要能只靠文字站住）。 */
export function photoPicker() {
  const used = new Set();
  const take = (rules) => {
    const r = rules.find((x) => !used.has(x.file));
    if (!r) return null;
    used.add(r.file);
    return FILES.get(r.file);
  };
  return {
    byTitle: (title) => take(ready.filter((r) => r.title?.test(title ?? '')).slice(0, 1)),
    free: (n) => ready.some((r) => r.names.includes(n) && !used.has(r.file)),
    byName: (...names) => take(names.map((n) => ready.find((r) => r.names.includes(n))).filter(Boolean)),
  };
}
