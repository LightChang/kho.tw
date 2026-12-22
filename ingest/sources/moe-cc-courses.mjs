// ingest/sources/moe-cc-courses.mjs
// 教育部「全國社區大學教育資訊網」課程查詢。
// 端點叫 aes，但公開頁不加密（前端 okb_key=""，見 utility/aes_ajax.js），POST 明文 JSON。
// ⚠️ 這是歷史層不是即時層：實測抽樣 30 門 115 春季課，29 門在開課後才建檔，
//    建檔日減開課日中位數 +50 天（見 probe/2026-09-11-sources.md §0）。
//    「現在可報名」要靠縣市聯網，這支負責全國 90 所的覆蓋與歷史。
import { postForm, parseJsonLoose, runAsScript } from './_util.mjs';

const AJAX = 'https://cc.moe.edu.tw/view/public_page/pub_load_ajax.php';
const SYSTEM_GROUP = 'AFTER1101';
// 期別代碼 = 民國年 + 1春 2秋 3暑 4寒。各社大多半開課後才補登，所以要留著上一期一陣子：
// 取「200 天前」與「60 天後」所在的民國年，各抓四期。換年掉舊年份的時間點落在 7 月（期別切換窗口，
// check-health 只警告不擋）。2026-12-22 以前寫死 115 年，116 春永遠抓不到。
export function quartersAt(now = new Date()) {
  const roc = (days) => Number(new Date(now.getTime() + days * 86400_000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Taipei' }).slice(0, 4)) - 1911;
  return [...new Set([roc(-200), roc(60)])].flatMap((y) => [1, 2, 3, 4].map((q) => `${y}${q}`));
}

export const meta = {
  id: 'moe-cc-courses',
  name: '全國社區大學教育資訊網－課程查詢',
  org: '教育部終身教育司',
  homepage: 'https://cc.moe.edu.tw/',
  license: 'UNVERIFIED（站方未標示；robots.txt 為 User-Agent: * / Allow: /）',
  updateFreq: 'UNVERIFIED（各社大自行上傳，實測落後開課日中位數 50 天）',
  format: 'json',
  entity: 'course',
  cadence: { kind: 'course-archive', boostMonths: [3, 4, 9, 10] },
  viaTaiwan: { maxAgeDays: 10 }, // 擋境外 IP（2026-09-14 起），台灣主機每週抓，見 ingest/intake.mjs
  endpoints: [AJAX],
  recordCount: 13011, // 實測 2026-09-13（2026-09-11 首測為 12370，各社大陸續補登）
  verifiedAt: '2026-09-13',
};

async function loadQuarter(quarter) {
  const text = await postForm(AJAX, {
    user_id: '0',
    aoData: '[]',
    json_str_aes: JSON.stringify({
      act_type: 'load_course_list',
      region_id: '-1', school_id: '-1', quarter,
      weekday: '-1', run_status: '-1', price_type: '-1', teach_status: '-1',
      system_group: SYSTEM_GROUP, keyword: '',
      s_echo: 1, i_display_start: 0, i_display_length: 20000,
    }),
  });
  const rows = parseJsonLoose(text);
  // 最後一列是 DataTables 的 {s_echo, i_total_records, ...} 統計列，不是課程
  return Array.isArray(rows) ? rows.filter((r) => r && r.course_id != null) : [];
}

// 社大名錄與期別清單，正規化時要用它補縣市
export async function fetchSchools() {
  const text = await postForm(AJAX, {
    user_id: '0',
    json_str: JSON.stringify({ act_type: 'load_school_quarter_list', system_group: SYSTEM_GROUP }),
  });
  const d = parseJsonLoose(text);
  return Array.isArray(d) ? d[0] : d;
}

export async function fetchRaw() {
  const { school_list = [], region_list = [], quarter_list = [] } = (await fetchSchools()) || {};
  const out = [];
  for (const quarter of quartersAt()) {
    const rows = await loadQuarter(quarter);
    for (const r of rows) out.push({ ...r, _quarter: quarter });
    await new Promise((r) => setTimeout(r, 2000)); // 同網域兩次請求間隔
  }
  // 名錄跟著課程一起存，正規化層不必再打一次
  return [{ _kind: 'meta', school_list, region_list, quarter_list }, ...out];
}

await runAsScript(import.meta.url, meta, fetchRaw);
