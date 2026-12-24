#!/usr/bin/env python3
"""標題字型子集：昭源環方（Chiron GoRound TC，SIL OFL 1.1）取 800 字重，只留改版頁標題用得到的字。
用法：python3 scripts/subset-font.py <ChironGoRoundTC[wght].ttf 的路徑>（需要 fonttools、brotli）
標題文字有改就把字補進 TEXT 再跑一次；沒收到的字會退回系統黑體，不會缺字。"""
import re, sys, pathlib, subprocess, tempfile
root = pathlib.Path(__file__).resolve().parent.parent
TEXT = '想學什麼？現在還報得到快額滿學什麼在哪裡先看重點現在可報名門課程'
CITY = '臺北市新北市桃園市臺中市臺南市高雄市基隆市新竹市新竹縣苗栗縣彰化縣南投縣雲林縣嘉義市嘉義縣屏東縣宜蘭縣花蓮縣臺東縣澎湖縣金門縣連江縣'
HEAD = '成人課程最近開課、還能報名的專題各行政區主要上課地點最近新上架'
KIND = '社區大學運動中心職業訓練樂齡中心其他圖書館成人教育班婦女大學國中小進修部'
acts = ''.join(re.findall(r'"(?:name|label)": *"([^"]+)"', (root / 'overrides/activities.json').read_text()))
chars = ''.join(sorted(set(TEXT + CITY + HEAD + KIND + acts + ' 0123456789,./:–・，。、？（）' + ''.join(map(chr, range(65, 91))) + ''.join(map(chr, range(97, 123))))))
out = root / 'public/fonts/kho-goround-800.woff2'
with tempfile.TemporaryDirectory() as t:
    sub = f'{t}/s.ttf'
    subprocess.run([sys.executable, '-m', 'fontTools.subset', sys.argv[1], f'--text={chars}', f'--output-file={sub}', '--layout-features=kern,palt,liga'], check=True)
    subprocess.run([sys.executable, '-m', 'fontTools.varLib.instancer', sub, 'wght=800', '-o', f'{t}/i.ttf'], check=True)
    subprocess.run([sys.executable, '-m', 'fontTools.subset', f'{t}/i.ttf', '--glyphs=*', '--unicodes=*', '--flavor=woff2', f'--output-file={out}', '--layout-features=*'], check=True)
print(len(chars), '字', out.stat().st_size, 'bytes')
