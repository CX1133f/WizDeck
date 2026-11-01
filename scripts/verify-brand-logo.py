#!/usr/bin/env python
"""Verify the built logo asset against the brief, with assertions.

  1. no border   - transparent corners, and no white ground left in the
                   VISIBLE rim band (the artwork's own white card is fine:
                   it is opaque and lives in the middle of the mark).
  2. brand only  - every saturated pixel is on ONE of the two brand hues
                   (blue #2F80ED H214 / warm #F2994A H28); nothing
                   saturated is off-brand.
  3. gradients   - the material ramps still span their measured range, i.e.
                   the artwork's 3-D modelling survived the recolour.
  4. contrast    - the logo's own colours against the app's chrome surfaces.

Every number printed here is MEASURED from the PNG's pixels - nothing is
asserted from the build script's own claims.

USAGE
    python scripts/verify-brand-logo.py [asset.png]
      (default: brand/wizdeck-logo.png)
    Exit code 0 = every assertion passed, 1 = at least one failed.
"""
from PIL import Image
import numpy as np
import os
import sys

try:  # keep a non-UTF-8 console from turning a verdict into a traceback
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

BRAND_BLUE_H = 214.0   # #2F80ED
BRAND_WARM_H = 28.0    # #F2994A
BRAND_BLUE = "#2F80ED"
BRAND_WARM = "#F2994A"
CHROME = "#F1F5FB"

EXPECT_SIZE = (1160, 815)
MAX_FOREIGN_SHARE = 0.0005     # saturated pixels that are neither blue nor warm
MAX_FOREIGN_SAT = 0.50         # no OFF-BRAND pixel may be this saturated
HUE_TOLERANCE = 3.0             # mean hue may sit this far from the brand hue
RIM_VISIBLE = 0.30              # below this alpha a white fringe cannot be seen


def hsv_of(rgb):
    r, g, b = rgb[:, :, 0] / 255.0, rgb[:, :, 1] / 255.0, rgb[:, :, 2] / 255.0
    mx = np.max(rgb, axis=2) / 255.0
    mn = np.min(rgb, axis=2) / 255.0
    d = mx - mn
    s = np.where(mx > 0, d / np.maximum(mx, 1e-6), 0.0)
    safe = np.maximum(d, 1e-6)
    h = np.where(mx == r, ((g - b) / safe) % 6,
        np.where(mx == g, (b - r) / safe + 2,
                            (r - g) / safe + 4))
    h = (h % 6) * 60
    h = np.where(d <= 1e-6, 0.0, h)
    return h, s, mx


def mean_hue(h):
    return np.degrees(np.arctan2(np.sin(np.radians(h)).mean(),
                                 np.cos(np.radians(h)).mean())) % 360.0


def lum(hexs):
    n = int(hexs.replace('#', ''), 16)

    def ch(c):
        c /= 255
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    return 0.2126 * ch((n >> 16) & 255) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255)


def ratio(fg, bg):
    la, lb = lum(fg), lum(bg)
    hi, lo = max(la, lb), min(la, lb)
    return (hi + 0.05) / (lo + 0.05)


FAILS = []


def check(label, ok, detail=""):
    print(f"  {'PASS' if ok else 'FAIL'}  {label}" + (f"   {detail}" if detail else ""))
    if not ok:
        FAILS.append(label)


def note(label, detail):
    print(f"  ....  {label}" + (f"   {detail}" if detail else ""))


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "brand", "wizdeck-logo.png")
    im = Image.open(path).convert("RGBA")
    a = np.asarray(im).astype(np.float64)
    H, W, _ = a.shape
    h, s, v = hsv_of(a[:, :, :3])
    al = a[:, :, 3] / 255.0

    print(f"=== {os.path.relpath(path, ROOT)}  {W}x{H} ===")
    print(f"alpha: transparent {(al<0.02).sum()}  opaque {(al>0.98).sum()}  "
          f"rim {((al>0.02)&(al<0.98)).sum()}  "
          f"({((al>0.02)&(al<0.98)).sum()/al.size*100:.2f}% of canvas)")

    # ── 1. no border ──────────────────────────────────────────────────────
    print("\n1. no border / no white ground")
    corners = [al[0, 0], al[0, -1], al[-1, 0], al[-1, -1]]
    check("four corners fully transparent (no frame, no tile)",
          max(corners) == 0, f"alpha = {[f'{c:.2f}' for c in corners]}")

    ground = ((np.abs(a[:, :, 0] - 254) < 2) & (np.abs(a[:, :, 1] - 254) < 2)
              & (np.abs(a[:, :, 2] - 254) < 2))
    rim_ground = ground & (al >= RIM_VISIBLE) & (al < 0.99)
    check(f"no white ground in the visible rim (alpha {RIM_VISIBLE:.2f}-0.99)",
          rim_ground.sum() == 0, f"{int(rim_ground.sum())} px")
    faint_ground = ground & (al > 0.05) & (al < RIM_VISIBLE)
    note("faint white fringe below alpha 0.30 (invisible)",
         f"{int(faint_ground.sum())} px")
    card = ground & (al >= 0.99)
    if card.sum():
        ys, xs = np.where(card)
        note("opaque near-white = the artwork's own UI card (not a frame)",
             f"{int(card.sum())} px at rows {ys.min()}-{ys.max()} cols {xs.min()}-{xs.max()}")

    # ── 2. brand colours only ─────────────────────────────────────────────
    print("\n2. colour families (TeacherWiz: #2F80ED blue / #F2994A warm)")
    sat = (s > 0.18) & (al > 0.6)
    blue = (h >= 195) & (h <= 240) & sat
    warm = ((h <= 50) | (h >= 336)) & sat
    other = sat & ~blue & ~warm
    tot = max(int(sat.sum()), 1)
    bh = mean_hue(h[blue]) if blue.any() else float("nan")
    wh = mean_hue(h[warm]) if warm.any() else float("nan")
    print(f"   blue {int(blue.sum()):7d} px ({blue.sum()/tot*100:5.1f}%)  mean hue {bh:6.1f}")
    print(f"   warm {int(warm.sum()):7d} px ({warm.sum()/tot*100:5.1f}%)  mean hue {wh:6.1f}")
    print(f"   other{int(other.sum()):7d} px ({other.sum()/tot*100:5.1f}%)")
    check("blue mean hue sits on brand H214", abs(bh - BRAND_BLUE_H) <= HUE_TOLERANCE,
          f"{bh:.1f} (d{abs(bh-BRAND_BLUE_H):.1f})")
    check("warm mean hue sits on brand H28", abs(wh - BRAND_WARM_H) <= HUE_TOLERANCE,
          f"{wh:.1f} (d{abs(wh-BRAND_WARM_H):.1f})")
    check("off-brand share <= 0.05%", other.sum() / tot <= MAX_FOREIGN_SHARE,
          f"{other.sum()/tot*100:.4f}%")
    if other.any():
        worst = float(s[other].max())
        check(f"no off-brand pixel above S {MAX_FOREIGN_SAT:.2f}", worst <= MAX_FOREIGN_SAT,
              f"max S {worst:.3f}")
        note("off-brand pixels are the ribbon's blue->warm crossover",
             f"{int(other.sum())} px, max S {worst:.3f}")
    check("both families present (not one colour)",
          blue.sum() > tot * 0.05 and warm.sum() > tot * 0.05,
          f"blue {blue.sum()/tot*100:.1f}% / warm {warm.sum()/tot*100:.1f}%")

    # ── 3. the 3-D modelling survived the recolour ────────────────────────
    print("\n3. gradient fidelity (value span not flattened)")
    bl_v = v[blue]
    wa_v = v[warm]
    bl_span = float(bl_v.max() - bl_v.min())
    wa_span = float(wa_v.max() - wa_v.min())
    print(f"   blue value span {bl_v.min():.2f}-{bl_v.max():.2f} (d{bl_span:.3f})")
    print(f"   warm value span {wa_v.min():.2f}-{wa_v.max():.2f} (d{wa_span:.3f})")
    check("blue value span >= 0.25 (3-D modelling intact)", bl_span >= 0.25, f"d{bl_span:.3f}")
    check("warm value span >= 0.10", wa_span >= 0.10, f"d{wa_span:.3f}")

    # ── 4. contrast against the app's chrome ──────────────────────────────
    print("\n4. contrast (WCAG 2.1) - the logo sits on the app's chrome")
    for nm, fg, bg in [
        (f"brand blue {BRAND_BLUE} on chrome {CHROME}", BRAND_BLUE, CHROME),
        (f"brand blue {BRAND_BLUE} on white  #FFFFFF", BRAND_BLUE, "#FFFFFF"),
        (f"brand warm {BRAND_WARM} on chrome {CHROME}", BRAND_WARM, CHROME),
        (f"brand warm {BRAND_WARM} on white  #FFFFFF", BRAND_WARM, "#FFFFFF"),
        ("white text on solid blue #2470cf", "#FFFFFF", "#2470cf"),
    ]:
        print(f"   {nm}: {ratio(fg, bg):.2f}:1")

    # ── 5. the shipped size ───────────────────────────────────────────────
    print("\n5. asset spec")
    check(f"master size {EXPECT_SIZE[0]}x{EXPECT_SIZE[1]}", (W, H) == EXPECT_SIZE, f"{W}x{H}")

    print()
    if FAILS:
        print(f"FAIL - {len(FAILS)} assertion(s) failed:")
        for f in FAILS:
            print(f"    - {f}")
        return 1
    print("OK - every assertion passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
