#!/usr/bin/env python3
"""ops/fetch-taiwan.py — kho.tw 台灣端抓取器（tw8，2026-12-22 起）。

只抓、不解析：把來源的原始回應 bytes 一個字不改地打包，附清單投遞到境外主機的 kho 收件匣。
HTML／JSON 的解析、過濾、欄位取捨全部在境外做（ingest/intake.mjs、各來源模組的 parseRaw）。
只用 Python 標準函式庫，加系統的 rsync／ssh。不碰 git、不建站、不執行下載來的東西。

單檔、不 clone repo。安裝（也是改版後的更新方式），網址釘在 commit SHA：
  curl -fsSL https://raw.githubusercontent.com/LightChang/kho.tw/<commit>/ops/fetch-taiwan.py -o /opt/kho-fetch/fetch-taiwan.py
每輪先跟 repo main 的同一個檔比對，不一樣或查不到就中止、不投遞（不自動更新）。

用法：
  fetch-taiwan.py ntpc-cc                         每天一次，約 7–15 分鐘（連續 10 頁都是 180 天前開課的就停，最多 500 頁、每頁隔 2 秒）
  fetch-taiwan.py moe-cc-courses moe-cc-detail    每週一次，依這個順序（detail 要讀 courses 抓到的課號）
      detail 第一次逐筆抓一萬多筆（每筆隔 1 秒，每千筆約 19 分鐘，一萬三千筆約 4 小時），之後只抓新課。
      每筆抓到就存檔，被中斷、關機、逾時都可以直接重跑 moe-cc-detail，只補還沒抓到的；程式自己沒有總時間上限。
  --dry   只抓和打包，不投遞、不比對版本
結束碼：全部成功 0；任一支失敗 1（其他支照跑）。

設定讀 /etc/kho-fetch.env（KEY=VALUE；範本見 ops/kho-fetch.env.example）：
  KHO_INTAKE_TARGET   rsync 目標，必填
  KHO_INTAKE_KEY      ssh 私鑰，預設 ~/.ssh/kho_intake
  KHO_STATE_DIR       原始檔與打包的存放處，預設 /var/lib/kho-fetch

投遞兩個檔，清單最後送（境外以它為「這組送完了」）：
  <來源>.tar.gz          內容是 <名稱>.bin，每個檔＝一次回應的原始 body
  <來源>.manifest.json   { sourceId, startedAt, finishedAt, bundle: {name, bytes, sha256},
                           files: [{ name, url, method, body, fetchedAt, status, contentType, bytes, sha256 }] }
"""
import fcntl, hashlib, json, os, re, shutil, subprocess, sys, tarfile, time, urllib.error, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone

ENV_FILE = os.environ.get('KHO_FETCH_ENV', '/etc/kho-fetch.env')
SELF_URL = 'https://raw.githubusercontent.com/LightChang/kho.tw/main/ops/fetch-taiwan.py'
UA = 'kho.tw-ingest/0.1 (+https://kho.tw)'
TPE = timezone(timedelta(hours=8))
# 測試用：把來源網域換成本機假伺服器
NTPC = os.environ.get('KHO_TEST_NTPC', 'https://cci.ntpc.edu.tw') + '/cht/index.php?code=list&ids=15'
MOE = os.environ.get('KHO_TEST_MOE', 'https://cc.moe.edu.tw') + '/view/public_page/pub_load_ajax.php'
# 每頁 10 筆，依建檔順序新到舊（不是照開課日，中間會夾舊的）：連續 NTPC_OLD 頁全部早於 NTPC_DAYS 天前才停；
# NTPC_PAGES 是防呆上限。三個數字都要跟 ingest/sources/ntpc-cc.mjs 一樣
NTPC_PAGES = int(os.environ.get('KHO_TEST_NTPC_PAGES', 500))
NTPC_DAYS, NTPC_OLD = 180, 10
NTPC_DATE = re.compile('data-th="開課日期"[^>]*>\\s*(\\d{4}-\\d{2}-\\d{2})'.encode())
# 同一個政府網站兩次請求至少隔 1 秒（從上一個回應收完起算）
GAP, DETAIL_GAP = float(os.environ.get('KHO_TEST_GAP', 2)), float(os.environ.get('KHO_TEST_GAP', 1))
MAX_STREAK = 20           # detail 連續失敗這麼多筆＝網站掛了或擋人，停下來，已抓的留著下次接
MAX_MISSING = 0.02        # detail 缺超過這個比例就不投遞：半份會讓沒抓到的課被當成下架


def log(m):
    print(f'{datetime.now(TPE):%Y-%m-%d %H:%M:%S}  {m}', flush=True)


def now():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def settings():
    s = {'KHO_INTAKE_KEY': '~/.ssh/kho_intake', 'KHO_STATE_DIR': '/var/lib/kho-fetch', 'KHO_INTAKE_TARGET': ''}
    if os.path.exists(ENV_FILE):
        for ln in open(ENV_FILE, encoding='utf-8'):
            m = re.match(r'\s*(KHO_[A-Z_]+)\s*=\s*(.*?)\s*$', ln)
            if m:
                s[m.group(1)] = m.group(2).strip('"\'')
    s['KHO_INTAKE_KEY'] = os.path.expanduser(s['KHO_INTAKE_KEY'])
    return s


def request(url, form=None, retries=2):
    """回 (body bytes, 清單欄位)。非 200 也照實回，由呼叫端決定；連不上重試後丟錯。"""
    body = urllib.parse.urlencode(form) if form else None
    last = None
    for i in range(retries + 1):
        try:
            req = urllib.request.Request(url, data=body.encode() if body else None, headers={'User-Agent': UA})
            try:
                r = urllib.request.urlopen(req, timeout=90)
            except urllib.error.HTTPError as e:
                r = e
            with r:
                raw = r.read()
                return raw, {'url': url, 'method': 'POST' if body else 'GET', 'body': body, 'fetchedAt': now(), 'status': r.status,
                             'contentType': r.headers.get('Content-Type'), 'bytes': len(raw), 'sha256': hashlib.sha256(raw).hexdigest()}
        except Exception as e:
            last = e
            time.sleep(2 ** i)
    raise last


def ok(url, form=None):
    raw, info = request(url, form)
    if info['status'] != 200:
        raise RuntimeError(f'HTTP {info["status"]}：{url}')
    return raw, info


def save(d, name, raw, info):
    # 先寫暫存檔再改名，.json 最後：中途被砍也不會留下半個檔被當成抓好了
    for ext, data in (('bin', raw), ('json', json.dumps({'name': f'{name}.bin', **info}, ensure_ascii=False).encode())):
        with open(f'{d}/{name}.tmp', 'wb') as f:
            f.write(data)
        os.replace(f'{d}/{name}.tmp', f'{d}/{name}.{ext}')


def fresh_dir(d):
    shutil.rmtree(d, ignore_errors=True)
    os.makedirs(d)


# ── 三支來源：只決定要發哪些請求 ────────────────────────────
def ntpc_cc(d):
    fresh_dir(d)
    cutoff = (datetime.now(TPE) - timedelta(days=NTPC_DAYS)).strftime('%Y-%m-%d').encode()
    old = 0
    for page in range(1, NTPC_PAGES + 1):
        raw, info = ok(f'{NTPC}&page={page}')
        save(d, f'{page:04d}', raw, info)
        if b'class_id=' not in raw:      # 沒有課的頁＝翻到底
            return
        old = old + 1 if max(NTPC_DATE.findall(raw), default=cutoff) < cutoff else 0
        if old >= NTPC_OLD:
            return
        time.sleep(GAP)
    log(f'ntpc-cc：抓滿 {NTPC_PAGES} 頁還沒翻到 {cutoff.decode()} 以前的課，照樣投遞，境外會列警示')


def quarters(today):
    """期別＝民國年＋1春 2秋 3暑 4寒。200 天前與 60 天後所在的年各四期（同 ingest/sources/moe-cc-courses.mjs 的 quartersAt）。"""
    years = sorted({(today + timedelta(days=n)).year - 1911 for n in (-200, 60)})
    return [f'{y}{q}' for y in years for q in (1, 2, 3, 4)]


def compact(o):
    return json.dumps(o, ensure_ascii=False, separators=(',', ':'))


def moe_cc_courses(d):
    fresh_dir(d)
    raw, info = ok(MOE, {'user_id': '0', 'json_str': compact({'act_type': 'load_school_quarter_list', 'system_group': 'AFTER1101'})})
    save(d, 'schools', raw, info)
    for q in quarters(datetime.now(TPE)):
        time.sleep(GAP)
        raw, info = ok(MOE, {'user_id': '0', 'aoData': '[]', 'json_str_aes': compact({
            'act_type': 'load_course_list', 'region_id': '-1', 'school_id': '-1', 'quarter': q, 'weekday': '-1', 'run_status': '-1',
            'price_type': '-1', 'teach_status': '-1', 'system_group': 'AFTER1101', 'keyword': '',
            's_echo': 1, 'i_display_start': 0, 'i_display_length': 20000})})
        save(d, f'quarter-{q}', raw, info)


def moe_cc_detail(d):
    # 不解析課程內容，只從列表的原始回應撈出課號，才知道要問哪幾筆
    src = f'{os.path.dirname(d)}/moe-cc-courses'
    ids = set()
    for f in os.listdir(src) if os.path.isdir(src) else []:
        if f.startswith('quarter-') and f.endswith('.bin'):
            ids |= {m.decode() for m in re.findall(rb'"course_id"\s*:\s*"?(\d+)', open(f'{src}/{f}', 'rb').read())}
    if not ids:
        raise RuntimeError('沒有課號：先跑 moe-cc-courses')
    os.makedirs(d, exist_ok=True)
    for f in os.listdir(d):              # 列表已經沒有的課不留
        if f.split('.')[0] not in ids:
            os.remove(f'{d}/{f}')
    todo = sorted((i for i in ids if not os.path.exists(f'{d}/{i}.json')), key=int)
    log(f'moe-cc-detail：列表 {len(ids)} 門，已有 {len(ids) - len(todo)}，要抓 {len(todo)}')
    time.sleep(GAP)                      # 剛抓完 courses 的話，跟它也要隔開
    failed = streak = 0
    for n, i in enumerate(todo, 1):
        good = False
        try:
            raw, info = request(MOE, {'user_id': '0', 'json_str': compact({'act_type': 'load_course_content', 'course_id': int(i)})})
            if info['status'] == 200 and b'"course_id"' in raw:
                save(d, i, raw, info)    # .json 最後寫，有它才算抓好
                good = True
        except Exception:
            pass                         # 單筆失敗下次再補
        failed, streak = failed + (not good), 0 if good else streak + 1
        if streak >= MAX_STREAK:
            raise RuntimeError(f'連續 {streak} 筆失敗，先停；已抓 {n - failed} 筆留著，下次接著抓')
        if n % 1000 == 0:
            log(f'moe-cc-detail：{n}／{len(todo)}，失敗 {failed}')
        time.sleep(DETAIL_GAP)
    if failed > len(ids) * MAX_MISSING:
        raise RuntimeError(f'還缺 {failed}／{len(ids)} 筆，不投遞，下次接著抓')


SOURCES = {'ntpc-cc': ntpc_cc, 'moe-cc-courses': moe_cc_courses, 'moe-cc-detail': moe_cc_detail}


def pack(sid, d, out, started):
    entries = [json.load(open(f'{d}/{f}', encoding='utf-8')) for f in sorted(os.listdir(d)) if f.endswith('.json')]
    bundle = f'{out}/{sid}.tar.gz'
    with tarfile.open(bundle, 'w:gz', format=tarfile.USTAR_FORMAT) as t:
        for e in entries:
            ti = tarfile.TarInfo(e['name'])
            ti.size = e['bytes']
            with open(f'{d}/{e["name"]}', 'rb') as f:
                t.addfile(ti, f)
    h = hashlib.sha256()
    with open(bundle, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    man = f'{out}/{sid}.manifest.json'
    with open(man, 'w', encoding='utf-8') as f:
        json.dump({'sourceId': sid, 'startedAt': started, 'finishedAt': now(),
                   'bundle': {'name': f'{sid}.tar.gz', 'bytes': os.path.getsize(bundle), 'sha256': h.hexdigest()}, 'files': entries}, f, ensure_ascii=False)
    log(f'{sid}：{len(entries)} 個回應，打包 {os.path.getsize(bundle)} bytes')
    return bundle, man


def main():
    dry = '--dry' in sys.argv
    ids = [a for a in sys.argv[1:] if not a.startswith('--')]
    if not ids or any(i not in SOURCES for i in ids):
        print(f'用法：fetch-taiwan.py [--dry] <{"|".join(SOURCES)}>…'); return 2
    s = settings()
    if not dry:
        if not s['KHO_INTAKE_TARGET']:
            log(f'{ENV_FILE} 沒設 KHO_INTAKE_TARGET'); return 1
        if not os.access(s['KHO_INTAKE_KEY'], os.R_OK):
            log(f'讀不到私鑰 {s["KHO_INTAKE_KEY"]}'); return 1
        try:
            same = urllib.request.urlopen(SELF_URL, timeout=30).read() == open(os.path.abspath(__file__), 'rb').read()
        except Exception as e:
            log(f'中止：查不到 repo 版本（{e}），不投遞'); return 1
        if not same:
            log('中止：repo 的 ops/fetch-taiwan.py 改過，請照檔頭重裝，不投遞'); return 1
    os.umask(0o077)
    raw_root, out = f'{s["KHO_STATE_DIR"]}/raw', f'{s["KHO_STATE_DIR"]}/out'
    os.makedirs(raw_root, exist_ok=True); os.makedirs(out, exist_ok=True)
    lock = open(f'{s["KHO_STATE_DIR"]}/.lock', 'w')   # 兩輪重疊會對同一個網站加倍請求
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        log('上一輪還在跑，這輪不跑'); return 1
    rc = 0
    for sid in ids:
        started = now()
        log(f'{sid}：開始')
        try:
            SOURCES[sid](f'{raw_root}/{sid}')
            files = pack(sid, f'{raw_root}/{sid}', out, started)
            if dry:
                log(f'{sid}：--dry，不投遞（{out}）'); continue
            for f in files:
                subprocess.run(['rsync', '--partial', '--chmod=F600', '-e',
                                f'ssh -i {s["KHO_INTAKE_KEY"]} -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=accept-new',
                                f, s['KHO_INTAKE_TARGET']], check=True)
                os.remove(f)
            log(f'{sid}：已投遞')
        except Exception as e:
            log(f'{sid}：失敗，不投遞：{type(e).__name__} {e}')
            rc = 1
    return rc


if __name__ == '__main__':
    sys.exit(main())
