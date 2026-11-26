# -*- coding: utf-8 -*-
"""
生成扩展图标。
优先用项目根目录的 logo.jpg，没有则回退到程序化生成的图标。
"""
import os
import struct
import zlib

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                       'src', 'assets', 'icons')
SIZES = [16, 32, 48, 128]
# 品牌 logo：放一张 1:1 的图片到项目根目录（默认 logo.jpg），或用环境变量 VSD_LOGO 指定 LOGO = os.environ.get('VSD_LOGO', os.path.join(os.path.dirname(OUT_DIR), '..', 'logo.jpg'))


def make_from_logo():
    from PIL import Image
    img = Image.open(LOGO).convert('RGBA')
    # 居中裁成正方形（logo 本身就是 1:1，这里只是保险）
    w, h = img.size
    side = min(w, h)
    img = img.crop(((w - side) // 2, (h - side) // 2,
                    (w + side) // 2, (h + side) // 2))
    for s in SIZES:
        out = img.resize((s, s), Image.LANCZOS)
        # 16/32 太小时笔画会糊，做一次轻微锐化
        if s <= 32:
            from PIL import ImageFilter
            out = out.filter(ImageFilter.SHARPEN)
        p = os.path.join(OUT_DIR, '%d.png' % s)
        out.save(p, 'PNG')
        print('已生成 %s (来自 logo, %dx%d)' % (p, s, s))


# ---------- 回退：程序化图标（无 logo 时用） ----------
COLOR_TOP = (43, 127, 255)
COLOR_BOTTOM = (21, 84, 190)


def lerp(a, b, t):
    return int(round(a + (b - a) * t))


def in_round_rect(x, y):
    rad = 0.24
    if x < rad and y < rad:
        return (x - rad) ** 2 + (y - rad) ** 2 <= rad ** 2
    if x > 1 - rad and y < rad:
        return (x - (1 - rad)) ** 2 + (y - rad) ** 2 <= rad ** 2
    if x < rad and y > 1 - rad:
        return (x - rad) ** 2 + (y - (1 - rad)) ** 2 <= rad ** 2
    if x > 1 - rad and y > 1 - rad:
        return (x - (1 - rad)) ** 2 + (y - (1 - rad)) ** 2 <= rad ** 2
    return True


def in_rect(x, y, x0, y0, x1, y1):
    return x0 <= x <= x1 and y0 <= y <= y1


def in_triangle(px, py, ax, ay, bx, by, cx, cy):
    def sign(x1, y1, x2, y2, x3, y3):
        return (x1 - x3) * (y2 - y3) - (x2 - x3) * (y1 - y3)
    d1 = sign(px, py, ax, ay, bx, by)
    d2 = sign(px, py, bx, by, cx, cy)
    d3 = sign(px, py, cx, cy, ax, ay)
    neg = (d1 < 0) or (d2 < 0) or (d3 < 0)
    pos = (d1 > 0) or (d2 > 0) or (d3 > 0)
    return not (neg and pos)


def is_arrow(x, y):
    if in_rect(x, y, 0.435, 0.16, 0.565, 0.54):
        return True
    if in_triangle(x, y, 0.28, 0.46, 0.72, 0.46, 0.50, 0.70):
        return True
    if in_rect(x, y, 0.26, 0.74, 0.74, 0.835):
        return True
    return False


def render(size, ss=3):
    rows = []
    for py in range(size):
        row = bytearray()
        for px in range(size):
            r = g = b = a = 0
            for sy in range(ss):
                for sx in range(ss):
                    nx = (px + (sx + 0.5) / ss) / size
                    ny = (py + (sy + 0.5) / ss) / size
                    if not in_round_rect(nx, ny):
                        cr, cg, cb, ca = (0, 0, 0, 0)
                    elif is_arrow(nx, ny):
                        cr, cg, cb, ca = (255, 255, 255, 255)
                    else:
                        t = ny
                        cr = lerp(COLOR_TOP[0], COLOR_BOTTOM[0], t)
                        cg = lerp(COLOR_TOP[1], COLOR_BOTTOM[1], t)
                        cb = lerp(COLOR_TOP[2], COLOR_BOTTOM[2], t)
                        ca = 255
                    r += cr; g += cg; b += cb; a += ca
            n = ss * ss
            row += bytes((r // n, g // n, b // n, a // n))
        rows.append(bytes(row))
    return rows


def write_png(path, size, rows):
    raw = b''.join(b'\x00' + r for r in rows)

    def chunk(tag, data):
        return (struct.pack('>I', len(data)) + tag + data +
                struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff))

    ihdr = struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)
    blob = (b'\x89PNG\r\n\x1a\n' +
            chunk(b'IHDR', ihdr) +
            chunk(b'IDAT', zlib.compress(raw, 9)) +
            chunk(b'IEND', b''))
    with open(path, 'wb') as f:
        f.write(blob)


def make_programmatic():
    for s in SIZES:
        rows = render(s)
        p = os.path.join(OUT_DIR, '%d.png' % s)
        write_png(p, s, rows)
        print('已生成 %s (程序化, %dx%d)' % (p, s, s))


def main():
    os.makedirs(OUT_DIR, exist_ok=True)
    if os.path.exists(LOGO):
        try:
            make_from_logo()
            return
        except Exception as e:
            print('用 logo 生成失败(%s)，回退到程序化图标' % e)
    make_programmatic()


if __name__ == '__main__':
    main()
