#!/usr/bin/env python3
"""Generate the README charts (light + dark SVG) from measured, published numbers.

Source (aggregates only; no page content): the holdout3 look, 2026-12-15. 299 unseen pages, 198 hosts,
original release 86022c4 vs today 4e831f4 vs Readability, same window, 1 round, read + data units
(docs/results/2026-12-15-phase9-holdout3.report.md).

Run: python3 docs/img/make-charts.py  (writes docs/img/*.svg), then screenshot each *-light.svg at 2x to docs/img/<name>.png (the README embeds the PNGs).
"""
import math, os

OUT = os.path.dirname(os.path.abspath(__file__))
FONT = "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"

THEMES = {
    "light": dict(bg="#ffffff", text="#191919", text2="#666666", grid="#e6e6e6", axis="#bdbdbd",
                  today="#257de0", orig="#f47230", read="#00b894", link="#c7c7c7"),
    "dark": dict(bg="#191919", text="#efefef", text2="#9c9c9c", grid="#2e2e2e", axis="#4a4a4a",
                 today="#338ced", orig="#e76624", read="#00a888", link="#4d4d4d"),
}


def svg(w, h, t, body, title):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}" '
            f'role="img" aria-label="{title}" font-family="{FONT}">'
            f'<title>{title}</title><rect width="{w}" height="{h}" rx="12" fill="{t["bg"]}"/>{body}</svg>\n')


def text(x, y, s, t, size=13, color=None, anchor="start", weight=400):
    s = s.replace("&", "&amp;").replace("<", "&lt;")
    return (f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" fill="{color or t["text"]}" '
            f'text-anchor="{anchor}" font-weight="{weight}">{s}</text>')


def hbar(x, y, w, h, color, r=4):
    """Horizontal bar anchored at x (square left), rounded data-end on the right."""
    w = max(w, r)
    return (f'<path d="M{x:.1f},{y:.1f} h{w - r:.1f} a{r},{r} 0 0 1 {r},{r} v{h - 2 * r:.1f} '
            f'a{r},{r} 0 0 1 -{r},{r} h-{w - r:.1f} z" fill="{color}"/>')


def legend(items, x, y, t):
    out, cx = [], x
    for label, color in items:
        out.append(f'<rect x="{cx}" y="{y - 10}" width="12" height="12" rx="3" fill="{color}"/>')
        out.append(text(cx + 18, y, label, t, 13, t["text2"]))
        cx += 18 + 7.2 * len(label) + 22
    return "".join(out)


# ---------------------------------------------------------------- 1. Pareto: accuracy vs time
def pareto(t):
    W, H = 760, 440
    L, R, T, B = 70, 40, 70, 60
    pw, ph = W - L - R, H - T - B
    xmin, xmax = math.log10(0.2), math.log10(40)
    ymin, ymax = 60, 100
    X = lambda s: L + (math.log10(s) - xmin) / (xmax - xmin) * pw
    Y = lambda v: T + (ymax - v) / (ymax - ymin) * ph
    b = [text(L, 30, "Accuracy vs speed: original release vs today", t, 17, weight=600),
         text(L, 50, "Read + data tasks correct vs median time per page. 299 unseen pages, same window. Up and left is better.", t, 12.5, t["text2"])]
    for v in range(60, 101, 10):
        b.append(f'<line x1="{L}" x2="{L + pw}" y1="{Y(v):.1f}" y2="{Y(v):.1f}" stroke="{t["grid"]}"/>')
        b.append(text(L - 10, Y(v) + 4, f"{v}%", t, 12, t["text2"], "end"))
    for s, lab in [(0.2, "0.2 s"), (0.5, "0.5 s"), (1, "1 s"), (2, "2 s"), (5, "5 s"), (10, "10 s"), (20, "20 s"), (40, "40 s")]:
        b.append(f'<line x1="{X(s):.1f}" x2="{X(s):.1f}" y1="{T + ph}" y2="{T + ph + 5}" stroke="{t["axis"]}"/>')
        b.append(text(X(s), T + ph + 20, lab, t, 12, t["text2"], "middle"))
    b.append(f'<line x1="{L}" x2="{L + pw}" y1="{T + ph}" y2="{T + ph}" stroke="{t["axis"]}"/>')
    b.append(text(L + pw / 2, H - 14, "Median time per page (log scale)", t, 12.5, t["text2"], "middle"))
    pts = {"today": (1.64, 93.1), "orig": (5.01, 65.1), "read": (0.28, 74.4)}
    # Pareto frontier (non-dominated: Readability, today), extended as a step.
    (rx, ry), (tx, ty) = pts["read"], pts["today"]
    b.append(f'<path d="M{X(rx):.1f},{Y(ry):.1f} H{X(tx):.1f} V{Y(ty):.1f} H{L + pw:.1f}" fill="none" '
             f'stroke="{t["text2"]}" stroke-width="1.5" stroke-dasharray="5 5"/>')
    b.append(text(L + pw - 4, Y(ty) - 8, "Pareto frontier", t, 12, t["text2"], "end"))
    # movement arrow original -> today
    ox, oy = X(pts["orig"][0]), Y(pts["orig"][1])
    b.append(f'<defs><marker id="ah" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" '
             f'orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="{t["text2"]}"/></marker></defs>')
    b.append(f'<line x1="{ox - 12:.1f}" y1="{oy - 8:.1f}" x2="{X(tx) + 14:.1f}" y2="{Y(ty) + 10:.1f}" '
             f'stroke="{t["text2"]}" stroke-width="2" marker-end="url(#ah)"/>')
    mx, my = (ox + X(tx)) / 2, (oy + Y(ty)) / 2
    b.append(text(mx + 14, my + 10, "3× faster, +27.9 pts", t, 13, t["text"], "start", 600))
    for key, label, anchor, dx, dy in [("today", "HyperCrawl today  93.1% · 1.6 s", "start", 14, -10),
                                       ("orig", "Original release  65.1% · 5.0 s", "start", 14, 22),
                                       ("read", "Readability  74.4% · 0.28 s", "start", 14, 22)]:
        x, y = X(pts[key][0]), Y(pts[key][1])
        b.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="8" fill="{t[key]}" stroke="{t["bg"]}" stroke-width="2"/>')
        b.append(text(x + dx, y + dy, label, t, 13, t["text"], anchor, 600))
    return svg(W, H, t, "".join(b), "Accuracy vs speed on unseen pages: HyperCrawl today 93.1% at 1.6 s per page, original release 65.1% at 5.0 s, Readability 74.4% at 0.28 s")


# ---------------------------------------------------------------- 2. Before/after bars
def before_after(t):
    rows = [("Tasks done correctly", 65.1, 93.1), ("Data extraction correct", 44.2, 90.5),
            ("Pages with every task right", 35.8, 70.3), ("Page reads correct", 86.9, 95.8)]
    W, L, R, T = 760, 230, 70, 92
    bh, gap, grp = 16, 2, 26
    H = T + len(rows) * (2 * bh + gap + grp) + 30
    pw = W - L - R
    X = lambda v: v / 100 * pw
    b = [text(24, 30, "Original release vs today, on 299 unseen pages", t, 17, weight=600),
         text(24, 50, "Pages neither version was tuned on, run side by side in the same window. Higher is better.", t, 12.5, t["text2"]),
         legend([("Original release", t["orig"]), ("HyperCrawl today", t["today"])], 24, 76, t)]
    for v in (0, 25, 50, 75, 100):
        x = L + X(v)
        b.append(f'<line x1="{x:.1f}" x2="{x:.1f}" y1="{T - 6}" y2="{H - 26}" stroke="{t["grid"]}"/>')
        b.append(text(x, H - 10, f"{v}%", t, 12, t["text2"], "middle"))
    y = T
    for label, o, n in rows:
        b.append(text(L - 12, y + bh + 5, label, t, 13.5, t["text"], "end"))
        b.append(hbar(L, y, X(o), bh, t["orig"]))
        b.append(text(L + X(o) + 6, y + bh - 3, f"{o:.1f}%", t, 12.5, t["text2"]))
        b.append(hbar(L, y + bh + gap, X(n), bh, t["today"]))
        b.append(text(L + X(n) + 6, y + 2 * bh + gap - 3, f"{n:.1f}%", t, 12.5, t["text"], weight=600))
        y += 2 * bh + gap + grp
    return svg(W, H, t, "".join(b), "Original release vs today on unseen pages: tasks 65.1% to 93.1%, data 44.2% to 90.5%, pages fully right 35.8% to 70.3%, reads 86.9% to 95.8%")


# ---------------------------------------------------------------- 3. Dumbbell by page type
def by_type(t):
    rows = [("Non-English", 68.2, 97.7), ("Articles", 65.0, 97.5), ("Listings", 58.7, 96.8), ("Jobs", 74.0, 96.0),
            ("Docs", 68.1, 91.5), ("Products", 65.9, 90.2), ("Bot-challenge sites*", 66.7, 75.0), ("JavaScript apps*", 33.3, 58.3)]
    W, L, R, T, step = 760, 190, 60, 92, 40
    H = T + len(rows) * step + 30
    pw = W - L - R
    lo, hi = 20, 100
    X = lambda v: L + (v - lo) / (hi - lo) * pw
    b = [text(24, 30, "Every page type improved", t, 17, weight=600),
         text(24, 50, "Tasks done correctly by page type, original release → today, 299 unseen pages. *Only 12 tasks each.", t, 12.5, t["text2"]),
         legend([("Original release", t["orig"]), ("HyperCrawl today", t["today"])], 24, 76, t)]
    for v in range(20, 101, 10):
        b.append(f'<line x1="{X(v):.1f}" x2="{X(v):.1f}" y1="{T - 8}" y2="{H - 26}" stroke="{t["grid"]}"/>')
        b.append(text(X(v), H - 10, f"{v}%", t, 12, t["text2"], "middle"))
    y = T + 10
    for label, o, n in rows:
        b.append(text(L - 14, y + 4.5, label, t, 13.5, t["text"], "end"))
        b.append(f'<line x1="{X(o):.1f}" x2="{X(n):.1f}" y1="{y}" y2="{y}" stroke="{t["link"]}" stroke-width="4" stroke-linecap="round"/>')
        b.append(f'<circle cx="{X(o):.1f}" cy="{y}" r="7" fill="{t["orig"]}" stroke="{t["bg"]}" stroke-width="2"/>')
        b.append(f'<circle cx="{X(n):.1f}" cy="{y}" r="7" fill="{t["today"]}" stroke="{t["bg"]}" stroke-width="2"/>')
        b.append(text(X(o) - 12, y + 4.5, f"{o:.0f}%", t, 12, t["text2"], "end"))
        b.append(text(X(n) + 12, y + 4.5, f"{n:.0f}%", t, 12, t["text"], "start", 600))
        y += step
    return svg(W, H, t, "".join(b), "Tasks done correctly by page type, original release to today")


# ---------------------------------------------------------------- 4. Unseen pages vs Readability
def unseen(t):
    rows = [("Tasks done correctly", 93.1, 74.4), ("Page reads correct", 95.8, 69.1), ("Data extraction correct", 90.5, 79.4)]
    W, L, R, T = 760, 230, 70, 92
    bh, gap, grp = 16, 2, 26
    H = T + len(rows) * (2 * bh + gap + grp) + 30
    pw = W - L - R
    X = lambda v: v / 100 * pw
    b = [text(24, 30, "On pages it has never seen: HyperCrawl vs Readability", t, 17, weight=600),
         text(24, 50, "299 fresh pages from 198 sites, sealed and opened once. Higher is better.", t, 12.5, t["text2"]),
         legend([("HyperCrawl today", t["today"]), ("Readability", t["read"])], 24, 76, t)]
    for v in (0, 25, 50, 75, 100):
        x = L + X(v)
        b.append(f'<line x1="{x:.1f}" x2="{x:.1f}" y1="{T - 6}" y2="{H - 26}" stroke="{t["grid"]}"/>')
        b.append(text(x, H - 10, f"{v}%", t, 12, t["text2"], "middle"))
    y = T
    for label, h, r in rows:
        b.append(text(L - 12, y + bh + 5, label, t, 13.5, t["text"], "end"))
        b.append(hbar(L, y, X(h), bh, t["today"]))
        b.append(text(L + X(h) + 6, y + bh - 3, f"{h:.1f}%", t, 12.5, t["text"], weight=600))
        b.append(hbar(L, y + bh + gap, X(r), bh, t["read"]))
        b.append(text(L + X(r) + 6, y + 2 * bh + gap - 3, f"{r:.1f}%", t, 12.5, t["text2"]))
        y += 2 * bh + gap + grp
    return svg(W, H, t, "".join(b), "Unseen pages: HyperCrawl vs Readability, tasks 93.1% vs 74.4%, reads 95.8% vs 69.1%, data 90.5% vs 79.4%")


for name, fn in [("pareto", pareto), ("before-after", before_after), ("by-page-type", by_type), ("unseen-vs-readability", unseen)]:
    for mode, theme in THEMES.items():
        with open(os.path.join(OUT, f"{name}-{mode}.svg"), "w") as f:
            f.write(fn(theme))
print("ok")
