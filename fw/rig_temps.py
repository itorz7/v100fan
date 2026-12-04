#!/usr/bin/env python3
"""Send GPU temps from the rig to the V100 fan controller every 2 s (Linux / HiveOS / Windows).
Needs only Python 3 and nvidia-smi. No extra packages.

    python3 rig_temps.py                      # controller at http://v100fan.local
    python3 rig_temps.py --host 192.168.1.50  # or its IP (see the controller page / router)

If this script stops, the controller notices after 10 s and switches to its own air probes (or 100 %).
"""
import argparse, socket, subprocess, sys, time, urllib.parse, urllib.request

ap = argparse.ArgumentParser()
ap.add_argument("--host", default="v100fan.local", help="controller host name or IP")
ap.add_argument("--every", type=float, default=2.0, help="seconds between updates")
a = ap.parse_args()
url = f"http://{a.host}/api/temps"
me = socket.gethostname()[:31]
fails = 0

while True:
    try:
        q = subprocess.run(["nvidia-smi", "--query-gpu=temperature.gpu,power.draw", "--format=csv,noheader,nounits"],
                           capture_output=True, text=True, timeout=10)
        rows = [r.split(",") for r in q.stdout.strip().splitlines() if r.strip()]
        t = [r[0].strip() for r in rows]
        w = [r[1].strip() if len(r) > 1 and r[1].strip() not in ("[N/A]", "N/A") else "" for r in rows]
        if not t or q.returncode:
            raise RuntimeError("nvidia-smi: " + (q.stderr.strip() or "no GPUs"))
        body = urllib.parse.urlencode({"t": ",".join(t), "w": ",".join(w), "host": me}).encode()
        with urllib.request.urlopen(urllib.request.Request(url, body), timeout=5) as r:
            ans = r.read().decode()
        if fails:
            print(time.strftime("%H:%M:%S"), "back online", flush=True)
        fails = 0
        print(time.strftime("%H:%M:%S"), "GPU", "/".join(t), "°C →", ans, flush=True)
    except Exception as e:  # keep going: network blips, controller reboot, driver reload
        fails += 1
        if fails in (1, 5) or fails % 30 == 0:
            print(time.strftime("%H:%M:%S"), "send failed:", e, file=sys.stderr, flush=True)
    time.sleep(a.every)
