#!/usr/bin/env python3
"""Outline the "Workain" wordmark from Montserrat SemiBold (600) into one SVG path.

    PYTHONPATH=<dir with fontTools> python3 -I wordmark.py <Montserrat-SemiBold.ttf> > ../assets/workain-wordmark.svg

The font is SIL OFL 1.1 (https://github.com/JulietaUla/Montserrat, fonts/ttf/Montserrat-SemiBold.ttf).
Only the outlines of seven glyphs are emitted, as path data, so the UI needs no 600 webfont.
Kerning: GPOS PairPos (formats 1 and 2) of the 'kern' feature, horizontal advance only.
"""
import sys
from fontTools.ttLib import TTFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.boundsPen import BoundsPen

TEXT = "Workain"


def kerning(font, left, right):
    gpos = font["GPOS"].table
    lookups = set()
    for rec in gpos.FeatureList.FeatureRecord:
        if rec.FeatureTag == "kern":
            lookups.update(rec.Feature.LookupListIndex)
    total = 0
    for index in sorted(lookups):
        lookup = gpos.LookupList.Lookup[index]
        subtables = lookup.SubTable
        if lookup.LookupType == 9:
            subtables = [s.ExtSubTable for s in subtables]
        for sub in subtables:
            if getattr(sub, "LookupType", 2) != 2 and lookup.LookupType not in (2, 9):
                continue
            cov = sub.Coverage.glyphs
            if left not in cov:
                continue
            if sub.Format == 1:
                pairset = sub.PairSet[cov.index(left)]
                for pv in pairset.PairValueRecord:
                    if pv.SecondGlyph == right and pv.Value1 is not None:
                        return getattr(pv.Value1, "XAdvance", 0) or 0
            elif sub.Format == 2:
                c1 = sub.ClassDef1.classDefs.get(left, 0)
                c2 = sub.ClassDef2.classDefs.get(right, 0)
                rec = sub.Class1Record[c1].Class2Record[c2]
                if rec.Value1 is not None:
                    total = getattr(rec.Value1, "XAdvance", 0) or 0
                    if total:
                        return total
    return total


def main(path):
    font = TTFont(path)
    cmap = font.getBestCmap()
    glyphs = font.getGlyphSet()
    names = [cmap[ord(ch)] for ch in TEXT]
    pen = SVGPathPen(glyphs)
    bounds = BoundsPen(glyphs)
    x = 0
    for i, name in enumerate(names):
        # font units, y flipped: the baseline sits at y = 0, so the word occupies negative y
        glyphs[name].draw(TransformPen(pen, (1, 0, 0, -1, x, 0)))
        glyphs[name].draw(TransformPen(bounds, (1, 0, 0, -1, x, 0)))
        x += glyphs[name].width
        if i + 1 < len(names):
            x += kerning(font, name, names[i + 1])
    d = pen.getCommands()
    x0, y0, x1, y1 = (round(v) for v in bounds.bounds)
    # Tight box around the ink: "Workain" has no descender, so the box is the ascender/dot top to the baseline.
    print(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{x0} {y0} {x1 - x0} {y1 - y0}" fill="currentColor" role="img" aria-label="Workain">'
          f'<title>Workain</title><path d="{d}"/></svg>')


if __name__ == "__main__":
    main(sys.argv[1])
