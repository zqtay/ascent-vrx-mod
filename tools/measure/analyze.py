"""Compute VRX load from snapshot pairs made by vrx_snap.sh.

Usage: python analyze.py <dir> <label> [<label> ...]   (expects <dir>/m_<label>_a and _b)
"""
import re
import sys


def parse(path):
    sec, d = None, {"cpu": {}, "intr": {}, "procs": {}, "mem": {}}
    for line in open(path, encoding="utf-8", errors="replace"):
        line = line.rstrip("\n")
        if line.startswith("#uptime"):
            d["uptime"] = float(line.split()[1])
        elif line.startswith("#temp"):
            d["temp"] = line[5:].strip()
        elif line.startswith("#"):
            sec = line[1:].strip()
        elif sec == "stat" and line.startswith("cpu"):
            f = line.split()
            d["cpu"][f[0]] = [int(x) for x in f[1:]]
        elif sec == "intr" and ":" in line:
            name, rest = line.split(":", 1)
            f = rest.split()
            counts = []
            for x in f:
                if x.isdigit():
                    counts.append(int(x))
                else:
                    break
            if counts:
                d["intr"][name.strip()] = (sum(counts), " ".join(f[len(counts):])[-40:])
        elif sec == "procs" and line.strip():
            m = re.match(r"(\d+) \((.*)\) \S+ (.*)", line)
            if m:
                rest = m.group(3).split()
                d["procs"][int(m.group(1))] = (m.group(2), int(rest[10]) + int(rest[11]))  # utime+stime
        elif sec == "mem" and ":" in line:
            k, v = line.split(":")
            d["mem"][k] = int(v.split()[0])
    return d


def report(dirn, label):
    a, b = parse(f"{dirn}/m_{label}_a"), parse(f"{dirn}/m_{label}_b")
    dt = b["uptime"] - a["uptime"]
    hz = 100.0
    print(f"=== {label}  ({dt:.1f} s)")
    for c in sorted(b["cpu"]):
        x, y = a["cpu"][c], b["cpu"][c]
        tot = sum(y[:8]) - sum(x[:8])
        idle = (y[3] + y[4]) - (x[3] + x[4])
        print(f"  {c:5s} busy {100.0 * (tot - idle) / tot:5.1f}%")
    rows = []
    for pid, (name, t1) in b["procs"].items():
        if pid in a["procs"] and a["procs"][pid][0] == name:
            pct = (t1 - a["procs"][pid][1]) / hz / dt * 100
            if pct >= 0.5:
                rows.append((pct, name, pid))
    print("  processes (% of one core):", ", ".join(f"{n}[{p}] {c:.1f}" for c, n, p in sorted(rows, reverse=True)[:8]))
    irq = []
    for k, (n1, desc) in b["intr"].items():
        if k in a["intr"]:
            r = (n1 - a["intr"][k][0]) / dt
            if r >= 5:
                irq.append((r, k, desc))
    print("  interrupts/s:", "; ".join(f"{k} {desc.strip()} {r:.0f}" for r, k, desc in sorted(irq, reverse=True)[:12]))
    print(f"  temp: {a.get('temp')} -> {b.get('temp')}   MemFree {b['mem'].get('MemFree')} kB")


if __name__ == "__main__":
    for lab in sys.argv[2:]:
        report(sys.argv[1], lab)
