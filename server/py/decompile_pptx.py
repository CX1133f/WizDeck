#!/usr/bin/env python3
"""PPTX -> one self-contained SVG per slide, for browser-side editing.

Uses the vendored ppt-master ``pptx_to_svg`` converter. Images are base64
inlined (``embed_images=True``) and inherited master/layout shapes are
flattened (``inheritance_mode="flat"``), so every emitted SVG is standalone and
can be handed straight to WizDeck's SVG importer.

Usage:
    python decompile_pptx.py --input deck.pptx --output out_dir [--strict]

Writes:
    out_dir/svg/slide_NN.svg      (flat view, images inlined)
    out_dir/manifest.json         (what the Node bridge reads)

The last line on stdout is a compact JSON status line for the bridge.
"""

from __future__ import annotations

import argparse
import json
import sys
import traceback
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[2] / "vendor" / "ppt-master-main" / "skills" / "ppt-master" / "scripts"
sys.path.insert(0, str(SCRIPTS))

from pptx_to_svg import convert_pptx_to_svg  # noqa: E402
from pptx_to_svg.converter import ConvertOptions  # noqa: E402


def emit(payload: dict) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Convert PPTX to flat standalone SVGs")
    parser.add_argument("--input", required=True, help="Source .pptx")
    parser.add_argument("--output", required=True, help="Output directory")
    parser.add_argument("--strict", action="store_true", help="Stop on the first unsupported construct")
    args = parser.parse_args(argv)

    src = Path(args.input).resolve()
    out = Path(args.output).resolve()
    if not src.is_file():
        emit({"ok": False, "error": "input file not found", "input": str(src)})
        return 2
    out.mkdir(parents=True, exist_ok=True)

    try:
        result = convert_pptx_to_svg(
            src,
            output_dir=out,
            options=ConvertOptions(
                embed_images=True,
                inheritance_mode="flat",
                strict=args.strict,
            ),
        )
    except Exception as exc:  # noqa: BLE001 - the bridge turns this into JSON
        emit({
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}",
            "trace": traceback.format_exc(limit=8),
        })
        return 1

    svg_dir = out / "svg"
    slides = []
    for art in result.slides:
        path = svg_dir / f"slide_{art.index:02d}.svg"
        if not path.is_file():
            # Flat-mode converter normally writes; fall back to the artifact text.
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(art.svg, encoding="utf-8")
        slides.append({
            "index": art.index,
            "name": f"slide_{art.index:02d}",
            "file": str(path.relative_to(out)).replace("\\", "/"),
            "bytes": path.stat().st_size,
        })

    warnings = []
    for diag in getattr(result, "diagnostics", ()) or ():
        severity = str(getattr(diag, "severity", "")).lower()
        if severity in {"warning", "error"}:
            code = getattr(diag, "code", "") or "diagnostic"
            message = getattr(diag, "message", "") or ""
            warnings.append(f"{code}: {message}".strip(": "))
        if len(warnings) >= 20:
            break

    width, height = result.canvas_px
    note_by_index = {
        note.slide_index: note.markdown
        for note in (getattr(result, "speaker_notes", ()) or ())
    }
    notes = [note_by_index.get(art.index, "") for art in result.slides]

    manifest = {
        "ok": True,
        "canvas": {"width": round(float(width), 2), "height": round(float(height), 2)},
        "slides": slides,
        "notes": notes,
        "warnings": warnings,
        "output": str(out),
    }
    (out / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    emit({"ok": True, "slides": len(slides), "output": str(out)})
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
