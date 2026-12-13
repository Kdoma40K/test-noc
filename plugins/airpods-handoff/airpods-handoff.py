#!/usr/bin/env python3
"""AirPods swap hotkey (SUPER+SHIFT+A): toggle laptop <-> iPhone and show a 5s card
with the AirPods icon and L / Case / R battery rings (popup.qml)."""
import json, os, re, subprocess, sys, time

CTL = os.environ.get("LIBREPODS_CTL", os.path.expanduser("~/.local/bin/librepods-ctl"))

def log(*a): print("[airpods-handoff]", *a, file=sys.stderr, flush=True)

def status():
    try:
        out = subprocess.run([CTL, "status"], capture_output=True, text=True, timeout=5).stdout
        return json.loads(out)
    except Exception:
        return None

QML = os.path.join(os.path.dirname(os.path.abspath(__file__)), "popup.qml")
EMPTY = {"left": {"level": -1}, "right": {"level": -1}, "case": {"level": -1}}

def notify(title, body=""):
    subprocess.run(["notify-send", "-a", "AirPods", "-t", "4000", "-i", "audio-headphones", title, body])

def airpods_mac():
    """Paired AirPods address. The daemon has none while disconnected, so ask BlueZ."""
    name = ""
    try:
        for l in open(os.path.expanduser("~/.config/AirPodsTrayApp/AirPodsTrayApp.conf")):
            if l.startswith("deviceName="):
                name = l.split("=", 1)[1].strip()
    except OSError:
        pass
    out = subprocess.run(["bluetoothctl", "devices", "Paired"], capture_output=True, text=True).stdout
    out = re.sub(r"\x1b\[[0-9;]*m", "", out)   # bluetoothctl colours its output
    for l in out.splitlines():
        parts = l.split(" ", 2)
        if len(parts) == 3 and parts[0] == "Device" and name and parts[2] == name:
            return parts[1]
    return ""

def connect_airpods():
    """True once BlueZ reports connected. The iPhone can hold them, so retry."""
    mac = airpods_mac()
    if not mac:
        return False
    for _ in range(3):
        subprocess.run(["bluetoothctl", "connect", mac], capture_output=True, timeout=20)
        time.sleep(1.5)
        info = subprocess.run(["bluetoothctl", "info", mac], capture_output=True, text=True).stdout
        if "Connected: yes" in info:
            return True
    return False

def icon_for(s):
    v = "max" if s.get("is_headset") else "pro" if s.get("is_pro_series") else "buds"
    pods = [s.get(k, {}) for k in ("left", "right")]
    if any(p.get("charging") for p in pods):
        v += "-charging"
    elif any(0 <= p.get("level", -1) <= 20 for p in pods if p.get("available")):
        v += "-low"
    return os.path.join(os.path.dirname(QML), "icons", v + ".svg")

def show_card(s, caption):
    s = s or EMPTY
    rt = os.environ.get("XDG_RUNTIME_DIR", "/tmp")
    data, qml = os.path.join(rt, "airpods-popup.json"), os.path.join(rt, "airpods-popup.qml")
    json.dump({"caption": caption, "icon": icon_for(s),
               "left": s["left"], "right": s["right"], "case": s["case"]}, open(data, "w"))
    open(qml, "w").write(open(QML).read().replace("__DATA__", data))
    subprocess.run(["qml6", qml], capture_output=True,
                   env={**os.environ, "QML_XHR_ALLOW_FILE_READ": "1"}, timeout=30)

def swap():
    """Hotkey: on the laptop -> release to the iPhone; otherwise pull them here.
    Either way a 5s card shows the result."""
    s = status()
    if s and s.get("connected"):
        subprocess.run([CTL, "disconnect"])
        # keep the last battery reading; the daemon has nothing once they drop
        show_card(s, "Released")
    elif connect_airpods():
        for _ in range(10):   # wait for the daemon's control link and battery data
            s = status()
            if s and s.get("connected") and s["left"].get("available"):
                break
            time.sleep(0.5)
        show_card(s, "Connected")
    else:
        notify("Couldn't connect AirPods", "iPhone may be holding them. Try once more.")

if __name__ == "__main__":
    swap()
