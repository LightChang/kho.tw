// ingest/intake.mjs
// 收台灣主機（tw8）代抓的原始回應。來源擋境外 IP 的，meta 標 viaTaiwan，這台不自己抓；
// scheduler 每小時看一次收件匣有沒有新的一組（ops/fetch-taiwan.py 送來，清單最後到）：
//   <id>.tar.gz　每個檔＝一次 HTTP 回應的原始 body　／　<id>.manifest.json　網址、抓取時間、狀態、大小、sha256
//
// 台灣端不解析，解析在這裡：來源模組的 parseRaw(files) 產出與 fetchRaw 同形狀的陣列，再寫進 ingest/raw/。
// 先驗整包（大小、sha256、時間）再驗每一個檔（清單與內容一一對上、HTTP 200、大小、sha256），最後驗筆數
// （不得低於上一份的一半）。任何一項不過：raw 不動＝沿用上一份，原因寫進 schedule-state 的 lastError，
// 其他來源與整站建置不受影響。太久沒有新的由主機每日巡檢看 lastFetchedAt／maxAgeDays。
//
// 原始檔只存在私有收件匣（目錄 700），收成功就刪、沒過的留 KEEP_BAD_DAYS 天供查錯後刪。parseRaw 只留正規化用得到的公開欄位
// （接口裡沒有公開顯示的聯絡欄位不收）；欄位內容照來源原樣，課程簡介裡老師留的電話對報名者有用，不刪（用戶 2026-12-22）。
// ingest/raw/ 不進版控，進公開 repo 的只有 data/observation 的正規化結果。
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

export const INTAKE_DIR = process.env.KHO_INTAKE_DIR ?? '/root/.config/kho/intake/inbox';
const RAW_DIR = path.resolve(import.meta.dirname, 'raw');
const MIN_RATIO = 0.5;              // 同 transform/check-health.mjs 的 DROP_LIMIT：再低會擋住整站
const FUTURE_MS = 10 * 60_000;      // 兩台時鐘的容許誤差
const MAX_UNPACKED = 1024 ** 3;     // 解壓上限，防壓縮炸彈
const KEEP_BAD_DAYS = 7;
const sha = (b) => createHash('sha256').update(b).digest('hex');

/** 讀 ustar：只收一般檔案，全程在記憶體，不往磁碟解（檔名怪也不會寫到別處）。 */
export function untar(buf) {
  const out = new Map();
  for (let p = 0; p + 512 <= buf.length;) {
    const h = buf.subarray(p, p + 512);
    if (h.every((x) => x === 0)) break;
    const name = h.subarray(0, 100).toString('utf-8').replace(/\0.*$/s, '');
    const size = parseInt(h.subarray(124, 136).toString('latin1').replace(/[\0 ]+$/, ''), 8);
    if (!Number.isFinite(size) || p + 512 + size > buf.length) throw new Error('tar 結構不對');
    const type = String.fromCharCode(h[156] || 48);
    if (type !== '0') throw new Error(`tar 裡有非一般檔案：${name}`);
    out.set(name, buf.subarray(p + 512, p + 512 + size));
    p += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** 驗清單與包，回傳每個回應（含解碼後的 text）。不過就丟錯。 */
export function openDelivery({ id, manifest, bundle, now = new Date() }) {
  const m = manifest;
  if (m?.sourceId !== id || !Array.isArray(m.files) || !m.files.length) throw new Error('清單缺欄位或來源不符');
  const at = Date.parse(m.finishedAt);
  if (!Number.isFinite(at) || at > now.getTime() + FUTURE_MS) throw new Error(`抓取時間不對：${m.finishedAt}`);
  if (!bundle || bundle.length !== Number(m.bundle?.bytes)) throw new Error(`大小不符（清單 ${m.bundle?.bytes}、實際 ${bundle?.length ?? 0}）`);
  if (sha(bundle) !== m.bundle.sha256) throw new Error('整包 sha256 不符');
  const files = untar(gunzipSync(bundle, { maxOutputLength: MAX_UNPACKED }));
  if (files.size !== m.files.length) throw new Error(`檔數不符（清單 ${m.files.length}、實際 ${files.size}）`);
  return m.files.map((f) => {
    const b = files.get(f.name);
    if (!b || b.length !== f.bytes || sha(b) !== f.sha256) throw new Error(`${f.name} 與清單不符`);
    if (f.status !== 200) throw new Error(`${f.name} 是 HTTP ${f.status}`);
    return { ...f, text: b.toString('utf-8') };
  });
}

/** 收全部 viaTaiwan 來源的投遞，更新 state。回傳有沒有來源變動。 */
export async function importIntake({ mods, state, now = new Date(), dir = INTAKE_DIR, rawDir = RAW_DIR, log = (s) => process.stderr.write(`${s}\n`) }) {
  let anyChanged = false;
  for (const mod of mods.filter((m) => m.meta.viaTaiwan)) {
    const { id, name, cadence, viaTaiwan } = mod.meta;
    const prev = state[id] ?? {};
    const base = { ...prev, name, kind: cadence?.kind, viaTaiwan: true, maxAgeDays: viaTaiwan.maxAgeDays, nextDueAt: null };
    state[id] = base;
    const paths = [path.join(dir, `${id}.manifest.json`), path.join(dir, `${id}.tar.gz`)];
    const text = await readFile(paths[0], 'utf-8').catch(() => null);
    if (text === null) continue;
    let manifest = null;
    try {
      try { manifest = JSON.parse(text); } catch { throw new Error('清單不是合法 JSON'); }
      if (prev.lastFetchedAt && Date.parse(manifest.finishedAt) <= Date.parse(prev.lastFetchedAt)) {
        await Promise.all(paths.map((p) => rm(p, { force: true })));   // 收過的或更舊的
        continue;
      }
      const files = openDelivery({ id, manifest, bundle: await readFile(paths[1]).catch(() => null), now });
      const last = JSON.parse(await readFile(path.join(rawDir, `${id}.json`), 'utf-8').catch(() => '[]'));
      const rows = mod.parseRaw(files, last);
      const parts = rows.partial ?? [];   // 有一段沒抓到、沿用上一份
      if (!rows.length) throw new Error('解析出 0 筆');
      if (prev.recordCount && rows.length < prev.recordCount * MIN_RATIO) throw new Error(`筆數異常縮水 ${prev.recordCount} → ${rows.length}`);
      const contentHash = sha(JSON.stringify(rows));
      const changed = contentHash !== prev.contentHash;
      await mkdir(rawDir, { recursive: true });
      await writeFile(path.join(rawDir, `${id}.json`), JSON.stringify(rows, null, 2), 'utf-8');
      const { lastError, rejectedAt, partial, ...keep } = base;
      const fetchedAt = new Date(manifest.finishedAt).toISOString();
      state[id] = { ...keep, lastFetchedAt: fetchedAt, lastChangedAt: changed ? fetchedAt : (prev.lastChangedAt ?? null),
        recordCount: rows.length, contentHash, unchangedRuns: changed ? 0 : (prev.unchangedRuns ?? 0) + 1, consecutiveFailures: 0,
        ...(parts.length ? { partial: { since: partial?.since ?? fetchedAt, parts } } : {}) };
      await Promise.all(paths.map((p) => rm(p, { force: true })));
      log(`[${id}] 收台灣投遞：${files.length} 個回應 → ${rows.length} 筆（${manifest.finishedAt}）${changed ? '有變動' : '無變動'}`);
      anyChanged ||= changed;
    } catch (err) {
      // 同一份壞投遞每小時都會看到，只算一次失敗
      const key = sha(text).slice(0, 16);
      state[id] = { ...base, lastError: `台灣投遞不收：${err.message}`, rejectedAt: key,
        consecutiveFailures: (prev.consecutiveFailures ?? 0) + (prev.rejectedAt === key ? 0 : 1) };
      log(`[${id}] 台灣投遞不收：${err.message}；沿用上一份`);
      const s = await stat(paths[0]).catch(() => null);
      if (s && now - s.mtime > KEEP_BAD_DAYS * 86400_000) await Promise.all(paths.map((p) => rm(p, { force: true })));
    }
  }
  return anyChanged;
}
