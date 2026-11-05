#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""压字夹具探针（上游 svg_to_pptx 的宽度估算 + 真实渲染）。

做两件事：

1. **结构性**：造几页合同 SVG（中西文混排 / 纯西文 / 纯中文 / 空白字符各若干），
   走上游自己的导出器，把每个文本形状的**盒宽**（px）读回来。盒宽是宽度估算的
   产物，它带没带该带的余量，从这里就能看出来。
2. **渲染核验**（可选，需要 LibreOffice + pymupdf）：把导出的 .pptx 交给
   LibreOffice 渲染成 PDF，再逐段数文字占了**几行**、实际多宽。折行 = 盒宽不够
   = 第二行溢出盒底、压住下一段文字（用户看到的「压字」）。

输出是 JSON（stdout）。用法：
    python text-overflow-probe.py --root <repo> --work <tmpdir> [--render]
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import zipfile

# Windows 默认 stdout 是 GBK，NBSP（U+00A0）编不出去就直接崩。
# 输出是 JSON，强制 UTF-8。
try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:  # noqa: BLE001 - 老解释器没有 reconfigure
    pass

FONT = "Arial, 'Liberation Sans', sans-serif"

# (id, 文本, 字号px, 字重, x, y)
#
# 分页且**同一列**（x 相同）的两个案例之间留足 260px 以上的间距：
# 归属判据是「基线落在哪个案例的窗口里」，折行产生的第二行会落到基线下方
# 约 1.2em 处 —— 挨得近就会落到隔壁案例的窗口里，把「折行」这条信号冲掉。
#
# 案例里除了「整段一个 run」的写法，还要带上**真实稿里更常见的写法**：
# 一个 <text> 里混着不同字号/字距的 <tspan> —— 导出会把它拆成好几个 run，
# 于是「中西文自动间距」落在 **run 之间**，只算 run 内会漏掉。
CASES = [
    ('mixed-title',   '三条主线：运力 · 调度 · 乘客引导', 60, '700', 98, 140),
    ('mixed-metric',  '2分15秒', 104, '700', 144, 360),
    ('mixed-count',   '3条', 104, '700', 1324, 640),
    ('mixed-tail',    '运力 · 调度 · 乘客引导', 39, '400', 98, 860),
    ('mixed-label',   '主线 01 · 运力', 26, '400', 98, 980),
    ('ctrl-latin',    'City Rail Transit Report 2026', 39, '400', 98, 160),
    ('ctrl-cjk',      '全年运营核心成果回顾总结', 39, '400', 98, 420),
    ('probe-cjk-a',   '全年运营核心成果回顾总', 39, '400', 98, 680),
    ('probe-mixed-a', '2分15', 104, '700', 144, 300),
]
# 案例分页：同一列的案例按基线排开，窗口才不会被折行串掉
PAGES = [
    ['mixed-title', 'mixed-metric', 'mixed-count', 'mixed-tail', 'mixed-label'],
    ['ctrl-latin', 'ctrl-cjk', 'probe-cjk-a', 'probe-mixed-a'],
]

# ── 真实稿里出现过的写法（各自单独一页，避免两个案例抢同一列） ──────────────
#
# mixed-runs：一个 <text> 里混着不同字号/字距的 <tspan>，导出会拆成好几个 run，
# 「中西文自动间距」落在 **run 之间**。真实稿：'2 分 15 秒'（大数字 + 小汉字）。
MIXED_RUNS_SVG = (
    '  <g id="mixed-runs" data-pptx-bounds="200 414 1700 457">\n'
    '    <text x="200" y="700" font-size="286" font-weight="700" '
    'font-family="%s" fill="#1E293B">3'
    '<tspan font-size="38.9"> 分</tspan>'
    '<tspan letter-spacing="-73.45"> 15</tspan>'
    '<tspan font-size="38.9"> 秒</tspan>'
    '</text>\n'
    '  </g>\n'
)

# mixed-nbsp：真实稿用的不是普通空格，是 **不换行空格 U+00A0**，而且给
# 大数字那一个 run 加了**负字距**。渲染器（LibreOffice）既不套用负字距，
# 又在没有 CJK 字体时把 NBSP 画成两个空格字形（西文字体一个 + 中文字体一个），
# 两头都比估算器算的宽 —— 估算器按 PowerPoint 语义扣了负字距、按 Arial 的
# NBSP 进宽（0.278em），于是盒子比实渲染窄一大截，文字折行压住下面一段。
NBSP = chr(160)  # 不换行空格：真实稿里模型写的是它，不是普通空格

MIXED_NBSP_SVG = (
    '  <g id="mixed-nbsp" data-pptx-bounds="200 414 1700 457">\n'
    '    <text x="200" y="700" font-size="286" font-weight="700" '
    'font-family="%s" fill="#1E293B">7'
    '<tspan font-size="38.9">' + NBSP + '分</tspan>'
    '<tspan letter-spacing="-73.45">' + NBSP + '30</tspan>'
    '<tspan font-size="38.9">' + NBSP + '秒</tspan>'
    '</text>\n'
    '  </g>\n'
)

# 空白字符对照组：同一个字母串，只差中间的空白是普通空格还是 NBSP。
# 用来量「渲染器到底把空白画多宽」——估算器必须按宽的那一侧取值。
CTRL_SPACE_SVG = (
    '  <g id="ctrl-space" data-pptx-bounds="98 125 1700 160">\n'
    '    <text x="98" y="200" font-size="100" font-weight="400" '
    'font-family="%s" fill="#1E293B">A B</text>\n'
    '  </g>\n'
)
CTRL_NBSP_SVG = (
    '  <g id="ctrl-nbsp" data-pptx-bounds="98 485 1700 160">\n'
    '    <text x="98" y="560" font-size="100" font-weight="400" '
    'font-family="%s" fill="#1E293B">A' + NBSP + 'B</text>\n'
    '  </g>\n'
)

LOCK = """<!-- ppt-master-schema: spec-lock/v1 -->
# Execution Lock

## canvas
- viewBox: 0 0 1920 1080
- format: Landscape Banner

## communication
- primary_language: zh-Hans
- audience: 管理层
- objective: 文本盒宽的夹具
- core_message: 中西文混排时盒子不能窄
- consumption_mode: briefing

## mode
- mode: briefing

## visual_style
- visual_style: swiss-minimal

## colors
- bg: #FFFFFF
- primary: #1E293B
- accent: #2F80ED
- text: #1E293B
- secondary_text: #5A6B82
- divider: #D7DEE8

## typography
- font_family: Arial, PingFang SC, Microsoft YaHei, sans-serif
- title_family: Arial, PingFang SC, Microsoft YaHei, sans-serif
- body_family: Arial, PingFang SC, Microsoft YaHei, sans-serif
- body: 26
- title: 60

## icons
- library: none
- inventory: none

## page_rhythm
- P01: anchor

## pptx_structure
- mode: flat

## forbidden
- `mask`, `<style>`, `class`, external CSS, `<foreignObject>`, `textPath`, `@font-face`, `<animate*>`, `<set>`, `<script>` / event attributes, `<iframe>`
"""

SOFFICE_CANDIDATES = [
    r'C:\Program Files\LibreOffice\program\soffice.exe',
    r'C:\Program Files (x86)\LibreOffice\program\soffice.exe',
    '/Applications/LibreOffice.app/Contents/MacOS/soffice',
    '/usr/bin/soffice',
    '/usr/bin/libreoffice',
]

# 单独成页的「写法」案例：SVG 片段 + 案例元信息
#
# 每个案例**独占一页**（空白对照组除外）：归属判据是「页 + 列(x) + 基线窗口」，
# 同一页里两个大字号案例一旦挨得近，渲染出来会挤在同一行，量出来的就分不清
# 是谁的字了。空白对照组那两个挨得近也不要紧 —— 100px 的字折行后第二行仍在
# 自己的窗口里。
EXTRA_CASES = [
    {
        'id': 'mixed-runs', 'page': 3, 'text': '3 分 15 秒', 'size': 286,
        'weight': '700', 'x': 200, 'y': 700, 'svg': MIXED_RUNS_SVG,
    },
    {
        'id': 'mixed-nbsp', 'page': 4, 'text': '7' + NBSP + '分' + NBSP + '30' + NBSP + '秒',
        'size': 286, 'weight': '700', 'x': 200, 'y': 700, 'svg': MIXED_NBSP_SVG,
    },
    {
        'id': 'ctrl-space', 'page': 5, 'text': 'A B', 'size': 100,
        'weight': '400', 'x': 98, 'y': 200, 'svg': CTRL_SPACE_SVG,
    },
    {
        'id': 'ctrl-nbsp', 'page': 5, 'text': 'A' + NBSP + 'B', 'size': 100,
        'weight': '400', 'x': 98, 'y': 560, 'svg': CTRL_NBSP_SVG,
    },
]


def build_svg(case_ids) -> str:
    by_id = {c[0]: c for c in CASES}
    parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" '
        'data-pptx-page-role="cover" font-family="%s">\n'
        '  <rect id="page-background" data-pptx-role="background" x="0" y="0" '
        'width="1920" height="1080" fill="#FFFFFF"/>\n' % FONT
    ]
    for ident in case_ids:
        _ident, text, size, weight, x, y = by_id[ident]
        parts.append(
            '  <g id="%s" data-pptx-bounds="%d %d 1700 %d">\n'
            '    <text x="%d" y="%d" font-size="%d" font-weight="%s" '
            'font-family="%s" fill="#1E293B">%s</text>\n'
            '  </g>\n' % (ident, x, y - size, int(size * 1.6), x, y, size, weight,
                         FONT, text)
        )
    parts.append('</svg>\n')
    return ''.join(parts)


def build_extra_svg(cases) -> str:
    """一页只放同一组的「写法」案例（见 EXTRA_CASES 的说明）。"""
    parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" '
        'data-pptx-page-role="cover" font-family="%s">\n'
        '  <rect id="page-background" data-pptx-role="background" x="0" y="0" '
        'width="1920" height="1080" fill="#FFFFFF"/>\n' % FONT
    ]
    for case in cases:
        parts.append(case['svg'] % FONT)
    parts.append('</svg>\n')
    return ''.join(parts)


def spawn_python() -> str:
    """找一个**能再拉起子进程**的解释器。

    LibreOffice 自带的 python 启动器把 ``sys.executable`` 指到 python-core 的
    **目录**上（不是可执行文件），拿它去 spawn 会得到 WinError 5。真解释器在
    目录下的 bin/python.exe。
    """
    exe = sys.executable
    if exe and os.path.isfile(exe):
        return exe
    for rel in (os.path.join('bin', 'python.exe'), os.path.join('bin', 'python3')):
        cand = os.path.join(exe or '', rel)
        if os.path.isfile(cand):
            return cand
    return exe


def run_pm(scripts: str, args, timeout=180):
    proc = subprocess.run(
        [spawn_python(), os.path.join(scripts, 'project_manager.py')] + list(args),
        capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=timeout,
    )
    return proc.returncode, (proc.stdout or '') + '\n' + (proc.stderr or '')


def init_project(scripts: str, base: str, name: str) -> str:
    """走上游自己的 init + scaffold 流程（和生产链一致）。"""
    os.makedirs(base, exist_ok=True)
    code, out = run_pm(scripts, ['init', name, '--dir', base, '--format', 'banner'])
    m = re.search(r'Project created:\s*(.+)$', out, re.M)
    if not m:
        raise RuntimeError('project init failed: ' + out[-600:])
    project = m.group(1).strip().replace('\r', '')
    for sub in ('scaffold-spec', 'scaffold-lock'):
        code, out = run_pm(scripts, [sub, project])
        if code != 0:
            raise RuntimeError('%s failed: %s' % (sub, out[-600:]))
    return project


def export_pptx(scripts: str, project: str, source='mypages'):
    """走上游的诊断出口（-s 指向别的源目录）：免 spec_lock、免终检闸门。

    转换路径与发布导出**完全相同**（同一套宽度估算），只是不套发布闸门。
    """
    proc = subprocess.run(
        [spawn_python(), os.path.join(scripts, 'svg_to_pptx.py'), project,
         '-s', source, '--pptx-structure', 'flat'],
        capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=300,
    )
    out = (proc.stdout or '') + '\n' + (proc.stderr or '')
    m = re.search(r'\[PPTX\]\s*(.+)$', out, re.M)
    pptx = m.group(1).strip() if m else None
    if not pptx or not os.path.exists(pptx):
        raise RuntimeError('export failed: ' + out[-1200:])
    return pptx


def read_shapes(pptx: str):
    """从 PPTX 里读每个文本形状的盒宽（px）、文本与所在页。"""
    out = []
    with zipfile.ZipFile(pptx) as z:
        names = sorted(n for n in z.namelist() if re.match(r'ppt/slides/slide\d+\.xml$', n))
        for page_no, name in enumerate(names):
            xml = z.read(name).decode('utf-8')
            for sp in re.findall(r'<p:sp>.*?</p:sp>', xml, re.S):
                text = ''.join(re.findall(r'<a:t[^>]*>(.*?)</a:t>', sp, re.S))
                if not text.strip():
                    continue
                ext = re.search(r'<a:ext cx="(\d+)" cy="(\d+)"', sp)
                if not ext:
                    continue
                out.append({
                    'page': page_no,
                    'text': text,
                    'w_px': round(int(ext.group(1)) / 9525, 2),
                    'h_px': round(int(ext.group(2)) / 9525, 2),
                })
    return out


def find_soffice():
    for cand in SOFFICE_CANDIDATES:
        if os.path.exists(cand):
            return cand
    return None


def render_pdf(pptx: str, outdir: str):
    soffice = find_soffice()
    if not soffice:
        return None, 'LibreOffice 未安装'
    env = dict(os.environ)
    env.pop('PYTHONHOME', None)
    env.pop('PYTHONPATH', None)
    try:
        subprocess.run(
            [soffice, '--headless', '--norestore', '--convert-to', 'pdf',
             '--outdir', outdir, pptx],
            capture_output=True, text=True, env=env, timeout=300,
        )
    except Exception as exc:  # noqa: BLE001 - 渲染是可选能力
        return None, 'LibreOffice 渲染失败：%s' % exc
    pdf = os.path.join(outdir, os.path.splitext(os.path.basename(pptx))[0] + '.pdf')
    return (pdf, '') if os.path.exists(pdf) else (None, 'LibreOffice 没有产出 PDF')


def measure_lines(pdf: str):
    """读出渲染后的每一行：页、文本、字号、左端 x、右端 x、基线 y（画布像素）。"""
    import pymupdf
    doc = pymupdf.open(pdf)
    lines = []
    for page_no, page in enumerate(doc):
        scale = 1920.0 / page.rect.width
        for blk in page.get_text('dict')['blocks']:
            if blk.get('type') != 0:
                continue
            for line in blk['lines']:
                txt = ''.join(sp['text'] for sp in line['spans'])
                if not txt.strip():
                    continue
                size = line['spans'][0]['size'] * scale
                lines.append({
                    'page': page_no,
                    'text': txt,
                    'size': round(size, 1),
                    'x0': round(line['bbox'][0] * scale, 1),
                    'x1': round(line['bbox'][2] * scale, 1),
                    # 基线 ≈ 行顶 + 0.78em（中文行顶到基线的经验值）
                    'baseline': round(line['bbox'][1] * scale + size * 0.78, 1),
                })
    return lines


def squash(text: str) -> str:
    return ''.join(str(text or '').split())


def find_shape(shapes, page_no, text):
    """按页找文本形状：**先精确匹配，再退回去空白匹配**。

    精确优先是必须的：普通空格与 NBSP 去掉空白后长得一模一样（「A B」与
    「A B」），只用去空白匹配会把两个对照组认成同一个。
    """
    same_page = [s for s in shapes if s['page'] == page_no]
    for s in same_page:
        if s['text'] == text:
            return s
    for s in same_page:
        if squash(s['text']) == squash(text):
            return s
    return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    parser.add_argument('--work', required=True)
    parser.add_argument('--render', action='store_true')
    args = parser.parse_args()

    scripts = os.path.join(args.root, 'vendor', 'ppt-master-main', 'skills', 'ppt-master', 'scripts')
    if os.path.isdir(args.work):
        shutil.rmtree(args.work, ignore_errors=True)
    os.makedirs(args.work, exist_ok=True)

    project = init_project(scripts, os.path.join(args.work, 'projects'), 'overflow_fixture')
    with open(os.path.join(project, 'spec_lock.md'), 'w', encoding='utf-8', newline='\n') as fh:
        fh.write(LOCK)
    pages = os.path.join(project, 'mypages')
    os.makedirs(pages, exist_ok=True)
    for i, ids in enumerate(PAGES):
        with open(os.path.join(pages, '%02d_overflow.svg' % (i + 1)), 'w', encoding='utf-8') as fh:
            fh.write(build_svg(ids))
    # 「写法」案例：每个页号一组，一组一页
    extra_pages = {}
    for case in EXTRA_CASES:
        extra_pages.setdefault(case['page'], []).append(case)
    for page_no, group in sorted(extra_pages.items()):
        with open(os.path.join(pages, '%02d_overflow.svg' % page_no), 'w', encoding='utf-8') as fh:
            fh.write(build_extra_svg(group))

    pptx = export_pptx(scripts, project)
    shapes = read_shapes(pptx)

    cases = []
    for page_no, ids in enumerate(PAGES):
        for ident in ids:
            _ident, text, size, weight, x, y = next(c for c in CASES if c[0] == ident)
            shape = find_shape(shapes, page_no, text)
            cases.append({
                'id': ident, 'text': text, 'size': size, 'weight': weight,
                'page': page_no, 'x': x, 'y': y,
                'box': shape['w_px'] if shape else None,
            })
    for case in EXTRA_CASES:
        shape = find_shape(shapes, case['page'] - 1, case['text'])
        entry = {k: case[k] for k in ('id', 'text', 'size', 'weight', 'x', 'y')}
        entry['page'] = case['page'] - 1
        entry['box'] = shape['w_px'] if shape else None
        cases.append(entry)

    report = {'pptx': pptx, 'cases': cases, 'render': {'ok': False, 'reason': '未要求渲染', 'lines': {}}}

    if args.render:
        pdf, reason = render_pdf(pptx, args.work)
        if not pdf:
            report['render'] = {'ok': False, 'reason': reason, 'lines': {}}
        else:
            try:
                lines = measure_lines(pdf)
            except Exception as exc:  # noqa: BLE001 - pymupdf 缺失也是可选能力
                report['render'] = {'ok': False, 'reason': 'PDF 读取失败：%s' % exc, 'lines': {}}
            else:
                # 归属：**按页 + 按列（x 相同的一组）+ 按基线窗口**。
                # 同列的案例按基线排开，每个案例的窗口到下一案例的窗口起点为止 ——
                # 这样「折行产生的第二行」仍然算在被折的那一段头上，不会串到隔壁。
                per_case = {case['id']: 0 for case in cases}
                widths = {case['id']: 0.0 for case in cases}
                columns = {}
                for case in cases:
                    columns.setdefault((case['page'], case['x']), []).append(case)
                for column in columns.values():
                    column.sort(key=lambda c: c['y'])
                    for i, case in enumerate(column):
                        top = case['y'] - case['size'] * 0.75
                        bottom = (
                            column[i + 1]['y'] - column[i + 1]['size'] * 0.75
                            if i + 1 < len(column) else None
                        )
                        for line in lines:
                            if line['page'] != case['page']:
                                continue
                            # x 容差只容得下字体的左边距（实测 1~3px），不能宽到
                            # 把同一页其它列的文字也吸进来。
                            if abs(line['x0'] - case['x']) > max(10.0, case['size'] * 0.15):
                                continue
                            if line['baseline'] < top:
                                continue
                            if bottom is not None and line['baseline'] >= bottom:
                                continue
                            per_case[case['id']] += 1
                            widths[case['id']] = max(widths[case['id']], line['x1'] - line['x0'])
                report['render'] = {
                    'ok': True, 'reason': '', 'lines': per_case, 'widths': widths,
                }

    json.dump(report, sys.stdout, ensure_ascii=False)
    sys.stdout.write('\n')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        json.dump({'error': str(exc)}, sys.stdout, ensure_ascii=False)
        sys.stdout.write('\n')
        sys.exit(1)
