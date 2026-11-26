# -*- coding: utf-8 -*-
"""crop.py —— 纯 Python PNG 裁切 + 最近邻放大（零依赖，不需要 Pillow）

用途：用户发来的 popup / 页面截图，缩略图看不清「图标画在哪、按钮在哪」，
放大后一眼定位（v0.1.15 就是靠它确认 ⤓ 字符被画到按钮外面).

用法:
  python tools/crop.py <src.png> <out.png> <x> <y> <w> <h> [scale=3]
"""
import sys, zlib, struct

def read_png(path):
    d = open(path, 'rb').read()
    assert d[:8] == b'\x89PNG\r\n\x1a\n', 'not a png'
    i = 8
    w = h = bd = ct = None
    idat = b''
    plte = None
    while i < len(d):
        ln = struct.unpack('>I', d[i:i+4])[0]
        typ = d[i+4:i+8]
        data = d[i+8:i+8+ln]
        if typ == b'IHDR':
            w, h, bd, ct, comp, filt, inter = struct.unpack('>IIBBBBB', data)
            assert bd == 8 and inter == 0, 'only 8-bit non-interlaced supported'
        elif typ == b'IDAT':
            idat += data
        elif typ == b'PLTE':
            plte = data
        elif typ == b'IEND':
            break
        i += 12 + ln
    nch = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}[ct]
    if ct == 3:
        nch = 1
    raw = zlib.decompress(idat)
    stride = w * nch
    out = bytearray(h * stride)
    prev = bytearray(stride)
    pos = 0
    for y in range(h):
        f = raw[pos]; pos += 1
        line = bytearray(raw[pos:pos+stride]); pos += stride
        if f == 1:
            for x in range(nch, stride):
                line[x] = (line[x] + line[x-nch]) & 255
        elif f == 2:
            for x in range(stride):
                line[x] = (line[x] + prev[x]) & 255
        elif f == 3:
            for x in range(stride):
                a = line[x-nch] if x >= nch else 0
                line[x] = (line[x] + ((a + prev[x]) >> 1)) & 255
        elif f == 4:
            for x in range(stride):
                a = line[x-nch] if x >= nch else 0
                b = prev[x]
                c = prev[x-nch] if x >= nch else 0
                p = a + b - c
                pa, pb, pc = abs(p-a), abs(p-b), abs(p-c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[x] = (line[x] + pr) & 255
        out[y*stride:(y+1)*stride] = line
        prev = line
    return w, h, nch, out, ct, plte

def to_rgb(w, h, nch, buf, ct, plte):
    if ct == 2:
        return bytearray(buf)
    if ct == 6:
        o = bytearray(w*h*3)
        for i in range(w*h):
            o[i*3:i*3+3] = buf[i*4:i*4+3]
        return o
    if ct == 0:
        o = bytearray(w*h*3)
        for i in range(w*h):
            v = buf[i]; o[i*3] = v; o[i*3+1] = v; o[i*3+2] = v
        return o
    if ct == 3:
        o = bytearray(w*h*3)
        for i in range(w*h):
            idx = buf[i]; o[i*3:i*3+3] = plte[idx*3:idx*3+3]
        return o
    if ct == 4:
        o = bytearray(w*h*3)
        for i in range(w*h):
            v = buf[i*2]; o[i*3] = v; o[i*3+1] = v; o[i*3+2] = v
        return o
    raise SystemExit('unsupported colortype ' + str(ct))

def write_png(path, w, h, rgb):
    raw = bytearray()
    for y in range(h):
        raw.append(0)
        raw += rgb[y*w*3:(y+1)*w*3]
    def chunk(t, data):
        return struct.pack('>I', len(data)) + t + data + struct.pack('>I', zlib.crc32(t + data) & 0xffffffff)
    png = b'\x89PNG\r\n\x1a\n'
    png += chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0))
    png += chunk(b'IDAT', zlib.compress(bytes(raw), 9))
    png += chunk(b'IEND', b'')
    open(path, 'wb').write(png)

def main():
    src, dst = sys.argv[1], sys.argv[2]
    x, y, cw, ch, scale = (int(v) for v in sys.argv[3:8])
    w, h, nch, buf, ct, plte = read_png(src)
    rgb = to_rgb(w, h, nch, buf, ct, plte)
    x2, y2 = min(x+cw, w), min(y+ch, h)
    ow, oh = (x2-x)*scale, (y2-y)*scale
    out = bytearray(ow*oh*3)
    for oy in range(oh):
        sy = y + oy//scale
        for ox in range(ow):
            sx = x + ox//scale
            s = (sy*w + sx)*3
            d = (oy*ow + ox)*3
            out[d:d+3] = rgb[s:s+3]
    write_png(dst, ow, oh, out)
    print('src %dx%d -> crop (%d,%d,%d,%d) x%d -> %s %dx%d' % (w, h, x, y, cw, ch, scale, dst, ow, oh))

main()
