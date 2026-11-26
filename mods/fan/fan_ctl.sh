#!/bin/sh
# Fan controller of the Ascent VRX USB Mod (/usrdata/fpv/mods/fan_ctl.sh), started by the boot hook.
#
# The stock firmware runs the fan (PWM output pwm1, 25 kHz) at 100 % all the time: GlassesUI sets it
# once at start. This sets the fan from the chip temperature instead, along a curve, and writes the
# duty cycle again whenever it differs (so GlassesUI's one write at start is overridden).
#
# Temperature: the stock /etc/temp_ar9301.sh (the chip's sensor, in 1/10000 degC, steps of 0.53 degC).
# Curve: mods/fan_curve.txt (written by the web app's Patch or Fan tab), lines "<degC> <percent>"
# (interpolated, sorted by temperature), or the word "off" to leave the fan to the stock firmware.
# No file is the same as "off" (the boot hook doesn't start this without one).
#
# Safety:
#   - never below MIN_PCT; 100 % at or above HOT_C, and whenever the temperature can't be read;
#   - faster at once, slower by at most STEP_DOWN percent per cycle;
#   - 100 % again when it stops (TERM/INT/HUP, e.g. at a reboot). A SIGKILL can't be caught: the fan
#     then stays where it was.
# State for the status (statusd): $VL/fan (fan_temp_c=, fan_pct=, fan_mode=). Log: $VL/fan.log.
#
# For tests, everything can be pointed elsewhere: VD, VL, FAN_PWM (the pwm1 directory), FAN_TEMP (the
# temperature command), FAN_INTERVAL (seconds); "fan_ctl.sh once" runs one cycle and exits,
# "fan_ctl.sh cycles N" runs N cycles without sleeping.
VD=${VD:-/usrdata/fpv/mods}
VL=${VL:-/tmp/mods}
PWM=${FAN_PWM:-/sys/class/pwm/pwmchip0/pwm1}
TEMP_CMD=${FAN_TEMP:-/etc/temp_ar9301.sh 1}
INTERVAL=${FAN_INTERVAL:-3}
MIN_PCT=40       # never slower than this
HOT_C=80         # at or above: 100 %, logged
STEP_DOWN=2      # percent per cycle when slowing down

mkdir -p $VL
up() { cut -d' ' -f1 /proc/uptime 2>/dev/null; }
log() { echo "[$(up)] fan: $*" >>$VL/fan.log; }
boot() { sed -n 's/^boot=//p' $VL/state 2>/dev/null; }

curve() {
    if [ -f $VD/fan_curve.txt ]; then
        grep -v '^[[:space:]]*#' $VD/fan_curve.txt | grep -v '^[[:space:]]*$'
    else
        echo off
    fi
}

# temperature in 1/100 degC, or nothing if it can't be read (or is implausible)
read_temp() {
    t=$($TEMP_CMD 2>/dev/null | tail -n 1 | tr -cd '0-9-')
    case "$t" in ''|-) return ;; esac
    t=$((t / 100))
    [ $t -gt -5000 ] && [ $t -lt 15000 ] && echo $t
}

# percent for a temperature in 1/100 degC, along the curve (linear between points)
pct_for() {
    tc=$1
    curve | awk -v t="$tc" -v minp=$MIN_PCT '
        NF >= 2 { n++; x[n] = $1 * 100; y[n] = $2 }
        END {
            if (n == 0) { print 100; exit }
            if (t <= x[1]) p = y[1]
            else if (t >= x[n]) p = y[n]
            else for (i = 1; i < n; i++) if (t >= x[i] && t <= x[i + 1]) {
                p = (x[i + 1] == x[i]) ? y[i + 1] : y[i] + (y[i + 1] - y[i]) * (t - x[i]) / (x[i + 1] - x[i]); break }
            p = int(p + 0.5)
            if (p < minp) p = minp
            if (p > 100) p = 100
            print p
        }'
}

set_pct() {
    [ -w $PWM/duty_cycle ] || return 1
    period=$(cat $PWM/period 2>/dev/null)
    [ -n "$period" ] && [ "$period" -gt 0 ] 2>/dev/null || return 1
    want=$((period * $1 / 100))
    [ "$(cat $PWM/duty_cycle 2>/dev/null)" = "$want" ] || echo $want >$PWM/duty_cycle
}

state() { printf 'fan_temp_c=%s\nfan_pct=%s\nfan_mode=%s\n' "$1" "$2" "$3" >$VL/fan.tmp && mv -f $VL/fan.tmp $VL/fan; }

stop() {
    set_pct 100
    state "${TEMP_TXT:-?}" 100 stopped
    log "stopped: fan back to 100 %"
    exit 0
}

CUR=100
HOT=0
LAST_LOG=-1
cycle() {
    if [ "$(curve | head -n 1 | tr -d '[:space:]')" = off ]; then
        if [ "$MODE" = curve ]; then
            # switched off while running: back to the stock speed
            set_pct 100
            CUR=100
        fi
        [ "$MODE" = off ] || log "off (fan_curve.txt says off, or isn't there): the fan is left to the stock firmware"
        MODE=off
        state "?" "?" off
        return
    fi
    MODE=curve
    t=$(read_temp)
    if [ -z "$t" ]; then
        target=100
        TEMP_TXT="?"
        [ "$NOTEMP" = 1 ] || log "temperature unreadable: 100 %"
        NOTEMP=1
    else
        NOTEMP=0
        TEMP_TXT="$((t / 100)).$(printf '%02d' $((t % 100 < 0 ? -(t % 100) : t % 100)))"
        if [ $t -ge $((HOT_C * 100)) ]; then
            target=100
            if [ $HOT = 0 ]; then
                log "$TEMP_TXT degC: at or above $HOT_C degC, 100 %"
                echo "boot $(boot): fan controller: $TEMP_TXT degC, at or above $HOT_C degC, fan 100 %" >>$VD/events.log
            fi
            HOT=1
        else
            HOT=0
            target=$(pct_for $t)
        fi
    fi
    if [ $target -ge $CUR ]; then
        CUR=$target
    else
        CUR=$((CUR - STEP_DOWN))
        [ $CUR -lt $target ] && CUR=$target
    fi
    if set_pct $CUR; then
        # a line when the speed changes by 5 % or more, and once a minute
        now=$(up | cut -d. -f1)
        if [ $LAST_LOG -lt 0 ] || [ $((CUR - LOGGED)) -ge 5 ] || [ $((LOGGED - CUR)) -ge 5 ] || [ $((now - LAST_LOG)) -ge 60 ]; then
            log "$TEMP_TXT degC -> $CUR % (curve says $target %)"
            LOGGED=$CUR
            LAST_LOG=$now
        fi
    fi
    state "$TEMP_TXT" $CUR curve
}

if [ "$1" = once ] || [ "$1" = cycles ]; then  # tests: one cycle, or N cycles without sleeping
    n=${2:-1}
    while [ $n -gt 0 ]; do cycle; n=$((n - 1)); done
    exit 0
fi

trap stop TERM INT HUP
log "started (every $INTERVAL s)"
# GlassesUI creates pwm1 when it starts; wait for it (the fan stays as the stock firmware set it)
i=0
while [ ! -w $PWM/duty_cycle ] && [ $i -lt 120 ]; do sleep 1; i=$((i + 1)); done
[ -w $PWM/duty_cycle ] || log "warning: $PWM not there after 120 s; trying anyway"
while true; do
    cycle
    sleep $INTERVAL &
    wait $!
done
