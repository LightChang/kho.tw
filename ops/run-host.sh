#!/bin/bash
# ops/run-host.sh
# 每小時排程的本機版本，2026-09-17 起取代 GitHub Actions 的 .github/workflows/deploy.yml。
#
# 為什麼從 GitHub Actions 搬回主機：站主決定排程在自己的機器上跑。
# 行為要跟原本的 workflow 一致，差別只有三個：
#   1. 抓取與建置在本機，不在 runner 上。
#   2. 部署改推 gh-pages 分支（GitHub Pages 的來源已從 workflow 改成該分支），
#      因為 actions/deploy-pages 只能在 Actions 裡用。dist 內有 _astro/，
#      分支來源會走 Jekyll，底線開頭的目錄會被吃掉——所以 public/.nojekyll 必須存在。
#   3. 與 seo-ops 的反思／大腦層共用同一把鎖 /tmp/seo-claude-kho.tw.lock。
#      那兩層也會改這個工作樹，一秒重疊就會 git 撞（seo-ops MAINTENANCE.md「新站/新產線檢查點」）。
#   4. astro build 那一步（只有那一步）走全機 build 輪流（2026-10-14 起）：
#      `site-build-run kho.tw -- …`，與本機其他站共用 /var/lock/site-build.lock，最久沒建置的先。
#      查表：site-build-turns；協定在 /usr/local/lib/site-build-turn.sh 檔頭。
#      等超過 SITE_BUILD_WAIT（預設 3600 秒）回 75：這輪不部署、不回寫，記成失敗（stage=site）。
#
# 與 ops/run-pipeline.sh 的關係：那支是 macOS launchd 版，只跑到建置為止，不 commit、不部署。
# 這支是 Linux 主機版，多了 git 同步、回寫、部署。兩支不會同時存在於同一台機器上。
#
# scheduler 退出碼：0=有來源變動、2=沒有來源到期或都沒變、其他=錯誤。
set -uo pipefail

ROOT="${KHO_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
NODE="${KHO_NODE:-/usr/bin/node}"
LOG_DIR="${KHO_LOG_DIR:-$ROOT/data/logs}"
LOCK_FILE="${KHO_LOCK_FILE:-/tmp/seo-claude-kho.tw.lock}"
PAGES_WORKTREE="${KHO_PAGES_WORKTREE:-/root/.cache/kho-tw-gh-pages}"
BRANCH_PAGES=gh-pages
LOG_KEEP_DAYS=14
# GA 評估 ID 原本是 GitHub repository variable，本機沒有那個來源，所以放這裡。
# 這個值本來就印在每一頁的 HTML 裡，不是秘密。沒設就完全不輸出任何 Google 腳本。
export KHO_SITE_URL="${KHO_SITE_URL:-https://kho.tw}"
export KHO_GA_ID="${KHO_GA_ID:-G-TK4G7BS0QF}"
# sitemap 每日新網址上限的釋出帳本（data/sitemap-released.json）只在這支正式建置寫回，
# 本機與 seo-ops gate 的建置只讀。規則見 site/sitemap-release.mjs。
export KHO_SITEMAP_LEDGER=write
# IndexNow 金鑰本來就公開託管在 https://kho.tw/<key>.txt（public/ 底下），不是機密
INDEXNOW_KEY=6d04f8909e5bde139441dd9aa0bb33b8

mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/pipeline-$(date +%Y-%m-%d).log"
log() { printf '%s  %s\n' "$(date '+%H:%M:%S')" "$*" >> "$LOG"; }

# log 整理放在最前面：scheduler 判定「沒有變動」或任一階段失敗都會提早 exit，
# 放檔尾的話多數輪次根本跑不到。一天的 log 可達上百 MB（astro build 逐頁列出），
# 前幾天的先 gzip（約剩四分之一），超過保留天數再刪。
find "$LOG_DIR" -name 'pipeline-*.log' ! -name "$(basename "$LOG")" -exec gzip -q {} \; 2>/dev/null
find "$LOG_DIR" -name 'pipeline-*.log*' -mtime +$LOG_KEEP_DAYS -delete 2>/dev/null

# ── 鎖：與 seo-reflect / seo-brain 同一把 ──────────────────────
# -n（不等待）而不是等：這支每小時都會再來一次，等在這裡只會讓下一輪疊上來。
exec 200>"$LOCK_FILE"
if ! flock -n 200; then
  log "反思／大腦或上一輪還在跑，跳過這輪"
  exit 0
fi

STATUS_FILE="$LOG_DIR/last-run.json"
SRC_STAMP="$LOG_DIR/last-deployed-src"
SITE_CODE_PATHS="src transform astro.config.mjs package.json pnpm-lock.yaml public site overrides"
FAIL_FILE="$LOG_DIR/consecutive-failures"
CURRENT_STAGE=""

# 每輪結束把成敗寫到 status 分支的 health.json，給總管看板讀（多數輪次沒有變動、不部署，所以不能跟著網站上線）。
# 偶爾一輪失敗（例：等建置鎖逾時）下一輪會補上，連續 3 輪才算失敗；整支沒跑時 last_ok 會停住，看板超過 6 小時示警。
# 直接組 commit，不碰工作樹；沒推成功不影響這輪結果。name 要和看板設定裡的名稱完全相同。
report_board() {
  local code="$1" fails="$2" now last ok=true json tree parent commit
  now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  [ "$code" -eq 0 ] && echo "$now" > "$LOG_DIR/last-ok"
  last=$(cat "$LOG_DIR/last-ok" 2>/dev/null)
  [ "$fails" -ge 3 ] && ok=false
  json=$(printf '{"ok":true,"updated":"%s","max_age_hours":0,"jobs":[{"name":"每小時課程更新與上線","ok":%s,"run_at":"%s","last_ok":%s}]}' \
    "$now" "$ok" "$now" "$([ -n "$last" ] && printf '"%s"' "$last" || echo null)")
  tree=$(printf '100644 blob %s\thealth.json\n' "$(printf '%s\n' "$json" | git -C "$ROOT" hash-object -w --stdin)" | git -C "$ROOT" mktree) || return 1
  parent=""
  timeout 60 git -C "$ROOT" fetch -q origin status 2>/dev/null && parent="-p $(git -C "$ROOT" rev-parse FETCH_HEAD)"
  commit=$(git -C "$ROOT" -c user.name='kho-ingest' -c user.email='ingest@kho.tw' commit-tree "$tree" $parent -m '回報排程結果') || return 1
  timeout 60 git -C "$ROOT" push -q origin "$commit:refs/heads/status"
}

finish() {
  local code=$?
  local fails=0
  if [ "$code" -ne 0 ]; then
    fails=$(( $(cat "$FAIL_FILE" 2>/dev/null || echo 0) + 1 ))
    echo "$fails" > "$FAIL_FILE"
    log "這輪失敗（退出碼 ${code}，階段：${CURRENT_STAGE:-未開始}），連續第 ${fails} 次"
  else
    rm -f "$FAIL_FILE"
  fi
  printf '{"finishedAt":"%s","exitCode":%s,"stage":"%s","consecutiveFailures":%s}\n' \
    "$(date '+%Y-%m-%dT%H:%M:%S%z')" "${code}" "${CURRENT_STAGE:-未開始}" "${fails}" > "$STATUS_FILE"
  report_board "$code" "$fails" >> "$LOG" 2>&1 || log "看板回報沒推上去（不影響這輪）"
}
trap finish EXIT

cd "$ROOT" || { log "找不到專案目錄 $ROOT"; exit 1; }
[ -x "$NODE" ] || { log "找不到可執行的 node：${NODE}"; exit 1; }

started=$(date +%s)
log "───── 這輪開始 ─────"

run_step() {
  local name="$1"; shift
  local t0 t1 code
  CURRENT_STAGE="$name"
  t0=$(date +%s)
  "$@" >> "$LOG" 2>&1
  code=$?
  t1=$(date +%s)
  log "${name}：退出碼 ${code}，耗時 $((t1 - t0))s"
  return $code
}

# ── 0. 先跟遠端對齊 ────────────────────────────────────────
# 反思／大腦層也會 push 這個 repo，本機落後時 commit 完會推不上去。
CURRENT_STAGE="sync"
git pull --rebase --autostash origin main >> "$LOG" 2>&1 || {
  log "git pull --rebase 失敗（可能有衝突），中止這輪，不動資料"
  git rebase --abort >> "$LOG" 2>&1
  exit 1
}

# 這輪建置用的版本。部署後記這個，不記當下的 HEAD：建置途中推上來的改動會在回寫時被 pull 進來，
# 記 HEAD 會把還沒建置的改動當成已上線（2026-12-22 發生過）。
BUILT_SRC=$(git rev-parse HEAD 2>/dev/null)

# ── 1. 抓取 ────────────────────────────────────────────────
CURRENT_STAGE="scheduler"
"$NODE" transform/scheduler.mjs >> "$LOG" 2>&1
sched=$?
case $sched in
  0) log "scheduler：有來源變動，往下跑" ;;
  2)
    # 來源沒變，但網站程式碼自上次部署後有改（例：只改了 src/ 版型）也要重建，否則改動要等下一次資料變動才上線
    # （2026-12-14 program 頁改動卡了一輪才發現）。上次部署的 main commit 記在 $SRC_STAMP（data/logs/，不進版控）。
    last_src=$(cat "$SRC_STAMP" 2>/dev/null)
    if [ -n "$last_src" ] && git cat-file -e "$last_src" 2>/dev/null && \
       git diff --quiet "$last_src" HEAD -- $SITE_CODE_PATHS; then
      log "scheduler：沒有來源變動、網站程式碼也沒改，這輪結束（不重算、不重建、不部署）"; exit 0
    fi
    log "scheduler：沒有來源變動，但網站程式碼自上次部署後有改（或沒有部署紀錄），往下重建" ;;
  *) log "scheduler：失敗（退出碼 ${sched}），這輪結束"; exit 1 ;;
esac

# ── 2. 正規化與健康檢查 ────────────────────────────────────
run_step "normalize" "$NODE" transform/normalize.mjs || { log "normalize 失敗，停止"; exit 1; }
if ! run_step "health" "$NODE" transform/check-health.mjs; then
  log "健康檢查沒過，停在 build 之前（網站維持上一版）"
  exit 1
fi

# ── 3. 分群、關聯、投影 ────────────────────────────────────
run_step "cluster"   "$NODE" transform/cluster.mjs           || { log "cluster 失敗，停止"; exit 1; }
run_step "relations" "$NODE" transform/resolve-relations.mjs || { log "relations 失敗，停止"; exit 1; }
run_step "emit"      "$NODE" transform/emit.mjs              || { log "emit 失敗，停止"; exit 1; }

# ── 4. 產生網站並驗證 ──────────────────────────────────────
ASTRO="$ROOT/node_modules/astro/bin/astro.mjs"
if [ ! -f "$ASTRO" ]; then
  CURRENT_STAGE="site"
  log "找不到 ${ASTRO}，請先在專案目錄跑 pnpm install"
  exit 1
fi
run_step "site" /usr/local/bin/site-build-run kho.tw -- "$NODE" "$ASTRO" build
site_code=$?
if [ "$site_code" -eq 75 ]; then
  log "等全機 build 鎖逾時（別站在建置，查表 site-build-turns），這輪跳過：不部署、不回寫"
  exit 1
fi
[ "$site_code" -eq 0 ] || { log "site build 失敗，停止（不部署）"; exit 1; }
# 驗證不過就不部署：原本的 workflow 是驗證失敗整個 job 紅字、deploy 步驟不會執行，
# 這裡要維持同樣的語意，不能「產出了就推上去」。
run_step "validate-jsonld" "$NODE" site/validate-jsonld.mjs || { log "JSON-LD 驗證沒過，不部署"; exit 1; }
run_step "check-links"     "$NODE" site/check-links.mjs     || { log "連結檢查沒過，不部署"; exit 1; }
run_step "check-sitemap"   "$NODE" site/check-sitemap.mjs   || { log "sitemap 驗證沒過，不部署"; exit 1; }
# 大量加頁分批開放收錄（站主 2026-12-22）：超出的頁自動對 Google 暫緩、Bing 照收，規則在 scripts/page-gate.mjs 檔頭，設定在 page-gate.json。
# 排在 check-bing-pages 之前，暫緩後的產出也要過那一關。
run_step "page-gate"       "$NODE" scripts/page-gate.mjs dist --site https://kho.tw || { log "大量加頁守門沒過，不部署"; exit 1; }
# 收錄試點守門（2026-12-16 起）：試點頁失效（404／noindex／不在 sitemap）只警示、不擋部署。
# 逐頁結果寫 data/logs/reindex-pilot-status.json，每日巡檢讀它報失效頁數；當輪明細在 pipeline log 搜「reindex-pilot」。
run_step "check-reindex-pilot" "$NODE" site/check-reindex-pilot.mjs || true
# Bing 流量頁守門（2026-12-19 起）：Bing 是這站唯一的搜尋流量來源。有 Bing 點擊的頁變 404、場館頁被全引擎 noindex
# 或掉出 sitemap-bing 會逐頁警示（data/logs/bing-pages-status.json；log 搜「bing-pages」）；
# 場館頁成批出問題（頁型規則被改掉）才擋部署。規則見 site/check-bing-pages.mjs。
# 2026-12-20 起：Bing 有點擊的薄場館頁建置時自動改成只擋 Google（site/bing-open.mjs），名單帳本 data/bing-open-venues.json
# 由這支的建置寫回（KHO_SITEMAP_LEDGER=write）、跟下面的 data/ 一起 commit；守門也逐頁驗帳本名單。
run_step "check-bing-pages" "$NODE" site/check-bing-pages.mjs || { log "有 Bing 流量的場館頁成批變成 Bing 收不到，不部署"; exit 1; }

# ── 5. 回寫觀測軌跡 ────────────────────────────────────────
# 不回寫的話，下一輪會把每支來源都當成首次記錄，自適應排程與健康檢查的歷史全部歸零。
CURRENT_STAGE="commit"
git config user.name  'kho-ingest'
git config user.email 'ingest@kho.tw'
git add data/ geocode/out/ >> "$LOG" 2>&1
if ! git diff --cached --quiet; then
  git commit -q -m "ingest: $(date -u +%Y-%m-%dT%H:%MZ)" >> "$LOG" 2>&1
  git pull --rebase --autostash origin main >> "$LOG" 2>&1 || {
    log "回寫前 rebase 失敗，放棄推送（資料留在本機，下一輪再試）"
    git rebase --abort >> "$LOG" 2>&1
    exit 1
  }
  git push origin main >> "$LOG" 2>&1 || { log "push main 失敗"; exit 1; }
  log "commit：觀測軌跡已推上 main"
else
  log "commit：data/ 沒有變動"
fi

# ── 6. 部署：把 dist 推上 gh-pages ─────────────────────────
# IndexNow 清單要在部署之前算：比對 dist 與線上 sitemap，部署後兩邊一樣就算不出來了。只寫檔，送出在推完之後。
INDEXNOW_LIST="$LOG_DIR/indexnow-urls.txt"
SITE_URL="$KHO_SITE_URL" INDEXNOW_KEY="$INDEXNOW_KEY" "$NODE" scripts/indexnow-submit.mjs --plan "$INDEXNOW_LIST" >> "$LOG" 2>&1 || true
# 用獨立 worktree，不動主工作樹的分支狀態（反思／大腦隨時可能在看這個目錄）。
CURRENT_STAGE="deploy"
[ -f "$ROOT/dist/.nojekyll" ] || { log "dist 少了 .nojekyll，_astro/ 會被 Pages 吃掉，不部署"; exit 1; }
if [ ! -d "$PAGES_WORKTREE/.git" ] && ! git -C "$ROOT" worktree list | grep -q "$PAGES_WORKTREE"; then
  mkdir -p "$(dirname "$PAGES_WORKTREE")"
  if git ls-remote --exit-code --heads origin "$BRANCH_PAGES" >/dev/null 2>&1; then
    git fetch origin "$BRANCH_PAGES" >> "$LOG" 2>&1
    git worktree add "$PAGES_WORKTREE" "$BRANCH_PAGES" >> "$LOG" 2>&1 || { log "建立 gh-pages worktree 失敗"; exit 1; }
  else
    git worktree add --detach "$PAGES_WORKTREE" >> "$LOG" 2>&1 || { log "建立 worktree 失敗"; exit 1; }
    git -C "$PAGES_WORKTREE" checkout --orphan "$BRANCH_PAGES" >> "$LOG" 2>&1
    git -C "$PAGES_WORKTREE" rm -rq --cached . 2>/dev/null
  fi
fi
git -C "$PAGES_WORKTREE" fetch origin "$BRANCH_PAGES" >> "$LOG" 2>&1 || true
git -C "$PAGES_WORKTREE" reset -q --hard "origin/$BRANCH_PAGES" >> "$LOG" 2>&1 || true
# --delete：上一版有、這一版沒有的頁面要真的消失，否則舊網址會永遠留在線上。
# 排除 .git：worktree 的 .git 是一個檔案，被蓋掉就不是 git 目錄了。
rsync -a --delete --exclude '.git' "$ROOT/dist/" "$PAGES_WORKTREE/" >> "$LOG" 2>&1 || { log "rsync dist 失敗"; exit 1; }
git -C "$PAGES_WORKTREE" add -A >> "$LOG" 2>&1
if git -C "$PAGES_WORKTREE" diff --cached --quiet; then
  log "deploy：網站產出與線上版相同，不推"
else
  # gh-pages 只留最新一次：Pages 只用最新版，舊版可從 main 重建。一路累積的話，每次整站產出都留在 .git
  # （2026-11-05 累積 805 次、302 萬個物件、3.7GB，把 volume 吃到快滿）。第一次（還沒有 commit）不能 amend。
  AMEND=""; git -C "$PAGES_WORKTREE" rev-parse -q --verify HEAD >/dev/null && AMEND="--amend --reset-author"
  git -C "$PAGES_WORKTREE" -c user.name='kho-ingest' -c user.email='ingest@kho.tw' \
    commit -q $AMEND -m "deploy: $(date -u +%Y-%m-%dT%H:%MZ)" >> "$LOG" 2>&1
  git -C "$PAGES_WORKTREE" push --force origin "$BRANCH_PAGES" >> "$LOG" 2>&1 || { log "push gh-pages 失敗"; exit 1; }
  log "deploy：已推上 $BRANCH_PAGES"
  # 上線後才送 IndexNow（Bing／Yandex／Seznam／Naver）。推上 gh-pages 後 Pages 還要自己建一次，
  # 平常一分鐘、慢時十幾分鐘（2026-12-04 實測：固定等 60 秒就送，金鑰檔還是 404）。
  # 所以等到線上金鑰檔回 200、線上 sitemap 跟 dist 一致才送，最多等 15 分，等不到這輪就不送。
  # 失敗不擋（腳本自己 exit 0）。結果在當天 pipeline log 搜「IndexNow」。
  SITE_URL="$KHO_SITE_URL" INDEXNOW_KEY="$INDEXNOW_KEY" WAIT_LIVE_SECONDS=900 \
    "$NODE" scripts/indexnow-submit.mjs --send "$INDEXNOW_LIST" >> "$LOG" 2>&1 || true
  # 被 amend 換掉的舊版要真的清掉；--auto 只在物件夠多時才動手，不分離以免跑到鎖外
  git -C "$ROOT" -c gc.autoDetach=false -c gc.reflogExpireUnreachable=now -c gc.pruneExpire=1.day.ago gc --auto -q >> "$LOG" 2>&1 || log "git gc 失敗（不影響部署）"
fi

[ -n "$BUILT_SRC" ] && echo "$BUILT_SRC" > "$SRC_STAMP"
log "───── 這輪完成，共 $(( $(date +%s) - started ))s ─────"
