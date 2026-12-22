#!/bin/bash
# ops/fetch-taiwan.sh
# kho.tw 台灣端抓取器（tw8，2026-12-22 起）。比照 bansik.tw 的 ops/fetch-taiwan.sh：
# 台灣主機只抓擋境外 IP 的來源、把 raw 投遞到境外主機的 write-only inbox，不碰 git、不建站。
# 收件、驗證在境外的 ingest/intake.mjs（每小時由 transform/scheduler.mjs 看一次）。
#
# 【不 clone repo】只放下面 FILES 這幾個檔，目錄結構照 repo。安裝（也是改版後的更新方式），網址釘在 commit SHA：
#   H=/opt/kho-fetch; REF=<commit SHA>
#   for f in ops/fetch-taiwan.sh ingest/sources/_util.mjs ingest/sources/ntpc-cc.mjs \
#            ingest/sources/moe-cc-courses.mjs ingest/sources/moe-cc-detail.mjs; do
#     mkdir -p "$H/$(dirname $f)" && curl -fsSL "https://raw.githubusercontent.com/LightChang/kho.tw/$REF/$f" -o "$H/$f" || exit 1
#   done && echo "$REF" > "$H/.ref"
# 不自動更新；每輪查 .ref 到 main 之間這幾個檔有沒有改，有改或查不到就中止、不投遞（境外停更檢查會報）。
# 相依只有 node（>=22，內建 fetch）、curl、python3、rsync。
#
# 用法：fetch-taiwan.sh <來源 id>…　　　　　抓完一支投遞一支；一支失敗不影響其他支，結束碼非 0
#       KHO_DRY=1 fetch-taiwan.sh ntpc-cc　　只抓和打包，不投遞
# 排程建議：ntpc-cc 每天一次（約 5 分鐘）；moe-cc-courses moe-cc-detail 每週一次。
#   moe-cc-detail 第一次要逐筆抓一萬多筆，約 1～2 小時；之後只抓新課。中斷了下次接著抓。
# 環境變數（repo 內不寫主機位址或憑證）：
#   KHO_INTAKE_TARGET  rsync 目標，境外 inbox 底下的 kho/ 子目錄，例如 root@<境外主機>:kho/（必填）
#   KHO_INTAKE_KEY     ssh 私鑰（預設 ~/.ssh/seh_tw_intake：沿用 seh.tw 那把限定寫入 inbox 的金鑰，不另產生）
#   KHO_NODE           node 路徑（預設 node）
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE="${KHO_NODE:-node}"
KEY="${KHO_INTAKE_KEY:-$HOME/.ssh/seh_tw_intake}"
TARGET="${KHO_INTAKE_TARGET:-}"
DRY="${KHO_DRY:-0}"
FILES="ops/fetch-taiwan.sh ingest/sources/_util.mjs ingest/sources/ntpc-cc.mjs ingest/sources/moe-cc-courses.mjs ingest/sources/moe-cc-detail.mjs"
export KHO_DETAIL_MAX=20000 KHO_DETAIL_PARTIAL="$ROOT/moe-cc-detail.partial.json"
log() { printf '%s  %s\n' "$(date '+%Y-%m-%d %H:%M:%S%z')" "$*"; }

[ $# -gt 0 ] || { echo "用法：$0 <來源 id>…"; exit 2; }
cd "$ROOT" || exit 1
exec 200>"$ROOT/.lock"
flock -n 200 || { log "上一輪還在跑"; exit 1; }

if [ "$DRY" != 1 ]; then
  [ -n "$TARGET" ] || { log "沒設 KHO_INTAKE_TARGET"; exit 1; }
  [ -r "$KEY" ] || { log "讀不到金鑰 $KEY"; exit 1; }
  [ -s .ref ] || { log "中止：沒有 .ref，安裝沒做完"; exit 1; }
  # compare API 只列前 300 個檔，而這個 repo 每小時都有資料 commit，所以逐檔比內容，不比 commit
  for f in $FILES; do
    curl -fsSL -m 30 "https://raw.githubusercontent.com/LightChang/kho.tw/main/$f" 2>/dev/null | cmp -s - "$f" \
      || { log "中止：$f 跟 repo 不一樣（或查不到），請照檔頭重裝，不投遞"; exit 1; }
  done
fi

rc=0
for id in "$@"; do
  [ -f "ingest/sources/$id.mjs" ] || { log "$id：不認得"; rc=1; continue; }
  log "$id：開始"
  if ! "$NODE" "ingest/sources/$id.mjs"; then log "$id：抓取失敗，不投遞"; rc=1; continue; fi
  raw="ingest/raw/$id.json"
  "$NODE" -e '
    const fs = require("fs"), { createHash } = require("crypto"); const [id, p] = process.argv.slice(1);
    const body = fs.readFileSync(p), rows = JSON.parse(body);
    if (!Array.isArray(rows) || !rows.length) { console.error(`${id}：不是陣列或 0 筆`); process.exit(1); }
    fs.writeFileSync(`${p}.sha256`, `${createHash("sha256").update(body).digest("hex")}  ${id}.json\n`);
    fs.writeFileSync(`${p}.meta.json`, JSON.stringify({ sourceId: id, fetchedAt: fs.statSync(p).mtime.toISOString(), recordCount: rows.length, bytes: body.length }) + "\n");
    console.log(`${id}：${rows.length} 筆、${body.length} bytes`);
  ' "$id" "$raw" || { log "$id：打包失敗，不投遞"; rc=1; continue; }
  [ "$DRY" = 1 ] && { log "$id：DRY，不投遞"; continue; }
  # meta 最後送：境外以它為「這組送完了」的記號；雜湊對不上（剛好讀到一半）那輪不收，下一小時再看
  for f in "$raw" "$raw.sha256" "$raw.meta.json"; do
    rsync -t --partial -e "ssh -i $KEY -o BatchMode=yes -o StrictHostKeyChecking=accept-new" "$f" "$TARGET" \
      || { log "$id：投遞 $(basename "$f") 失敗"; rc=1; continue 2; }
  done
  log "$id：已投遞"
  [ "$id" = moe-cc-detail ] && rm -f "$KHO_DETAIL_PARTIAL"
done
exit $rc
