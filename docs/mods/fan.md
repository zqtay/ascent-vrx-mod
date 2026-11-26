# Fan controller

The stock firmware runs the VRX's fan at full speed all the time: `GlassesUI` sets it to 100 % once at start, and nothing reads a temperature ([../stock/system-architecture.md](../stock/system-architecture.md#pwm-outputs-sysclasspwmpwmchip0-8-channels)). The mod's fan controller [`mods/fan/fan_ctl.sh`](../../mods/fan/fan_ctl.sh) sets the speed from the chip temperature instead, along a curve. It's optional and off until you switch it on: Patch installs it as `/usrdata/fpv/mods/fan_ctl.sh` while the part *Fan controller* is selected (the default), but the boot hook starts it, in every USB mode, only when the setting `/usrdata/fpv/mods/fan_curve.txt` is there.

## How it works

Every 3 seconds the controller:
1. reads the chip temperature with the stock `/etc/temp_ar9301.sh 1` (the on-die sensor, in 1/10,000 °C, in steps of 0.53 °C);
2. looks up the speed on the curve, interpolating between its points;
3. writes the duty cycle of `pwm1` (`/sys/class/pwm/pwmchip0/pwm1/duty_cycle`, period 40,000 ns). It writes again whenever the value differs, which overrides `GlassesUI`'s one write of 100 % at start.

It starts when the boot hook runs and waits until `GlassesUI` has created `pwm1`.

## Switching it on, and the curve

In the web app's **Fan** tab, on a patched VRX with the fan controller installed: Off (the stock 100 %) or Temperature curve, with a curve editor. It shows what's on the VRX now (the curve, and the live temperature and speed when the controller runs) and starts from that curve. *Save fan setting* uploads `mods_set_fan_curve.txt`, which the hook moves to `mods/fan_curve.txt` at the next power-on. The setting applies from that power-on.

The editor takes 2 to 8 points, with a chart of the result (the shaded area is the 80 °C limit, a dashed line the current temperature). Temperatures are whole °C from 20 to 90 and must rise from point to point; speeds are whole percent from 40 to 100 and must not drop as the temperature rises. The app won't save a curve that breaks these rules. *Reset to default* restores the conservative default curve:

| Temperature | Fan |
|---|---|
| up to 45 °C | 60 % |
| 55 °C | 75 % |
| 62 °C | 90 % |
| from 68 °C | 100 % |

The file has comment lines starting with `#`, then one `<°C> <percent>` line per point, or the single word `off`:

```
# Fan controller setting, written by the Ascent VRX USB Mod app ...
45 60
55 75
62 90
68 100
```

| `fan_curve.txt` | At power-on | While running |
|---|---|---|
| not there (a fresh install, or the default *Keep current* never changed) | The controller isn't started: the stock 100 % | – |
| `off` | Started, but leaves the fan alone (`fan_mode=off` in the status) | – |
| a curve | Started: the fan follows the curve | – |
| changed to `off` while running (by hand) | – | Back to 100 % within a cycle |

The controller reads the file at every cycle, so a file changed by hand (for example with `python tools/device/vrx_http.py push`) takes effect within seconds. The web app's uploads apply at the next power-on, like every other setting.

## Safety

- **Floor:** never slower than 40 %, whatever the curve says.
- **Hard limit:** 100 % at or above 80 °C, with a line in `mods/events.log`.
- **No temperature:** 100 % whenever it can't be read, or the reading is implausible.
- **Smoothing:** it speeds up immediately and slows down by at most 2 % per cycle, so from 100 % to 40 % takes about 90 seconds.
- **When it stops:** stopped with `TERM`, `INT` or `HUP` (for example at a reboot), it sets 100 % first. A `SIGKILL` can't be caught, for example from the kernel when memory runs out; the fan then stays at its last speed.

## Status and logs

| File (RAM) | Content |
|---|---|
| `/tmp/mods/fan` | `fan_temp_c=`, `fan_pct=`, `fan_mode=` (`curve`, `off` or `stopped`). `statusd` adds these lines to its status, which the Status tab shows as *Fan*, and sends `fan_curve.txt` with it (the Fan tab reads the installed curve from it) |
| `/tmp/mods/fan.log` | A line at start, when the speed changes by 5 % or more, once a minute, and at stop. `statusd` trims it like the other logs |

## Tested on the VRX (2026-11-26)

These were run from `/tmp`, before a Patch, against the real sensor and fan:
- **The curve and smoothing:** at 54.21 °C the curve gives 74 %. The fan went from 100 % down to 74 % in 2 % steps over 36 seconds.
- **Stopping:** `TERM` put it back to 100 % within 2 seconds, and the controller ended.

The web app's tests also cover:
- the curve values and the interpolation, with the default curve as the app writes it;
- the 40 % floor and the 80 °C limit, with its event line;
- an unreadable temperature, `off`, and no setting file;
- the gradual slow-down;
- the setting file (writing, reading back, the editor's rules, and that the preview matches the script);
- that the hook starts the controller only when the setting file is there.

**Not tested on the VRX yet:** the Fan tab upload. The hook starting the controller from the setting worked after the 2026-11-26 Patch (a `fan_curve.txt` was already installed).

**Not measured yet:** how warm the VRX gets at lower speeds over a longer time, with video running. The default curve is deliberately conservative until then.
