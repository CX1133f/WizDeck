#!/usr/bin/env python
"""Build the WizDeck logo asset set from the original artwork.

USER'S BRIEF
  1. 不要边框      — no border/frame: the flat white ground around the artwork
                     goes, leaving a clean anti-aliased alpha edge.
  2. 将此作为logo   — this artwork IS the logo.
  3. 优化色彩元素   — the colour ELEMENTS are optimised, not the shapes.
  4. 与TeacherWiz色彩主题保持一致 — pull every hue onto the TeacherWiz palette.

COLOUR PLAN (measured, not guessed — see the commentary at each step)
  Source artwork: blue ramp L 0.36→0.90, H 207→232; orange ramp L 0.52→0.90, H 7→43.
  TeacherWiz palette (slides/src/brand.ts — the single source of truth):
    blue   #2F80ED main · #1c5bab deep · #8AB4F0 light
    orange #F2994A warm · #d97e30 deep · #A8530F warm-ink · #F8C89B soft

  Keep each pixel's LIGHTNESS/SATURATION structure (that carries the 3-D
  shading); remap HUE onto the brand hue; re-anchor the lightness ramp onto
  the brand family's own span.

SILHOUETTE
  The artwork is a painted region on a flat white ground. Its own white UI card
  is ENCLOSED by saturated blue, so "components of painted pixels, holes
  filled" recovers the artwork exactly and drops the ground plus its shadow
  smear — the "border" the user asked to remove.

USAGE
    python scripts/build-brand-logo.py --src <path-to-original-artwork> \
                                       [--out brand] [--sheet <path>]

  --src    the original artwork (any format Pillow reads; the artwork handed
           to us was a JPEG that arrived with a .png extension).
  --out    where the asset set is written (default: <repo>/brand).
  --sheet  optional: also write the small-size readability sheet there.

  The asset set this produces:
    wizdeck-logo.png      1160×815  master, RGBA, transparent
    wizdeck-mark.png       512×360  主标记
    app-icon.png           256×180  应用图标
    topbar-mark.png         96×67  顶栏（24pt @2x）
    embed-favicon.png       64×45  嵌入页 favicon（32px @2x）
    wizdeck-logo-320.png   320×225  接入用 PNG（按 2x 屏幕密度）
    wizdeck-logo-240.png   240×169
    wizdeck-logo-160.png   160×112
    wizdeck-logo.webp      320×225  应用内嵌（base64，比 PNG 小 4 倍）

  The flat small-size mark (brand/wizdeck-mark.svg, brand/wizdeck-icon.svg) is
  hand-authored and lives beside these — it is NOT derived from the artwork.

  After changing the artwork: run this, then
    node scripts/sync-brand-assets.mjs
    node scripts/test-brand.mjs
"""
from PIL import Image
import numpy as np
import os
import argparse
from collections import deque

# ── the brand hues (slides/src/brand.ts) ────────────────────────────────────
BRAND_BLUE_H = 214.0   # #2F80ED
BRAND_WARM_H = 28.0    # #F2994A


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


def hsv_to_rgb(h, s, v):
    h = np.asarray(h, dtype=np.float64) % 360.0
    s = np.clip(np.asarray(s, dtype=np.float64), 0, 1)
    v = np.clip(np.asarray(v, dtype=np.float64), 0, 1)
    c = v * s
    hp = h / 60.0
    x = c * (1 - np.abs((hp % 2) - 1))
    z = np.zeros_like(c)
    conds = [hp < 1, (hp >= 1) & (hp < 2), (hp >= 2) & (hp < 3),
             (hp >= 3) & (hp < 4), (hp >= 4) & (hp < 5), hp >= 5]
    r = np.select(conds, [c, x, z, z, x, c])
    g = np.select(conds, [x, c, c, x, z, z])
    b = np.select(conds, [z, z, c, c, x, c])
    m = v - c
    return np.clip(np.stack([r + m, g + m, b + m], axis=-1) * 255.0, 0, 255)


def remap(v0, anchors):
    src = np.array([x[0] for x in anchors], dtype=np.float64)
    dst = np.array([x[1] for x in anchors], dtype=np.float64)
    return np.interp(v0, src, dst)


def box_blur(x, k):
    """Separable box blur. Works on 2-D (H,W) and 3-D (H,W,C) arrays."""
    x = np.asarray(x, dtype=np.float64)
    pad = k // 2
    # pad only the two spatial axes; a 3-D array must keep its channel axis
    pw = [(pad, pad), (pad, pad)] + ([(0, 0)] if x.ndim == 3 else [])
    p = np.pad(x, pw, mode="edge")
    c = np.cumsum(p, axis=0)
    z = np.zeros((1,) + c.shape[1:], dtype=c.dtype)
    c = np.concatenate([z, c], axis=0)
    x = (c[k:] - c[:-k]) / k
    c = np.cumsum(x, axis=1)
    z = np.zeros((c.shape[0], 1) + c.shape[2:], dtype=c.dtype)
    c = np.concatenate([z, c], axis=1)
    return (c[:, k:] - c[:, :-k]) / k


def components(mask):
    """All 4-connected components of a boolean mask (numpy, no scipy).
    Returns a list of (size, label_id) plus the label array."""
    H, W = mask.shape
    lab = np.zeros((H, W), dtype=np.int32)
    comps = []
    cur = 0
    for y0, x0 in np.argwhere(mask):
        if lab[y0, x0]:
            continue
        cur += 1
        n = 0
        dq = deque([(y0, x0)])
        lab[y0, x0] = cur
        while dq:
            y, x = dq.popleft()
            n += 1
            for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                yy, xx = y + dy, x + dx
                if 0 <= yy < H and 0 <= xx < W and mask[yy, xx] and not lab[yy, xx]:
                    lab[yy, xx] = cur
                    dq.append((yy, xx))
        comps.append((n, cur))
    return lab, comps


def fill_holes(mask):
    """Fill regions of `~mask` that are not connected to the image border."""
    H, W = mask.shape
    reach = np.zeros((H, W), dtype=bool)
    dq = deque()
    for x in range(W):
        for y in (0, H - 1):
            if not mask[y, x] and not reach[y, x]:
                reach[y, x] = True; dq.append((y, x))
    for y in range(H):
        for x in (0, W - 1):
            if not mask[y, x] and not reach[y, x]:
                reach[y, x] = True; dq.append((y, x))
    while dq:
        y, x = dq.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            yy, xx = y + dy, x + dx
            if 0 <= yy < H and 0 <= xx < W and not mask[yy, xx] and not reach[yy, xx]:
                reach[yy, xx] = True
                dq.append((yy, xx))
    return ~reach


# ══ the two brand materials ═════════════════════════════════════════════════
# Both keep the source's lightness/saturation STRUCTURE (that is what carries
# the 3-D shading) and only re-anchor hue + the lightness ramp onto the
# brand family's own ladder.

def brand_blue(hue, sat, val):
    """Source blue → TeacherWiz blue family (H210-226 around #2F80ED).

    BOTH ramps are keyed on the SOURCE's own value/saturation, never on each
    other. An earlier build keyed saturation off value, which squashed the
    pen cylinder flat: measured, the pen body's value span fell from 0.298 to
    0.071 and the window frame's from 0.380 to 0.157 — the artwork's whole
    3-D modelling was gone. Measured source: the vivid blue core sits at
    S 0.815 / V 0.965, and the brand's own blue is S 0.802 / V 0.929 — so the
    saturation is already on brand and only the value needs a gentle nudge.
    """
    H = np.clip(BRAND_BLUE_H + (hue - BRAND_BLUE_H) * 0.30, 210.0, 226.0)
    # value: source V 0.62 (the window's shaded lower layer) .. 1.00 (its lit
    # faces) → brand V 0.671 (#1c5bab) .. 0.941 (#8AB4F0)
    V = remap(val, [(0.55, 0.62), (0.75, 0.75), (0.965, 0.929), (1.00, 0.945)])
    # saturation: source S 0.332 (pale glass) .. 0.921 (vivid) → brand's own
    # 0.425 (#8AB4F0) .. 0.802 (#2F80ED)
    S = remap(sat, [(0.10, 0.10), (0.26, 0.26), (0.45, 0.48),
                    (0.65, 0.68), (0.815, 0.802), (0.92, 0.84), (1.00, 0.86)])
    # ── RIBBON STITCHING ────────────────────────────────────────────────
    # The source's ribbon loses saturation on the way from blue to warm
    # (measured S 0.82 → 0.44 → 0.32 → 0.58 → 0.69). Copying that dip
    # faithfully leaves a grey-purple mud stripe across the ribbon; ignoring
    # it leaves a hard edge where the hue flips (measured S 0.49 → 0.79).
    # So: a saturation FLOOR that climbs with the hue, applied only to
    # violet-leaning pixels that are not pale surfaces (source S ≥ 0.40 —
    # the glass sheet, the thumbnail sky and the pen's highlights all sit
    # below that and stay untouched).
    floor = 0.62 + np.clip((hue - 215.0) / 45.0, 0, 1) * 0.16
    S = np.where((hue >= 225.0) & (sat >= 0.40), np.maximum(S, floor), S)
    return hsv_to_rgb(H, S, V)


def brand_warm(hue, sat, val):
    """Source warm → TeacherWiz warm family (a NARROW band around #F2994A).

    HUE IS CIRCULAR — the source's warm family runs H332 → 360 → 58 (pink →
    red → orange), an 86° arc that CROSSES zero. A linear formula therefore
    maps its two ends to OPPOSITE ends of the output band: measured, the pink
    end landed on H40 (amber, RGB 242,175,41 — a gold) and the red end on H16
    (coral), which split the ribbon's warm half into three different colours.
    So the mapping uses the signed CIRCULAR distance from the brand hue.
    """
    dh = (hue - BRAND_WARM_H + 180.0) % 360.0 - 180.0
    H = BRAND_WARM_H + np.clip(dh * 0.12, -8.0, 6.0)      # band H20 .. H34
    # value: source V 0.769 .. 1.00 → brand V 0.659 (#A8530F) .. 0.973 (#F8C89B)
    V = remap(val, [(0.55, 0.66), (0.80, 0.85), (0.996, 0.949), (1.00, 0.96)])
    # saturation: source vivid core S 0.783 → brand warm S 0.694 (#F2994A)
    S = remap(sat, [(0.10, 0.12), (0.30, 0.32), (0.50, 0.55),
                    (0.68, 0.694), (0.85, 0.78), (1.00, 0.86)])
    # ── RIBBON STITCHING (warm half) ─────────────────────────────────────
    # the mirror of the blue side's floor: saturation climbs back up to the
    # material strength at the hue-flip point (H332 → 0.78) and then eases
    # off again, so the ribbon's saturation runs continuously from the blue
    # end to the orange end. Pale surfaces (source S < 0.33) are untouched.
    dw = np.clip(((hue - 332.0 + 360.0) % 360.0) / 45.0, 0, 1)
    floor = 0.78 - dw * 0.06
    S = np.where(sat >= 0.33, np.maximum(S, floor), S)
    return hsv_to_rgb(H, S, V)


def build(src):
    """Artwork → transparent RGBA master."""
    im = Image.open(src).convert("RGB")
    a = np.asarray(im).astype(np.float64)
    H, W, _ = a.shape

    # ══ 1. SILHOUETTE ═════════════════════════════════════════════════════
    # The ground is flat (254,254,254). The artwork is anything that differs
    # from it. Measured: the ground is neutral, and the artwork's palest
    # interior elements (the thumbnail's sky, the grey-blue text lines) sit at
    # S 0.21-0.40 — so a SATURATION threshold would misjudge them. Use the
    # distance from the ground instead, which is what actually separates them.
    r, g, b = a[:, :, 0], a[:, :, 1], a[:, :, 2]
    dist_ground = np.sqrt((254 - r) ** 2 + (254 - g) ** 2 + (254 - b) ** 2)
    val0 = np.max(a, axis=2) / 255.0
    painted = dist_ground > 6.0
    # and the ground shadow (distance 0-10, neutral, low saturation) is not
    # artwork: require either colour or real darkness
    neutral = (np.abs(r - g) < 16) & (np.abs(g - b) < 20)
    painted &= ~((dist_ground < 16) & neutral & (val0 > 0.93))

    # ── KEEP EVERY ELEMENT, NOT JUST THE BIGGEST ONE ───────────────────────
    # The artwork is NOT one blob. Measured on the source: 813 components, of
    # which three are real artwork — the window (502,521 px), the pen's glass
    # highlight band (9,463 px) and the ORANGE FOUR-POINT STAR (7,931 px,
    # mean RGB 252,178,81) — while 810 fragments totalling 2,687 px are JPEG
    # speckle on the ground. Keeping only the largest component silently
    # deleted the star, a headline element of the mark. So: keep every
    # component that is large enough to be art, drop the speckle.
    lab, comps = components(painted)
    comps.sort(reverse=True)
    KEEP = 500
    keep_ids = {cid for n, cid in comps if n >= KEEP}
    kept = np.isin(lab, list(keep_ids))
    print(f"components: {len(comps)}  kept {len(keep_ids)} (>= {KEEP} px)"
          f"  dropped {len(comps) - len(keep_ids)} fragments "
          f"({sum(n for n, _ in comps if n < KEEP)} px)")
    for n, cid in comps[:6]:
        if n >= KEEP:
            ys, xs = np.where(lab == cid)
            print(f"   keep id{cid:3d} {n:7d} px  rows {ys.min()}..{ys.max()} cols {xs.min()}..{xs.max()}")
    filled = fill_holes(kept)
    print(f"after hole fill: {filled.sum()} px")

    # ── DROP THE GROUND SHADOW ──────────────────────────────────────────────
    # The artwork sits on a soft blue-grey contact shadow. It is part of the
    # "border" the user asked to remove.
    # MEASURED: the artwork's own blue keeps sat ≥ 0.43 down to row 843; from
    # row 856 the shadow's saturation decays 0.15 → 0.02 and is gone by
    # row 943. So the shadow is the LOW-SATURATION region below the artwork's
    # mass — cut exactly that, by saturation, not by a guessed distance window.
    ys_any, xs_any = np.where(filled)
    art_bottom = ys_any.max()
    below = np.zeros_like(filled)
    below[art_bottom - 150:, :] = True
    sat_full = np.where(val0 > 0, (val0 - np.min(a, axis=2) / 255.0) / np.maximum(val0, 1e-6), 0.0)
    shadow_like = filled & below & (sat_full < 0.13) & (dist_ground < 95)
    if shadow_like.sum():
        filled = filled & ~shadow_like
        print(f"dropped ground shadow: {shadow_like.sum()} px")
        filled = fill_holes(filled)

    # The artwork's silhouette, slightly ERODED: the JPEG's outer 1-2px is
    # contaminated with the white ground, so drop it and rebuild the rim by
    # feathering outward. That kills the white halo without leaving jaggies.
    solid = filled.astype(np.float64)
    # MORPHOLOGICAL SMOOTH: a 3x3 majority filter rounds the staircase that
    # the hard threshold left on the diagonals.
    sm = np.zeros_like(solid)
    sm[1:-1, 1:-1] = (solid[1:-1, 1:-1] * 4 + solid[:-2, 1:-1] + solid[2:, 1:-1]
                      + solid[1:-1, :-2] + solid[1:-1, 2:]) / 8.0
    solid = (sm > 0.5).astype(np.float64)
    eroded = np.zeros_like(solid)
    eroded[1:-1, 1:-1] = (solid[1:-1, 1:-1] * 4 + solid[:-2, 1:-1] + solid[2:, 1:-1]
                          + solid[1:-1, :-2] + solid[1:-1, 2:]) / 8.0
    core = (eroded > 0.995).astype(np.float64)
    print(f"solid core: {core.sum()} px")

    # feather: alpha = blur(core) gives a 3px anti-aliased rim
    alpha = np.clip(box_blur(core, 5) * 1.25, 0, 1)

    # trim to the silhouette bbox (rows, cols)
    ys, xs = np.where(core > 0.5)
    y0, y1 = max(ys.min() - 6, 0), min(ys.max() + 7, H)
    x0, x1 = max(xs.min() - 6, 0), min(xs.max() + 7, W)
    img_rgb = a[y0:y1, x0:x1]
    img_a = alpha[y0:y1, x0:x1]
    print(f"crop rows {y0}:{y1} cols {x0}:{x1} -> {img_rgb.shape[1]}x{img_rgb.shape[0]}")

    # ══ 2. RECOLOUR ═══════════════════════════════════════════════════════
    hue, sat, val = hsv_of(img_rgb)

    # ── PROTECT THE NEAR-WHITE ──────────────────────────────────────────────
    # The card's white face and the pale grey text lines are the artwork's
    # OWN surface, not colour to be remapped. Recolouring them (even gently)
    # amplified the JPEG's block noise into a visible grey speckle field
    # (measured: 393 source grey px became 24,307 in the build). So: a pixel
    # counts as colour only if it is clearly saturated.
    COLOR = sat > 0.12

    blue_mask = (hue >= 150) & (hue <= 258) & COLOR
    orange_mask = ((hue <= 58) | (hue >= 332)) & COLOR & ~blue_mask
    magenta_mask = (hue >= 258) & (hue < 332) & COLOR & ~blue_mask & ~orange_mask

    out = img_rgb.copy()

    # ── BLUE → brand blue H214 ─────────────────────────────────────────────
    # The source's blue family spans H150 (cyan, the ribbon's teal edge) to
    # H258. Compressing the whole family into a TIGHT band around the brand
    # hue is what removes the teal: at H180 a mere 0.45 compression still
    # landed at H199, which reads cyan. Measured result: the family now
    # occupies H210-226, entirely inside the brand blue's own neighbourhood.
    out = np.where(blue_mask[:, :, None],
                   brand_blue(hue, sat, val), out)

    # ── ORANGE → brand warm H28 ────────────────────────────────────────────
    out = np.where(orange_mask[:, :, None],
                   brand_warm(hue, sat, val), out)

    # ── MAGENTA (H 258..332) — the ribbon's blue→warm crossover ──────────
    # The ribbon's blue→warm crossover, measured as a wide violet/red band
    # (H250-352, ~2,500 px in one patch). Two earlier attempts failed:
    #   • subtracting hue dragged it through GREEN;
    #   • a straight RGB lerp between the two brand colours passes through a
    #     desaturated grey in the middle.
    # The fix is NOT a third hue: every output hue is one of the two brand
    # hues, and the band is ASSIGNED to one of them. Two things must be
    # right, and an earlier build got BOTH wrong:
    #
    #   (a) LIGHTNESS. The blue side used the source value while the blue
    #       FAMILY used the brand ramp — so the same ribbon ran bright blue
    #       (V 0.95) → dark navy (V 0.65) → bright orange: three bands.
    #       Now BOTH sides use their own material's ramp, so each half of
    #       the ribbon is one continuous gradient.
    #   (b) SATURATION. The band was pinned to S 0.55-0.87 regardless of the
    #       source, so it came out MORE saturated than the brand warm.
    #       Now it uses the same warm ramp as the warm family.
    #
    # The boundary is dithered on the SOURCE's own saturation (which varies
    # smoothly across the band), so the seam reads as the artwork's material
    # gradient rather than a hard cut — and every output hue is one of the
    # two brand hues.
    #   violet (H258) -> brand blue ; red (H332) -> brand warm
    if magenta_mask.any():
        mh, ms, mv = hue[magenta_mask], sat[magenta_mask], val[magenta_mask]
        t = np.clip((mh - 258.0) / 74.0, 0, 1)
        boundary = 0.42 + (ms - ms.min()) / max(ms.max() - ms.min(), 1e-6) * 0.16
        to_warm = t > boundary
        # The band's LOW saturation (measured S 0.32-0.44) belongs to the
        # SOURCE's gradient passing through a muddy blend — not to either
        # brand material. Rendering it faithfully produced a grey-purple
        # stripe across the ribbon (measured S 0.40 against 0.80 for the
        # blue right beside it). So each side is rendered at its material's
        # full strength: the band's source saturation is replaced by a
        # typical vivid one before the material ramp is applied.
        band_s = np.full_like(ms, 0.80)
        # blue half and warm half, each through its OWN material function
        blue_rgb = brand_blue(mh, band_s, mv)
        warm_rgb = brand_warm(mh, band_s, mv)
        out[magenta_mask] = np.where(to_warm[:, None], warm_rgb, blue_rgb)

    # ══ 3. RIM CLEANUP ═══════════════════════════════════════════════════
    # ── HIGH-LIGHT REPAIR ──────────────────────────────────────────────────
    # The artwork's specular highlights blow out and pick up a faint cream
    # tint on the way (measured: the pen's glass highlight at RGB 255,247,197
    # — H52, S 0.23). Left alone they read as yellow specks.
    #
    # An earlier build fixed this by washing EVERY near-white pixel 55%
    # toward white. That was far too broad: it matched 249,598 px, of which
    # 156,416 were COOL pale-blue glass reflections whose 3-D sheen was
    # flattened away — the pen and the ribbon lost their modelling.
    #
    # Now the rule is surgical: it only touches highlights that are actually
    # WARM-tinted (the yellow-speck problem), and instead of washing them to
    # white it RE-HUES them to the dominant hue of their own neighbourhood,
    # snapped to whichever brand hue is nearer. A cream highlight on the blue
    # pen becomes a pale blue highlight; a cream highlight on the orange
    # ribbon becomes a pale warm one. The value (the 3-D modelling) is kept.
    warm_hl = ((val > 0.93) & (sat >= 0.05) & (sat < 0.45)
               & (hue >= 15) & (hue <= 85) & (img_a > 0.5))
    if warm_hl.any():
        # dominant neighbourhood hue, weighted by saturation (so neutral
        # surfaces do not vote)
        w = (sat * (~warm_hl)).astype(np.float64)
        wsum = np.maximum(box_blur(w, 25), 1e-6)
        cx = box_blur(np.cos(np.radians(hue)) * w, 25) / wsum
        cy = box_blur(np.sin(np.radians(hue)) * w, 25) / wsum
        local_h = np.degrees(np.arctan2(cy, cx)) % 360.0
        # snap to the nearest brand hue — never introduce a third hue
        d_blue = np.abs((local_h - BRAND_BLUE_H + 180.0) % 360.0 - 180.0)
        d_warm = np.abs((local_h - BRAND_WARM_H + 180.0) % 360.0 - 180.0)
        snapped = np.where(d_blue <= d_warm, BRAND_BLUE_H, BRAND_WARM_H)
        out[warm_hl] = hsv_to_rgb(snapped[warm_hl],
                                  np.minimum(sat[warm_hl], 0.32),
                                  val[warm_hl])
        print(f"  repaired {int(warm_hl.sum())} warm-tinted highlight px "
              f"(kept their value, re-hued to the brand)")

    # JPEG ringing leaves a light halo just INSIDE the silhouette. Un-premultiply
    # against the white ground there so the edge keeps the artwork's own
    # colour. Scope matters: the un-premultiply must touch ONLY the outer rim
    # (pixels whose alpha is partial). Applying it to the card's interior
    # (which is opaque white) turned the card grey.
    a3 = img_a[:, :, None]
    # the rim band = alpha is partial AND it sits at a silhouette boundary
    partial = (a3 < 0.985) & (a3 > 0.015)
    safe = np.maximum(a3, 0.30)
    unpre = np.clip((out - (1 - safe) * 254.0) / safe, 0, 255)
    # Only where the pixel is genuinely a MIX of artwork and ground: i.e. it
    # is lighter than the artwork's own local colour and its alpha is low.
    mixed = partial & (out.mean(axis=2, keepdims=True) > 190)
    out = np.where(mixed, unpre, out)

    # ── LAST GROUND RESIDUE ────────────────────────────────────────────────
    # A few thousand pixels still carry the flat ground (254,254,254): they
    # sit where the artwork's own colour is nearly white (the card's face, the
    # paper edge). Left alone they read as a pale frame on a coloured
    # background. Where such a pixel is at the very edge of the shape, tint
    # it toward the artwork's neighbouring colour instead of the ground.
    residue = (np.abs(out[:, :, 0] - 254) < 3) & (np.abs(out[:, :, 1] - 254) < 3) & \
              (np.abs(out[:, :, 2] - 254) < 3)
    edge_px = residue & (img_a > 0.30) & (img_a < 0.999)
    if edge_px.any():
        neigh = box_blur(out, 9)
        out = np.where(edge_px[:, :, None], neigh, out)
        print(f"  tinted {int(edge_px.sum())} ground-residue px at the edge")

    # ══ 4. DENOISE THE FLAT SURFACES ══════════════════════════════════════
    # The card's white face is a large flat area, and the source JPEG stored
    # it as 8×8 blocks, so it carries block noise. On a flat, near-neutral
    # surface a small median/mean clean-up is invisible, but it removes the
    # speckle field. Only touch pixels whose neighbourhood is low-saturation
    # (the flat surfaces); the coloured art is left alone.
    smooth = box_blur(out, 3)
    flat2 = (sat < 0.14) & (img_a > 0.9)
    flat = flat2[:, :, None]
    out = np.where(flat, out * 0.35 + smooth * 0.65, out)

    rgba = np.dstack([out, img_a * 255]).astype(np.uint8)
    img = Image.fromarray(rgba, "RGBA")

    # ── 4. report ─────────────────────────────────────────────────────────
    arr = np.asarray(img).astype(np.float64)
    al = arr[:, :, 3] / 255.0
    hh, ss, _ = hsv_of(arr[:, :, :3])
    sp = (ss > 0.20) & (al > 0.5)
    tot = max(int(sp.sum()), 1)
    print(f"\nfinal {img.size[0]}x{img.size[1]}")
    print("hue census (saturated, alpha>0.5):")
    for lo in range(0, 360, 15):
        n = int(((hh >= lo) & (hh < lo + 15) & sp).sum())
        if n:
            print(f"   H{lo:3d}-{lo+14:3d}: {n/tot*100:5.1f}%  " + "#" * round(n / tot * 40))
    print(f"transparent {(al<0.02).sum():7d} ({(al<0.02).sum()/al.size*100:5.1f}%)"
          f"   opaque {(al>0.98).sum():7d} ({(al>0.98).sum()/al.size*100:5.1f}%)"
          f"   rim {((al>0.02)&(al<0.98)).sum():6d}")
    return img


# ── the asset set ──────────────────────────────────────────────────────────

def export_assets(master, out_dir):
    """Write the whole brand/ asset set derived from the master."""
    os.makedirs(out_dir, exist_ok=True)
    W, H = master.size

    def png(name, long_edge):
        scale = long_edge / W
        size = (long_edge, max(1, round(H * scale)))
        im = master.resize(size, Image.LANCZOS)
        path = os.path.join(out_dir, name)
        im.save(path, optimize=True)
        print(f"  {name:24s} {im.size[0]:4d}x{im.size[1]:<4d} {os.path.getsize(path):8d} bytes")
        return im

    print("\nexporting to %s:" % out_dir)
    png("wizdeck-logo.png", 1160)     # master
    png("wizdeck-mark.png", 512)      # main mark
    png("app-icon.png", 256)          # app icon
    png("topbar-mark.png", 96)        # topbar (24pt @2x)
    png("embed-favicon.png", 64)      # embed favicon (32px @2x)
    for w in (320, 240, 160):
        png(f"wizdeck-logo-{w}.png", w)

    # WebP for the in-app embed: the PNG base64 is 108 KB, the WebP 32 KB.
    w = 320
    h = round(H * w / W)
    im = master.resize((w, h), Image.LANCZOS)
    p = os.path.join(out_dir, "wizdeck-logo.webp")
    im.save(p, "WEBP", quality=92, method=6)
    print(f"  {'wizdeck-logo.webp':24s} {w:4d}x{h:<4d} {os.path.getsize(p):8d} bytes")


def build_sheet(master, path):
    """小尺寸可读性实测表：浅底 / 深底各一行，1:1 像素。"""
    W, H = master.size
    SIZES = [16, 24, 26, 30, 32, 48, 104]
    cell_w, cell_h, pad = 92, 132, 18
    sheet = Image.new("RGB", (pad + len(SIZES) * cell_w + 20, pad + 2 * cell_h + 60), (255, 255, 255))
    for row, bg in enumerate([(241, 245, 251, 255), (16, 28, 44, 255)]):
        for i, s in enumerate(SIZES):
            tile = Image.new("RGBA", (cell_w - 12, cell_h - 12), bg)
            box_h = s * 2
            box_w = round(W / H * box_h)
            mk = master.resize((box_w, box_h), Image.LANCZOS)
            tile.alpha_composite(mk, ((tile.width - box_w) // 2, (tile.height - box_h) // 2))
            sheet.paste(tile.convert("RGB"), (pad + i * cell_w, pad + row * cell_h))
    sheet = sheet.resize((sheet.width * 2, sheet.height * 2), Image.LANCZOS)
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    sheet.save(path)
    print(f"\n  wrote {path}  ({sheet.width}x{sheet.height})  列 = {SIZES}px")


def main():
    ap = argparse.ArgumentParser(description="Build the WizDeck logo asset set.")
    ap.add_argument("--src", required=True, help="path to the original artwork")
    ap.add_argument("--out", default=None, help="output dir (default: <repo>/brand)")
    ap.add_argument("--sheet", default=None, help="optional small-size readability sheet")
    args = ap.parse_args()

    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = args.out or os.path.join(root, "brand")

    master = build(args.src)
    export_assets(master, out_dir)
    if args.sheet:
        build_sheet(master, args.sheet)


if __name__ == "__main__":
    main()
