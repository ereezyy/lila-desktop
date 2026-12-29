import socket, sys, time, struct, zlib

HOST = "127.0.0.1"
PORT = 8799

def send(line: str, hold_s: float = 1.0):
    s = socket.create_connection((HOST, PORT), timeout=5)
    s.sendall((line + "\n").encode("utf-8"))
    # Keep the connection open briefly: the Godot server polls once per frame
    # and drops the connection as soon as it sees FIN, so a fast close loses data.
    time.sleep(hold_s)
    s.close()

def read_png_alpha(path: str):
    # minimal PNG chunk walker to read IHDR (color type) and decode pixels
    with open(path, "rb") as f:
        data = f.read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a png"
    pos = 8
    idat = b""
    w = h = bitdepth = colortype = None
    while pos < len(data):
        ln = struct.unpack(">I", data[pos:pos+4])[0]
        ctype = data[pos+4:pos+8]
        chunk = data[pos+8:pos+8+ln]
        if ctype == b"IHDR":
            w, h, bitdepth, colortype = struct.unpack(">IIBB", chunk[:10])
        elif ctype == b"IDAT":
            idat += chunk
        elif ctype == b"IEND":
            break
        pos += 12 + ln
    raw = zlib.decompress(idat)
    # color types: 0 gray, 2 rgb, 3 palette, 4 gray+alpha, 6 rgba
    ch = {0:1, 2:3, 3:1, 4:2, 6:4}[colortype]
    bpp = ch * (bitdepth // 8)
    stride = w * bpp
    # reconstruct scanlines (filter 0 only expected for simplicity; Godot uses 0)
    rows = []
    i = 0
    for y in range(h):
        ftype = raw[i]; i += 1
        line = bytearray(raw[i:i+stride]); i += stride
        if ftype == 0:
            pass
        elif ftype == 1:
            for x in range(bpp, stride):
                line[x] = (line[x] + line[x-bpp]) & 0xff
        elif ftype == 2:
            prev = rows[-1] if rows else bytearray(stride)
            for x in range(stride):
                line[x] = (line[x] + prev[x]) & 0xff
        elif ftype == 3:
            prev = rows[-1] if rows else bytearray(stride)
            for x in range(stride):
                a = line[x-bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x-bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p-a), abs(p-b), abs(p-c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[x] = (line[x] + pr) & 0xff
        elif ftype == 4:
            prev = rows[-1] if rows else bytearray(stride)
            for x in range(stride):
                a = line[x-bpp] if x >= bpp else 0
                b = prev[x]
                c = prev[x-bpp] if x >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p-a), abs(p-b), abs(p-c)
                pr = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[x] = (line[x] + pr) & 0xff
        rows.append(line)
    return w, h, colortype, ch, rows

def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "screenshot"
    if cmd == "screenshot":
        name = sys.argv[2] if len(sys.argv) > 2 else "probe"
        send('{"type":"screenshot","name":"%s"}' % name)
        print("SENT screenshot", name)
    elif cmd == "speak":
        text = sys.argv[2] if len(sys.argv) > 2 else "hello"
        dur = sys.argv[3] if len(sys.argv) > 3 else "1.5"
        send('{"type":"speak","text":"%s","duration":%s}' % (text, dur))
        print("SENT speak", text, dur)
    elif cmd == "alpha":
        path = sys.argv[2]
        w, h, colortype, ch, rows = read_png_alpha(path)
        corners = {
            "tl": rows[0][0:ch],
            "tr": rows[0][(w-1)*ch:],
            "bl": rows[h-1][0:ch],
            "br": rows[h-1][(w-1)*ch:],
        }
        print("SIZE", w, h, "colortype", colortype, "channels", ch)
        for k, v in corners.items():
            print(k, list(v))
        # scan for min alpha
        if colortype in (4, 6):
            mina = 255
            for r in rows:
                for x in range(w):
                    a = r[x*ch + (ch-1)]
                    if a < mina:
                        mina = a
            print("MIN_ALPHA", mina)
    elif cmd == "stop":
        send('{"type":"stop"}')
        print("SENT stop")

if __name__ == "__main__":
    main()
