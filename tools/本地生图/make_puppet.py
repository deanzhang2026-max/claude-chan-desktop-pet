# -*- coding: utf-8 -*-
"""
画师交的分层 PSD → web/puppet/claude/（atlas.webp + model.json），给 web/puppet.js 用。

用法（tools/本地生图/.venv）：python make_puppet.py [PSD 路径]
画师更新 PSD 后重跑一次即可；图层靠“组名 + 图层名”识别，名字别改。

model.json:
  size   画布
  atlas  [w, h]
  layers 从下到上：{ id, group, name, x, y, w, h, u, v }   x/y = 画布坐标，u/v = 图集坐标（像素）
"""
import json, sys
from pathlib import Path
from PIL import Image
from psd_tools import PSDImage

ROOT = Path(__file__).resolve().parents[2]
PSD = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "art" / "Claude娘桌宠3_画师分层.psd"
OUT = ROOT / "web" / "puppet" / "claude"
PAD = 8          # 图集里的间隔：要做 mipmap，太小会串色
AW = 4096


def main():
    psd = PSDImage.open(PSD)
    layers = []

    def walk(g, path):
        for l in g:
            if l.is_group():
                walk(l, path + [l.name])
                continue
            im = l.topil()
            if im is None:
                continue
            im = im.convert("RGBA")
            # 裁掉画布外和全透明的边
            full = Image.new("RGBA", psd.size, (0, 0, 0, 0))
            full.paste(im, l.bbox[:2])
            bb = full.getchannel("A").getbbox()
            if not bb:
                continue
            grp = [p for p in path if p != "总合"]
            # 爱心 / 晕圈 / 星星眼是两只眼画在一层：从鼻梁处拆成左右，视线移动和裁切才能分开算
            parts = [(l.name, full)]
            if l.name.startswith("眼里"):
                parts = []
                for suf, box in (("_左", (0, 0, 975, psd.height)), ("_右", (975, 0, psd.width, psd.height))):
                    half = Image.new("RGBA", psd.size, (0, 0, 0, 0))
                    half.paste(full.crop(box), box[:2])
                    parts.append((l.name + suf, half))
            for name, pic in parts:
                bb = pic.getchannel("A").getbbox()
                layers.append(dict(id=len(layers), group="/".join(grp), name=name,
                                   x=bb[0], y=bb[1], w=bb[2] - bb[0], h=bb[3] - bb[1], im=pic.crop(bb)))

    walk(psd, [])

    # 按高度从大到小一行行排（shelf packing，再把矮的塞进前面行的空隙）
    shelves, H = [], 0
    for L in sorted(layers, key=lambda L: -L["h"]):
        w, h = L["w"] + PAD * 2, L["h"] + PAD * 2
        for s in shelves:
            if h <= s["h"] and s["x"] + w <= AW:
                break
        else:
            s = dict(y=H, h=h, x=0)
            shelves.append(s)
            H += h
        L["u"], L["v"] = s["x"] + PAD, s["y"] + PAD
        s["x"] += w
    if H > 8192:
        raise SystemExit("图集太高：%d" % H)
    atlas = Image.new("RGBA", (AW, H), (0, 0, 0, 0))
    for L in layers:
        atlas.paste(L.pop("im"), (L["u"], L["v"]))

    OUT.mkdir(parents=True, exist_ok=True)
    atlas.save(OUT / "atlas.webp", quality=92, alpha_quality=100, method=6, exact=False)
    (OUT / "model.json").write_text(json.dumps(
        dict(source=PSD.name, size=list(psd.size), atlas=[AW, H], layers=layers), ensure_ascii=False, indent=0), "utf-8")
    print("layers", len(layers), "atlas", AW, H, "webp KB", (OUT / "atlas.webp").stat().st_size // 1024)


main()
