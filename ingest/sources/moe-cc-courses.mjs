// ingest/sources/moe-cc-courses.mjs
// 教育部「全國社區大學教育資訊網」課程查詢。
// 端點叫 aes，但公開頁不加密（前端 okb_key=""，見 utility/aes_ajax.js），POST 明文 JSON。
// ⚠️ 這是歷史層不是即時層：實測抽樣 30 門 115 春季課，29 門在開課後才建檔，
//    建檔日減開課日中位數 +50 天（見 probe/2026-09-11-sources.md §0）。
//    「現在可報名」要靠縣市聯網，這支負責全國 90 所的覆蓋與歷史。
import { postForm, parseJsonLoose, pick, runAsScript } from './_util.mjs';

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

function courseRows(text) {
  const rows = parseJsonLoose(text);
  // 最後一列是 DataTables 的 {s_echo, i_total_records, ...} 統計列，不是課程
  return Array.isArray(rows) ? rows.filter((r) => r && r.course_id != null) : [];
}

// 正規化用得到的欄位。原始回應可能帶聯絡資料，台灣代抓的那份只留這些（見 ingest/intake.mjs 檔頭）。
export const COURSE_FIELDS = ['course_id', 'course_name', 'school_id', 'school_name', 'quarter', 'time_cat_id', 'weekday', 'weekday_2',
  'time_begin', 'time_end', 'time_2_begin', 'time_2_end', 'time_info', 'date_begin', 'date_end', 'teach_status', 'address',
  'teacher_name', 'price', 'credit', 'course_url', 'course_tag_id_arr'];

const schoolsOf = (text) => {
  const d = parseJsonLoose(text);
  return Array.isArray(d) ? d[0] : d;
};

// 還沒開放登錄的期別只回幾十 bytes（2026-12-22 實測 116 年四期各 69 bytes），那是「這期還沒有課」，不是壞掉。
// 全部期別合起來變少會由 ingest/intake.mjs 的筆數檢查擋。內容讀不懂又不短的才當成壞投遞。
const EMPTY_BYTES = 500;
function quarterRows(q, text, bytes) {
  try { return courseRows(text); } catch (err) {
    if ((bytes ?? text.length) > EMPTY_BYTES) throw new Error(`期別 ${q} 的回應讀不懂：${err.message}`);
    return [];
  }
}

/** 台灣主機送來的原始回應 → 與 fetchRaw 相同形狀的陣列（欄位只留 COURSE_FIELDS） */
export function parseRaw(files) {
  let schools = null;
  const quarters = [];
  for (const f of files) {
    const form = new URLSearchParams(f.body);
    if (form.has('json_str_aes')) quarters.push([JSON.parse(form.get('json_str_aes')).quarter, f.text, f.bytes]);
    else schools = schoolsOf(f.text);
  }
  if (!schools?.school_list?.length) throw new Error('沒有社大名錄');
  return [
    { _kind: 'meta', school_list: schools.school_list.map((s) => pick(s, ['school_id', 'region_name'])), region_list: [], quarter_list: [] },
    ...quarters.sort(([a], [b]) => a.localeCompare(b)).flatMap(([q, text, bytes]) => quarterRows(q, text, bytes).map((r) => ({ ...pick(r, COURSE_FIELDS), _quarter: q }))),
  ];
}

async function loadQuarter(quarter) {
  return courseRows(await postForm(AJAX, {
    user_id: '0',
    aoData: '[]',
    json_str_aes: JSON.stringify({
      act_type: 'load_course_list',
      region_id: '-1', school_id: '-1', quarter,
      weekday: '-1', run_status: '-1', price_type: '-1', teach_status: '-1',
      system_group: SYSTEM_GROUP, keyword: '',
      s_echo: 1, i_display_start: 0, i_display_length: 20000,
    }),
  }));
}

// 社大名錄與期別清單，正規化時要用它補縣市
export async function fetchSchools() {
  return schoolsOf(await postForm(AJAX, {
    user_id: '0',
    json_str: JSON.stringify({ act_type: 'load_school_quarter_list', system_group: SYSTEM_GROUP }),
  }));
}

export async function fetchRaw() {
  const { school_list = [], region_list = [], quarter_list = [] } = (await fetchSchools()) || {};
  const out = [];
  for (const quarter of quartersAt()) {
    await new Promise((r) => setTimeout(r, 2000)); // 同網域兩次請求間隔
    const rows = await loadQuarter(quarter);
    for (const r of rows) out.push({ ...r, _quarter: quarter });
  }
  // 名錄跟著課程一起存，正規化層不必再打一次
  return [{ _kind: 'meta', school_list, region_list, quarter_list }, ...out];
}

await runAsScript(import.meta.url, meta, fetchRaw);
