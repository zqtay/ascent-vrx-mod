#!/bin/sh
# Read-only load snapshot pair for the VRX: run "vrx_snap.sh <label> <seconds>".
# Writes /tmp/m_<label>_a and /tmp/m_<label>_b (proc stat, per-process stat, interrupts,
# temperature, memory). Deltas are computed on the PC by tools/measure/analyze.py.
snap() {
    {
        echo "#uptime $(cat /proc/uptime)"
        echo "#temp $(/etc/temp_ar9301.sh 1 2>/dev/null | tail -1)"
        echo "#stat"
        grep '^cpu' /proc/stat
        echo "#intr"
        cat /proc/interrupts
        echo "#procs"
        for p in /proc/[0-9]*; do cat "$p/stat" 2>/dev/null; echo; done
        echo "#mem"
        grep -E '^(MemFree|Cached|Buffers):' /proc/meminfo
    } > "$1"
}
snap /tmp/m_$1_a
sleep "${2:-15}"
snap /tmp/m_$1_b
echo "snap $1 done"
