// 假的新北社大網與教育部社大網：回應格式照兩支來源檔頭記的實測結構，人名與電話都是編的。
import http from 'node:http';

const td = (k, v) => `<td data-th="${k}">\n  ${v}\n</td>`;
const row = (id, date, title, extra = {}) => `<tr class="x" data-href="index.php?code=list&amp;ids=25&amp;class_id=${id}">${[
  ['開課日期', date], ['課程類別', '<span>社會人文</span>'], ['行政區', '三重區'], ['授課社大', '三重社區大學'], ['課程名稱', title],
  ['授課教師', '王小明'], ['授課星期', '星期三'], ['開課狀況', '招生中'],
].map(([k, v]) => td(k, extra[k] ?? v)).join('')}</tr>`;
const page = (rows) => `<html><body><table>${rows.join('\n')}</table></body></html>`;
const NTPC = {
  1: page([row(105, '2099-03-02', '【3/2開課】A &amp; B 讀書會<br>（六週）'), row(104, '2099-03-01', '電話 0912-345-678 報名的課')]),
  2: page([row(104, '2099-03-01', '電話 0912-345-678 報名的課'), row(103, '2099-02-01', '木工', { 開課狀況: '停課中', 授課教師: '' })]),
  3: page([row(102, '2020-01-01', '舊課'), row(101, '2099-01-01', '日語')]),
  ...Object.fromEntries([...Array(12)].map((_, i) => [4 + i, page([row(90 - i, '2019-01-01', '不該出現：已經過了截止日')])])),
};
const course = (id, q, extra = {}) => ({ course_id: id, course_name: `課程${id}`, school_id: 7, school_name: '測試社區大學', quarter: q, time_cat_id: 12,
  weekday: 0, weekday_2: 3, time_begin: '19:00:00', time_end: '21:00:00', time_2_begin: '09:00:00', time_2_end: '11:00:00', time_info: ' 每週日 ',
  date_begin: '2027-03-01', date_end: '0000-00-00', teach_status: 1, address: '新北市三重區中正路1號', teacher_name: '王小明', price: '1200', credit: '2',
  course_url: 'https://example.org/c', course_tag_id_arr: '3;12;', contact_phone: '02-12345678', contact_name: '李大華', ...extra });
const LIST = { 1151: [course(1, '1151')], 1161: [course(2, '1161', { address: '洽 0987 654 321', price: 0 }), course(3, '1161', { teacher_name: '' })] };
const SCHOOLS = [{ school_list: [{ school_id: 7, school_name: '測試社區大學', region_name: '新北市', contact_email: 'a@example.org' }], region_list: [{ region_id: 1 }], quarter_list: ['1151'] }];

/** 起假伺服器；回 { url, close, hits } */
export async function fakeSources({ breakPage, breakDetail = [] } = {}) {
  const hits = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    for await (const c of req) body += c;
    hits.push([u.pathname, u.search, body]);
    if (u.pathname.endsWith('index.php')) {
      const p = Number(u.searchParams.get('page'));
      if (p === breakPage) { res.writeHead(503); res.end('busy'); return; }
      res.setHeader('content-type', 'text/html; charset=utf-8'); res.end(NTPC[p] ?? page([])); return;
    }
    const f = new URLSearchParams(body);
    const q = JSON.parse(f.get('json_str_aes') ?? f.get('json_str'));
    if (breakDetail.includes(q.course_id)) { res.writeHead(503); res.end('busy'); return; }
    const out = q.act_type === 'load_school_quarter_list' ? SCHOOLS
      : q.act_type === 'load_course_list' ? [...(LIST[q.quarter] ?? []), { s_echo: 1, i_total_records: 9 }]
        : { ...Object.values(LIST).flat().find((c) => c.course_id === q.course_id), internal_course_code: `X${q.course_id}`, course_intro: '"簡介，洽0912345678王老師"' };
    res.end(`﻿${JSON.stringify(out)}`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, hits, close: () => new Promise((r) => server.close(r)) };
}

/** 讓 fetchRaw 打到假伺服器，並把來源之間的等待縮成 0 */
export function redirectFetch(url) {
  const [f, t] = [globalThis.fetch, globalThis.setTimeout];
  globalThis.fetch = (u, o) => { const x = new URL(u); return f(`${url}${x.pathname}${x.search}`, o); };
  globalThis.setTimeout = (fn, ms, ...a) => t(fn, ms <= 2000 ? 0 : ms, ...a);
  return () => { globalThis.fetch = f; globalThis.setTimeout = t; };
}
