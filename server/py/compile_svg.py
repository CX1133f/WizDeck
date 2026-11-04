#!/usr/bin/env python3
"""WizDeck-PPT · SVG 目录 → 原生可编辑 PPTX

直接调用 vendored ppt-master 的 `create_pptx_with_native_svg`：
页面里的 <text>/<rect>/<path> 会变成真文本、真形状；
带 data-pptx-replace-with 的组在 --native-objects 下变成真表格 / 真图表 / 真公式。

用法：
    python compile_svg.py --input <svg_dir> --output <out.pptx> [--native-objects]

输出最后一行是 JSON（供 Node 桥解析）：
    {"ok": true, "output": "...", "slides": 4, "bytes": 12345}
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
SCRIPTS = ROOT / "vendor" / "ppt-master-main" / "skills" / "ppt-master" / "scripts"
if str(SCRIPTS) not in sys.path:
    sys.path.insert(0, str(SCRIPTS))

from svg_to_pptx.pptx_package.builder import create_pptx_with_native_svg  # noqa: E402


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Compile contract SVGs into native PPTX")
    ap.add_argument("--input", required=True, help="Directory containing NN_*.svg files")
    ap.add_argument("--output", required=True, help="Output .pptx path")
    ap.add_argument("--width", type=int, default=1920)
    ap.add_argument("--height", type=int, default=1080)
    ap.add_argument("--native-objects", action="store_true",
                    help="Replace chart/table markers with native PowerPoint objects")
    ap.add_argument("--resource-root", default="",
                    help="Root the external image references may live under "
                         "(default: the SVG input directory). Upstream resolves "
                         "`../images/x.png` relative to the owning SVG and "
                         "requires the result to stay inside the project root.")
    ap.add_argument("--transition", default="none")
    ap.add_argument("--doc-title", default="",
                    help="Write this into the package's dc:title (document "
                         "property). Upstream leaves dc:title blank unless "
                         "metadata is supplied, and the reader then falls back "
                         "to a generic name.")
    ap.add_argument("--notes-file", default="",
                    help="JSON file mapping SVG stem → speaker notes markdown")
    args = ap.parse_args(argv)

    src = Path(args.input).resolve()
    out = Path(args.output).resolve()
    notes = None
    if args.notes_file:
        try:
            notes = json.loads(Path(args.notes_file).read_text(encoding="utf-8"))
        except Exception as exc:
            print(json.dumps({"ok": False, "error": f"notes file unreadable: {exc}"}))
            return 2
        if not isinstance(notes, dict):
            print(json.dumps({"ok": False, "error": "notes file must contain a JSON object"}))
            return 2
        notes = {str(k): str(v) for k, v in notes.items() if str(v or "").strip()}

    def slide_key(p: Path) -> tuple:
        m = re.match(r"(\d+)", p.name)
        return (int(m.group(1)) if m else 10**9, p.name.lower())

    svg_files = sorted((p for p in src.glob("*.svg") if p.is_file()), key=slide_key)
    if not svg_files:
        print(json.dumps({"ok": False, "error": f"no .svg under {src}"}))
        return 2
    out.parent.mkdir(parents=True, exist_ok=True)

    try:
        resource_root = Path(args.resource_root).resolve() if args.resource_root else src
        ok = create_pptx_with_native_svg(
            svg_files,
            out,
            resource_root=resource_root,
            expected_viewbox=f"0 0 {args.width} {args.height}",
            pptx_structure="flat",
            transition=args.transition,
            native_objects=args.native_objects,
            notes=notes,
            enable_notes=True,
            doc_metadata=({"title": args.doc_title} if args.doc_title else None),
            verbose=False,
        )
    except Exception as exc:  # 把转换器的异常原样交给桥，不吞
        print(json.dumps({"ok": False, "error": f"{type(exc).__name__}: {exc}"}))
        return 1

    if not ok or not out.is_file():
        print(json.dumps({"ok": False, "error": "converter reported failure"}))
        return 1
    print(json.dumps({
        "ok": True,
        "output": str(out),
        "slides": len(svg_files),
        "bytes": out.stat().st_size,
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
