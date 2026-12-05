#!/usr/bin/env python3
"""Command the V100 fan controller over its USB cable (firmware 1.0.12 or newer). No Wi-Fi needed.

    python3 fan_usb.py              status
    python3 fan_usb.py 60           60 %   (0 = stop)
    python3 fan_usb.py off          stop
    python3 fan_usb.py on           run at the last speed
    python3 fan_usb.py auto [70]    follow the hottest card, target 70 °C
    python3 fan_usb.py run          keep running: card temps (nvidia-smi) to the board every 2 s, and pass on the
                                    commands of other fan_usb.py calls (127.0.0.1:8737). Only one program can hold
                                    the port, so while "run" is on, the commands above go through it by themselves.
    --port COM5 | /dev/ttyUSB0      when the board is not found by itself
    --raw "help"                    send any board command line

Linux / HiveOS: Python 3 only. Windows: Python 3 + "pip install pyserial".
The port is opened without a DTR/RTS pulse, so the board does not reset (a reset = power-on rule = fans stop).
If the board resets anyway, a fan command is sent again as soon as it is back.
"""
import argparse, glob, json, os, random, socket, subprocess, sys, threading, time

BAUD = 115200
RELAY = ("127.0.0.1", 8737)
VIDS = {0x10C4, 0x1A86, 0x0403, 0x303A}  # CP210x, CH340 / CH9102, FTDI, Espressif
WIN = os.name == "nt"

try:
    sys.stdout.reconfigure(errors="replace")
    sys.stderr.reconfigure(errors="replace")
except AttributeError:
    pass


class NoReply(Exception):  # not an OSError (TimeoutError is one): the port stays open
    pass


def log(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


def find_port():
    if WIN:
        try:
            from serial.tools import list_ports
        except ImportError:
            raise RuntimeError("Windows needs pyserial:  pip install pyserial")
        ps = list(list_ports.comports())
        hit = [p.device for p in ps if p.vid in VIDS]
        if hit:
            return hit[0]
        if len(ps) == 1:
            return ps[0].device
        raise RuntimeError("board not found, use --port COMx (ports here: %s)" % (", ".join(p.device for p in ps) or "none"))
    by = sorted(glob.glob("/dev/serial/by-id/*"))
    for k in ("cp210", "silicon_labs", "1a86", "qinheng", "ch34", "ch910", "usb_single_serial", "ftdi", "espressif"):
        for p in by:
            if k in p.lower():
                return p
    ps = sorted(glob.glob("/dev/ttyUSB*")) + sorted(glob.glob("/dev/ttyACM*"))
    if ps:
        return ps[0]
    raise RuntimeError("board not found: no /dev/ttyUSB* (USB cable in? on Ubuntu a CH340 board can be taken by brltty: "
                       "sudo apt remove brltty) or use --port")


class Port:
    """115200 8N1 without a DTR/RTS pulse.
    Linux: termios, no packages. open() raises DTR+RTS together in one USB request and close() drops them together:
    on the DevKitC auto-reset circuit 'both on' and 'both off' leave EN high, so the board keeps running.
    Windows: pyserial with DTR/RTS set off before open, so they are never raised."""

    def __init__(self, path):
        self.path, self.buf = path, b""
        if WIN:
            import serial
            s = serial.Serial()
            s.port, s.baudrate, s.timeout = path, BAUD, 0
            s.dtr = False
            s.rts = False
            s.open()
            self.s = s
        else:
            import termios
            fd = os.open(path, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
            a = termios.tcgetattr(fd)
            a[0] = a[1] = a[3] = 0  # raw: no input / output / line processing
            a[2] = (a[2] & termios.HUPCL) | termios.CS8 | termios.CREAD | termios.CLOCAL
            a[4] = a[5] = termios.B115200
            a[6][termios.VMIN] = 0
            a[6][termios.VTIME] = 0
            termios.tcsetattr(fd, termios.TCSANOW, a)
            self.fd = fd

    def close(self):
        try:
            self.s.close() if WIN else os.close(self.fd)
        except OSError:
            pass

    def write(self, line):
        data = (line.strip() + "\n").encode()
        if WIN:
            self.s.write(data)
            return
        while data:
            try:
                data = data[os.write(self.fd, data):]
            except BlockingIOError:
                time.sleep(0.01)

    def _read(self, t):
        if WIN:
            self.s.timeout = t
            d = self.s.read(1)
            return d + self.s.read(self.s.in_waiting) if d else d
        import select
        if select.select([self.fd], [], [], t)[0]:
            d = os.read(self.fd, 4096)
            if not d:
                raise OSError("port closed (USB cable out?)")
            return d
        return b""

    def drain(self):
        self.buf = b""
        while self._read(0):
            pass

    def ask(self, line, secs=4.0):
        """send one command line, return the board's JSON reply (matched by id)"""
        self.write("")  # ends any half line left on the board side
        time.sleep(0.05)
        self.drain()  # old log lines and replies
        rid = None
        if not line.lstrip().startswith("{"):
            rid = str(random.randint(1, 999999))
            line = "%s id=%s" % (line, rid)
        self.write(line)
        end, boot, again = time.time() + secs, False, True
        while True:
            while b"\n" in self.buf:
                raw, self.buf = self.buf.split(b"\n", 1)
                l = raw.decode("utf-8", "replace").strip()
                if l.startswith('{"ok":'):
                    try:
                        r = json.loads(l)
                    except ValueError:
                        continue
                    if rid is None or r.get("id") == rid:
                        r.pop("id", None)
                        return r
                    continue
                if l.startswith("rst:0x") or l.startswith("ets "):  # ROM boot text: the board just reset
                    boot, end = True, time.time() + 8
                elif boot and l.startswith("V100 fan controller") and again:
                    print("! board reset when the port opened, sending the command again", file=sys.stderr, flush=True)
                    self.write(line)
                    boot, again, end = False, False, time.time() + secs
            left = end - time.time()
            if left <= 0 and again:  # one more try (e.g. right after the board was flashed)
                self.write("")
                self.write(line)
                again, end = False, time.time() + secs
                continue
            if left <= 0:
                raise NoReply("no reply from the board on %s (firmware 1.0.12 or newer?)" % self.path)
            self.buf += self._read(min(left, 0.2))


def direct(line, port):
    p = Port(port or find_port())
    try:
        return p.ask(line)
    finally:
        p.close()


def send(line, port):
    """through a running 'fan_usb.py run' if there is one, else straight to the port"""
    try:
        c = socket.create_connection(RELAY, timeout=0.5)
    except OSError:
        return direct(line, port)
    with c:
        c.settimeout(20)
        c.sendall((line + "\n").encode())
        data = b""
        while not data.endswith(b"\n"):
            d = c.recv(4096)
            if not d:
                break
            data += d
    return json.loads(data.decode("utf-8"))


def fmt(x):
    return "–" if x is None else ("%g" % round(float(x), 1))


def summary(r):
    if not r.get("ok"):
        return "✗ " + str(r.get("error", "?"))
    if "help" in r:
        return r["help"]
    if isinstance(r.get("wifi"), dict):
        w = r["wifi"]
        return "Wi-Fi %s %s %s" % (w.get("ssid") or "-", "ok " + str(w.get("ip")) if w.get("ok") else "not connected",
                                   "· setup Wi-Fi " + str(w.get("apName")) if w.get("ap") else "")
    m = r.get("mode")
    mode = {"off": "หยุด", "manual": "ตั้งเอง %s%%" % r.get("speed"), "auto": "อัตโนมัติ เป้า %s °C" % fmt(r.get("target"))}.get(m, m)
    s = "✓ %s · พัดลมได้ %s%%" % (mode, fmt(r.get("duty")))
    g = r.get("gpu") or []
    if g:
        s += " · การ์ดจอ " + "/".join(fmt(x) for x in g) + " °C"
    if r.get("panic"):
        s += " · ร้อนเกิน → เต็ม 100%"
    return s


def card_temps():
    """(temps, watts) from nvidia-smi, or None if there is no nvidia-smi"""
    try:
        q = subprocess.run(["nvidia-smi", "--query-gpu=temperature.gpu,power.draw", "--format=csv,noheader,nounits"],
                           capture_output=True, text=True, timeout=10)
    except FileNotFoundError:
        return None
    rows = [r.split(",") for r in q.stdout.strip().splitlines() if r.strip()]
    t = [r[0].strip() for r in rows]
    w = [r[1].strip() if len(r) > 1 else "" for r in rows]
    if q.returncode or not t:
        raise RuntimeError("nvidia-smi: " + (q.stderr.strip() or "no cards"))
    if any(x in ("", "[N/A]", "N/A") for x in w):
        w = []
    return t, w


def run(a):
    me = (socket.gethostname().split(".")[0] or "rig")[:31].replace(" ", "_")
    lock, st = threading.Lock(), {"port": None}

    def board(line):
        with lock:
            if st["port"] is None:
                st["port"] = Port(a.port or find_port())
                log("USB", st["port"].path)
            try:
                return st["port"].ask(line)
            except OSError:  # cable out: open again next time
                st["port"].close()
                st["port"] = None
                raise

    srv = socket.socket()
    try:
        srv.bind(RELAY)
    except OSError:
        sys.exit("fan_usb.py run is already running (port %d in use)" % RELAY[1])
    srv.listen(4)

    def serve():
        while True:
            c, _ = srv.accept()
            with c:
                try:
                    c.settimeout(5)
                    data = b""
                    while b"\n" not in data and len(data) < 1024:
                        d = c.recv(1024)
                        if not d:
                            break
                        data += d
                    line = data.decode("utf-8", "replace").strip()
                    try:
                        r = board(line)
                    except Exception as e:
                        r = {"ok": False, "error": "usb: %s" % e}
                    log("command", repr(line), "→", summary(r))
                    c.sendall((json.dumps(r, ensure_ascii=False) + "\n").encode())
                except OSError:
                    pass

    threading.Thread(target=serve, daemon=True).start()
    log("fan_usb run: card temps every %gs + commands on %s:%d" % (a.every, *RELAY))
    last, said, fails, nosmi = "", 0, 0, False
    while True:
        try:
            tw = card_temps()
            if tw is None:
                if not nosmi:
                    log("no nvidia-smi: only passing on commands")
                nosmi = True
                time.sleep(30)
                continue
            t, w = tw
            line = "temps t=%s host=%s" % (",".join(t), me) + (" w=" + ",".join(w) if w else "")
            r = board(line)
            s = summary(r)
            if fails:
                log("back")
            fails = 0
            if s != last or time.time() - said > 60:
                log(s)
                last, said = s, time.time()
        except Exception as e:  # cable out, board rebooting, driver reload: keep going
            fails += 1
            if fails in (1, 5) or fails % 30 == 0:
                print(time.strftime("%H:%M:%S"), "failed:", e, file=sys.stderr, flush=True)
            time.sleep(3)
        time.sleep(a.every)


def main():
    ap = argparse.ArgumentParser(description="V100 fan controller over USB")
    ap.add_argument("cmd", nargs="*", help="status | 0..100 | off | on | auto [°C] | run")
    ap.add_argument("--port", help="COM5 / /dev/ttyUSB0 (default: find the board)")
    ap.add_argument("--raw", help="send this board command line as it is")
    ap.add_argument("--every", type=float, default=2.0, help="run: seconds between card temps")
    ap.add_argument("--json", action="store_true", help="print only the board's JSON")
    a = ap.parse_args()
    w = [x.lower() for x in a.cmd]
    if w[:1] == ["run"]:
        return run(a)
    if a.raw:
        line = a.raw
    elif not w or w[0] in ("status", "s"):
        line = "status"
    elif w[0] in ("off", "stop", "หยุด", "ปิด"):
        line = "fan off"
    elif w[0] in ("on", "เปิด"):
        line = "fan on"
    elif w[0] in ("auto", "ออโต้", "อัตโนมัติ"):
        line = "fan auto " + (w[1] if len(w) > 1 else "")
    elif w[0].replace(".", "", 1).isdigit():
        line = "fan " + w[0]
    else:
        ap.error("unknown command: " + " ".join(a.cmd))
    try:
        r = send(line.strip(), a.port)
    except Exception as e:
        print("✗", e, file=sys.stderr)
        return 2
    if not a.json:
        print(summary(r))
    print(json.dumps(r, ensure_ascii=False))
    return 0 if r.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main())
