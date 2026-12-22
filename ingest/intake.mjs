// ingest/intake.mjs
// 收台灣主機（tw8）代抓的 raw。來源擋境外 IP 的，meta 標 viaTaiwan，這台不自己抓，
// scheduler 每小時看一次有沒有新的投遞（ops/fetch-taiwan.sh 送來，三檔一組，meta 最後到）：
//   <id>.json　<id>.json.sha256　<id>.json.meta.json { sourceId, fetchedAt, recordCount, bytes }
//
// 驗過才寫進 ingest/raw/：大小、sha256、是陣列、筆數一致、抓取時間比現有的新且不在未來、
// 筆數沒有掉到上一份的 minRatio 以下。不過的只記在那支來源的 lastError，raw 不動——
// 等於沿用上一份好資料，其他來源與整站建置不受影響（check-health 看不到壞資料，不會擋整條）。
// 太久沒有新投遞由主機每日巡檢看 schedule-state 的 lastFetchedAt／maxAgeDays。
//
// 投遞位置借用 seh.tw 既有的 write-only inbox（同一台 tw8、同一把限定目錄的金鑰），放在子目錄 kho/；
// seh 的 ops/import-inbox.mjs 只認根目錄的檔，不會碰到。要改位置設 KHO_INTAKE_DIR。
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export const INTAKE_DIR = process.env.KHO_INTAKE_DIR ?? '/root/.config/seh-tw/intake/inbox/kho';
const RAW_DIR = path.resolve(import.meta.dirname, 'raw');
const MIN_RATIO = 0.5;            // 同 transform/check-health.mjs 的 DROP_LIMIT：再低會擋住整站
const FUTURE_MS = 10 * 60_000;    // 兩台時鐘的容許誤差

const text = (p) => readFile(p, 'utf-8').catch(() => null);

/** 純函式：驗一組投遞。回 { ok, rows } 或 { ok: false, reason }；不是新的回 { ok: false, stale: true }。 */
export function checkDelivery({ id, meta, sha, body, prev = {}, now = new Date() }) {
  const bad = (reason) => ({ ok: false, reason });
  const at = Date.parse(meta?.fetchedAt);
  if (meta?.sourceId !== id || !Number.isFinite(at)) return bad('meta 缺欄位或來源不符');
  if (prev.lastFetchedAt && at <= Date.parse(prev.lastFetchedAt)) return { ok: false, stale: true };
  if (at > now.getTime() + FUTURE_MS) return bad(`抓取時間在未來：${meta.fetchedAt}`);
  if (!body || body.length !== Number(meta.bytes)) return bad(`大小不符（meta ${meta.bytes}、實際 ${body?.length ?? 0}）`);
  if (createHash('sha256').update(body).digest('hex') !== String(sha ?? '').trim().split(/\s+/)[0]) return bad('sha256 不符');
  let rows;
  try { rows = JSON.parse(body.toString('utf-8')); } catch { return bad('不是合法 JSON'); }
  if (!Array.isArray(rows) || rows.length !== Number(meta.recordCount)) return bad(`筆數不符（meta ${meta.recordCount}、實際 ${rows?.length}）`);
  if (!rows.length) return bad('0 筆');
  if (prev.recordCount && rows.length < prev.recordCount * MIN_RATIO) return bad(`筆數異常縮水 ${prev.recordCount} → ${rows.length}`);
  return { ok: true, rows };
}

/** 收全部 viaTaiwan 來源的投遞，更新 state。回傳有沒有來源變動。 */
export async function importIntake({ mods, state, now = new Date(), dir = INTAKE_DIR, rawDir = RAW_DIR, log = (s) => process.stderr.write(`${s}\n`) }) {
  let anyChanged = false;
  for (const { meta: src } of mods.filter((m) => m.meta.viaTaiwan)) {
    const prev = state[src.id] ?? {};
    const base = { ...prev, name: src.name, kind: src.cadence?.kind, viaTaiwan: true, maxAgeDays: src.viaTaiwan.maxAgeDays, nextDueAt: null };
    const file = path.join(dir, `${src.id}.json`);
    const metaText = await text(`${file}.meta.json`);
    if (!metaText) { state[src.id] = base; continue; }
    let meta;
    try { meta = JSON.parse(metaText); } catch { meta = null; }
    const body = await readFile(file).catch(() => null);
    const r = checkDelivery({ id: src.id, meta, sha: await text(`${file}.sha256`), body, prev, now });
    if (r.stale) { state[src.id] = base; continue; }
    if (!r.ok) {
      // 同一份壞投遞每小時都會看到，只算一次失敗
      const seen = prev.rejectedAt === String(meta?.fetchedAt);
      state[src.id] = { ...base, lastError: `台灣投遞不收：${r.reason}`, rejectedAt: String(meta?.fetchedAt),
        consecutiveFailures: (prev.consecutiveFailures ?? 0) + (seen ? 0 : 1) };
      log(`[${src.id}] 台灣投遞不收：${r.reason}；沿用上一份`);
      continue;
    }
    const contentHash = createHash('sha256').update(JSON.stringify(r.rows)).digest('hex');
    const changed = contentHash !== prev.contentHash;
    await mkdir(rawDir, { recursive: true });
    await writeFile(path.join(rawDir, `${src.id}.json`), body);
    const { lastError, rejectedAt, ...keep } = base;
    const fetchedAt = new Date(meta.fetchedAt).toISOString();
    state[src.id] = { ...keep, lastFetchedAt: fetchedAt, lastChangedAt: changed ? fetchedAt : (prev.lastChangedAt ?? null),
      recordCount: r.rows.length, contentHash, unchangedRuns: changed ? 0 : (prev.unchangedRuns ?? 0) + 1, consecutiveFailures: 0 };
    log(`[${src.id}] 收台灣投遞 ${r.rows.length} 筆（${meta.fetchedAt}）${changed ? '有變動' : '無變動'}`);
    anyChanged ||= changed;
  }
  return anyChanged;
}
