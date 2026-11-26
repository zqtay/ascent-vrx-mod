# PWM outputs: buzzer, fan, backlight (firmware 18.21.10)

The VRX has one PWM controller with 8 channels, `/sys/class/pwm/pwmchip0` (`npwm` = 8). Three are used: the buzzer, the fan and the LCD backlight. Every program drives them through the kernel's sysfs files (`export`, `pwm<n>/period`, `duty_cycle`, `enable`), with nothing to tell which program wrote a value: the last write wins.

Read on the VRX on 2026-11-25 (boot 5, USB mode `rtsp`, about 6 min after power-on):

| Channel | Period | Duty | What it drives | Set by |
|---|---|---|---|---|
| `pwm0` | 1 ms (1 kHz) | 0 | [**The buzzer**](#the-buzzer-pwm0) | `run.sh` (a click at boot), `GlassesUI` (buzzer setting, warnings, calibration), the updater `ar_fpv_upgrade` (upload, pairing and upgrade beeps) |
| `pwm1` | 40 µs (25 kHz, the usual 4-wire fan frequency) | 40,000 ns = 100 % | [**The fan**](#the-fan-pwm1). Confirmed by ear: at duty 20,000 (50 %) it slows down audibly | `GlassesUI` (`platform_pwm_ctrl_fan`), once at start. With the mod: its fan controller ([../mods/fan.md](../mods/fan.md)) |
| `pwm5` | 20 µs (50 kHz) | 9,000 ns = 45 % | LCD backlight (`run.sh`: `LCD_A, LCD_K`, 95 % at boot) | `run.sh`, then `GlassesUI` (brightness) |

## The buzzer (`pwm0`)

A plain PWM output: the buzzer sounds while `pwm0` is enabled with a duty cycle above 0. It isn't a GPIO. (Older notes listed GPIO 108 as the buzzer: GPIO 108 is an LED output of the updater, see [the LED timer](#the-led-timer-gpio-108).)

| Who | How |
|---|---|
| `/usrdata/run.sh` | At boot: `export`, period 1,000,000 ns, duty 100,000 (10 %), `enable` 1, `usleep 5000`, `enable` 0. A 5 ms click |
| `GlassesUI` | Its own copy of `beep_pwm_ctrl` / `platform_pwm_ctrl`. Settings and texts: *Buzzer*, `buzzer_volume`, *Buzzer warning* (battery, `formbattery::slotBuzzerSwitchChange`), the calibration steps ("When you hear a beep, proceed to the next level of calibration") |
| `ar_fpv_upgrade` (the updater) | `AR_FPV_UPGRADE_BeepPwmCtrl`, called from its beep timer (below), the pairing beep timer `AR_FPV_MATCH_BeepTimerEvent`, and `GndKeyReceiveThread` (the pair button) |

### How the updater beeps

Addresses in `/usr/bin/ar_fpv_upgrade` (not position-independent, so the same in memory):

| Function | What it does |
|---|---|
| `AR_FPV_UPGRADE_BeepPwmCtrl(channel, on, mode)` (`0x41c58c`) | `on` = 1: 5 % duty for 50 ms (`mode` 1: 1 s; `mode` 3: stays on). `on` = 0: duty 0. Calls `platform_pwm_ctrl(channel, 1,000,000 ns, percent, duration_us, …)` |
| `platform_pwm_ctrl` (`0x43c740`) | `export`s the channel if needed, then `enable` 0, period, duty, `enable` 1. With a duration: `usleep`, duty 0, `enable` 0. Without one (an off call) it leaves the channel enabled at duty 0 |

The channel comes from the updater's settings struct (`AR_FPV_UPGRADE_GetOtaMgt()` returns `0x4f9240`; byte 6 is the beep channel, 0 on this VRX).

### The beep timer, and the chirping after every upload

`AR_FPV_UPGRADE_BeepTimerEvent` (`0x41c704`) runs on a timer with a tick of about 100 ms. It reads the **state byte** `0x4f9242` (struct byte 2):

| State | Meaning | Beep |
|---|---|---|
| 0 | Nothing since the updater started | None |
| 1 | Upload session started | A 50 ms chirp every 16 ticks (about every 1.7 s), until power-off |
| 2 | Upgrade in progress | A 50 ms chirp every other tick |
| 3 | Upgrade done | One 1 s beep |

In state 1 it counts ticks in `0x4f9488`. After 8 ticks it calls `BeepPwmCtrl(channel, flag, 0)` with the flag at `0x4f9490`, toggles the flag and resets the counter. Every other call is an off call, so the buzzer chirps every 16 ticks.

**What sets the state.** The updater only ever writes 1, 2 or 3; it never writes 0 back. 0 is only the start value: the state byte, the counter and the flag are all in `.bss` (`0x4f9200`–`0x500558`), which the kernel fills with zeros when the program starts.

| Writer | Value | When |
|---|---|---|
| Upload command `0x72` (`AR_FPV_UPGRADE_TtycomThreadCreat_V1`, `0x439644`) | 1 | Every upload session with no payload, on device types 1 and 5 (this VRX: 5). Also adds a beep timer: `AR_COMMON_TIMER_AddTask(BeepTimerEvent, 1, 1, 0)` |
| `main` (`0x43b1b0`) | 1 | Only in upgrade mode 0 (struct byte 5; this VRX: 1). Also adds the beep timer |
| `AR_FPV_UPGRADE_OtaParserPara` (`0x41d590`) | 1 | Only when struct byte 1 isn't 0 (this VRX: 0) |
| `AR_FPV_GND_UpgradeProcessThread`, `AR_FPV_SKY_UpgradeProcessThread`, `AR_FPV_UPGRADE_SDImgManage`, `AR_FPV_UPGRADE_FailDisplay` | 2, 3 | A real firmware upgrade, or one that failed |

So on this VRX, **every upload over the serial port** (`0x72`) starts the chirping, and it lasts until power-off. Uploads come from the mod's web app (Patch, USB mode, Fan, every status read), from `otra_client.py` and `vrx_http.py token`, and from Caddx's PC tool. The only `AR_COMMON_TIMER_DelTask` call is in `GndKeyReceiveThread`, so nothing removes the timer either. By the code, every `0x72` adds another timer that advances the same counter, which would make the chirps come faster after many uploads. That isn't confirmed yet: the measurement below showed the ~100 ms tick of one timer.

**Measured on the VRX** (2026-11-26, read-only, through `/proc/<pid>/mem`, about 2 min after power-on and one upload):
- the process is `/tmp/ar_fpv_upgrade -c 1 -b 0 -r 16`, and its code in memory matches the file (`GetOtaMgt` at `0x415f2c` = `20 07 00 90 00 00 09 91 c0 03 5f d6`);
- the struct starts `01 00 01 00 05 01 00 00`: state 1, device type 5, upgrade mode 1, beep channel 0;
- the counter steps about every 100 ms and resets after 8; the flag toggles with each reset;
- `pwm0/duty_cycle` read 50,000 (5 % of 1,000,000) once, in the middle of a call with the counter at 8.

### The LED timer (GPIO 108)

`AR_FPV_UPGRADE_LedTimerEvent` (`0x41c91c`) also reads the state byte. In state 1 it toggles LED 108 on every tick; in state 2 it keeps it on; in state 3 it switches it on for 2 s, then off. `leds_on` and `leds_off` write `/sys/class/gpio/gpio108/value` (and `gpio109`), active low (`'0'` = on). On this VRX the LED timer doesn't run (its counter `0x4f9498` stays 0) and GPIOs 108 and 109 aren't exported, so the state byte only drives the buzzer here.

### Silencing the upload chirp

Not done yet. What was considered:

| Approach | Verdict |
|---|---|
| Switch `pwm0` off from outside (`enable` 0, duty 0) | Doesn't last: `platform_pwm_ctrl` writes period, duty and `enable` again on every call. Sysfs gives no notice of a write, so another program can only poll and switch it off after the chirp has started (a chirp is 50 ms) |
| Take the pin away (`unexport` `pwm0`, or set the pin to GPIO with a register write) | Silences the buzzer for everyone: also `GlassesUI`'s battery warning and calibration beeps. The updater would also `export` it again |
| Reset the state byte to 0 regularly (for example `statusd`'s 1 s tick, writing 0 to the state, counter and flag through `/proc/<pid>/mem` when the state is 1) | Works, with small races, all of them cosmetic: the updater can change the state between the read and the write (a real upgrade starting would lose its progress beep), and a timer tick in progress can still chirp once or store its counter and flag after the reset. With several timers, a 1 s check can miss the first chirp |
| **Patch one instruction once:** at `0x41c884`, the timer's "state is 1?" branch `b.ne 0x41c910` (`61 04 00 54`) becomes `b 0x41c910` (`23 00 00 14`) | Preferred. State 1 then does nothing; the upgrade beeps (states 2 and 3) and the other beeps stay. One 4-byte write through `/proc/<pid>/mem` when the mod starts, after checking the process and the original bytes; no polling and no races (a single branch instruction may be replaced while it runs on ARMv8, and the kernel flushes the instruction cache for the write). A reboot undoes it: the updater is copied from flash to `/tmp` and started fresh at every power-on |

Only the beep and LED timers read the state byte, so neither the reset nor the patch changes uploads, replies or flashing. Both write into the updater's memory and haven't been tested on the VRX.

## The fan (`pwm1`)

**The stock fan speed is hard-coded at 100 % in `GlassesUI`** (firmware 18.21.10, stripped binary; addresses from its disassembly):

| Function | What it does |
|---|---|
| `platform_pwm_ctrl_fan(channel, period, percent)` (`0x489b88`) | Sets a PWM output through `/sys/class/pwm/pwmchip0/pwm<channel>` |
| `fan_set(percent)` (`0x486ec0`) | Returns −1 above 100; otherwise calls it with channel 1 and period 40,000 ns. Any speed from 0 to 100 % would work |
| `fan_full()` (`0x418100`) | The only caller of `fan_set`: `if (fan_level != 100) { fan_set(100); fan_level = 100; }`. A global remembers the value, so it writes once |
| `0x433f78` | The only caller of `fan_full()`: apparently the routine that processes the radio link's status (strings `set_disconnect, bb_connected …`, `tssi`, `txgain`, `freq_ofst`) |

There's no temperature reading on this path and no value other than 100. The mod's fan controller sets the speed from the temperature instead ([../mods/fan.md](../mods/fan.md)). Because `fan_level` stays 100, `GlassesUI` doesn't write the fan again, so a value written from outside lasts until the next power-on.

The fan's speed is `echo <0..40000> > /sys/class/pwm/pwmchip0/pwm1/duty_cycle`. It's a RAM setting, so it's back to `GlassesUI`'s value at the next power-on. During the test (2026-11-25) a changed value stayed for the 10 s of the test, and 100 % stayed unchanged for the next minute. The SoC temperature was steady at about 58–59 (`/etc/temp_ar9301.sh 1` gives 590,000 and 584,680; `run.sh` waits at boot while it's 1,120,000 or more, so the unit is probably 1/10,000 °C). Running with less airflow wasn't tried for longer than 10 s.

## The LCD backlight (`pwm5`)

`run.sh` sets it up at boot (`#pwm_5, LCD_A, LCD_K, 50KHz default(2K~60K)`): period 20,000 ns, duty 19,000 (95 %). `GlassesUI` sets the brightness afterwards (45 % in the reading above).
