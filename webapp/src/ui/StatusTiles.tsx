// The Status tab's overview: one tile per item, in groups ordered by what you check first (the
// link and the picture, then the outputs, then the VRX, then the mod's own version).
// Each tile: icon and name, the state on the right (icon + word, never colour alone), the key
// numbers as labelled figures, and the rest as label-value lines.
import type { ReactNode } from "react";
import { COMPONENTS, componentState, installedFiles, pendingFiles, runningNow } from "../core/components";
import { radioView } from "../core/radio";
import { FAN_HOT_C } from "../core/recipes";
import { Ico, Notice, State, STATUS_ICONS, type LucideIcon } from "./icons";

const STATE_TEXT = { current: "up to date", different: "another version than this app's", partial: "incomplete", missing: "" } as const;
/** CPU use from which the bar turns amber (percent of all cores) */
const CPU_WARN_PCT = 85;

export function uptimeText(s: string | undefined) {
  const v = Number(s);
  if (!s || Number.isNaN(v)) return "?";
  const m = Math.floor(v / 60);
  return m < 1 ? `${Math.round(v)} s` : m < 120 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const isRunning = (pid: string | undefined) => !!pid && pid !== "0";

function Tile({ icon, title, state, children, wide }: { icon: LucideIcon; title: string; state?: ReactNode; children?: ReactNode; wide?: boolean }) {
  return (
    <section className={wide ? "tile wide" : "tile"}>
      <div className="tile-head">
        <h4>
          <Ico icon={icon} />
          {title}
        </h4>
        {state}
      </div>
      {children}
    </section>
  );
}

/** A figure: a small label above, the value large, its unit small; a percentage can show its bar under the number. */
function Stat({ label, value, unit, note, title, bar }: { label: string; value: ReactNode; unit?: string; note?: string; title?: string; bar?: { pct: number; warnAt?: number } }) {
  return (
    <div className={bar ? "stat with-bar" : "stat"} title={title}>
      <div className="stat-label">{label}</div>
      <div className="stat-value">
        {value}
        {unit && <span className="stat-unit"> {unit}</span>}
      </div>
      {bar && <Meter pct={bar.pct} label={label} warnAt={bar.warnAt} />}
      {note && <div className="stat-note">{note}</div>}
    </div>
  );
}

/** A bar for a percentage of a whole: a neutral fill on a lighter track of the same grey; amber from `warnAt`. */
function Meter({ pct, label, warnAt }: { pct: number; label: string; warnAt?: number }) {
  const v = Math.max(0, Math.min(100, pct));
  return (
    <div className="meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(v)}>
      <div className={warnAt !== undefined && v >= warnAt ? "meter-fill warn" : "meter-fill"} style={{ width: `${v}%` }} />
    </div>
  );
}

/** Label-value lines under the figures. */
function Lines({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="tile-lines">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="tile-group">
      <h3 className="tile-group-title">{title}</h3>
      <div className="tiles">{children}</div>
    </section>
  );
}

export function StatusTiles({ s }: { s: Record<string, string> }) {
  const files = installedFiles(s);
  const pending = pendingFiles(s);
  const radio = radioView(s);
  const run = runningNow(s);
  const notInstalled = (name: string) => files !== null && !files.has(name);
  const fanCurve = s.fan_mode === "curve";
  const temp = Number(s.fan_temp_c);
  const outdated = files ? COMPONENTS.filter((c) => ["different", "partial"].includes(componentState(c.id, files))) : [];
  const installedParts = files ? COMPONENTS.filter((c) => componentState(c.id, files) !== "missing") : [];

  return (
    <div className="status-tiles">
      <Group title="Link and picture">
        {radio && (
          <Tile
            icon={STATUS_ICONS.radio}
            title="Radio"
            state={
              radio.state === "connected" ? (
                <State kind="on">connected</State>
              ) : radio.state === "searching" ? (
                <State kind="off">no link</State>
              ) : radio.state === "unavailable" ? (
                <State kind="off">no answer</State>
              ) : (
                <State kind="off">unknown</State>
              )
            }
          >
            {radio.state === "connected" && (
              <div className="stats">
                {radio.signal !== undefined && (
                  <Stat
                    label="Signal"
                    value={radio.signal}
                    note="lower is stronger"
                    title="The radio's signal level, probably the received power in −dBm: lower is stronger. Around 25 with the air unit next to the VRX."
                  />
                )}
                {radio.mbps && <Stat label="Rate" value={radio.mbps} unit="Mbit/s" />}
                {radio.mcs !== undefined && <Stat label="MCS" value={radio.mcs} />}
              </div>
            )}
            {radio.state === "searching" && <p className="muted small">Searching for the drone: the VRX scans its channels.</p>}
            {radio.state === "unavailable" && <p className="muted small">Caddx's radio daemon didn't answer{radio.error ? ` (${radio.error})` : ""}.</p>}
            {radio.state !== "unavailable" && (radio.channel || radio.uplinkDbm) && (
              <Lines
                rows={[
                  ...(radio.channel ? ([["Channel", radio.channel]] as [string, ReactNode][]) : []),
                  ...(radio.uplinkDbm ? ([["Uplink", `${radio.uplinkDbm} dBm`]] as [string, ReactNode][]) : []),
                ]}
              />
            )}
          </Tile>
        )}
        <Tile
          icon={STATUS_ICONS.videoApp}
          title="Video app"
          state={isRunning(s.proc_ar_ldy_gnd) ? <State kind="on">running</State> : <State kind="bad">not running</State>}
        >
          <p className="muted small">Caddx's ar_ldy_gnd: the goggle picture{isRunning(s.proc_ar_ldy_gnd) ? "" : ". Power-cycle the VRX to start it again"}.</p>
        </Tile>
        <Tile
          icon={STATUS_ICONS.frameTap}
          title="Frame tap"
          state={run.video ? <State kind="on">loaded</State> : <State kind={s.tap_fault === "disabled" ? "bad" : "off"}>not loaded</State>}
        >
          <p className={run.video || s.tap_fault !== "disabled" ? "muted small" : "bad small"}>
            {run.video ? "In Caddx's video app, the source of the webcam, RTSP and the Video tab. It encodes only while someone watches." : `${run.videoWhy?.[0]?.toUpperCase()}${run.videoWhy?.slice(1)}.`}
          </p>
        </Tile>
      </Group>

      <Group title="Outputs">
        <Tile
          icon={STATUS_ICONS.webcam}
          title="Webcam"
          state={
            notInstalled("uvc_stream") ? (
              <State kind="off">not installed</State>
            ) : run.webcam ? (
              isRunning(s.proc_uvc_stream) ? (
                <State kind="on">running</State>
              ) : (
                <State kind="bad">not running</State>
              )
            ) : (
              <State kind={s.uvc_fault === "disabled" ? "bad" : "off"}>off</State>
            )
          }
        >
          {!notInstalled("uvc_stream") &&
            (run.webcam ? (
              <Lines rows={[["In the USB device", s.webcam_in_usb === "1" ? "yes" : "not yet"]]} />
            ) : (
              <p className={s.uvc_fault === "disabled" ? "bad small" : "muted small"}>{`${run.webcamWhy?.[0]?.toUpperCase()}${run.webcamWhy?.slice(1)}.`}</p>
            ))}
        </Tile>
        <Tile
          icon={STATUS_ICONS.rtsp}
          title="RTSP"
          state={
            notInstalled("rtspd") ? (
              <State kind="off">not installed</State>
            ) : s.rtsp_listening === "1" ? (
              <State kind="on">listening</State>
            ) : (
              <State kind="off">not listening yet</State>
            )
          }
        >
          {!notInstalled("rtspd") && s.rtsp_listening === "1" && (
            <div className="stats">
              <Stat label="Viewers" value={s.rtsp_clients ?? "0"} />
            </div>
          )}
          {!notInstalled("rtspd") && !run.video && <p className="muted small">No video this boot.</p>}
        </Tile>
        <Tile icon={STATUS_ICONS.remote} title="Remote access">
          <Lines
            rows={[
              [
                "remoted",
                notInstalled("remoted") ? (
                  <State kind="off">not installed</State>
                ) : s.http_listening === "1" ? (
                  <State kind="on">listening</State>
                ) : (
                  <State kind="off">not listening yet</State>
                ),
              ],
              [
                "DHCP",
                notInstalled("dhcpd") ? (
                  <State kind="off">not installed</State>
                ) : isRunning(s.proc_dhcpd) ? (
                  <State kind="on">running</State>
                ) : (
                  <State kind="off">not running</State>
                ),
              ],
            ]}
          />
        </Tile>
      </Group>

      <Group title="VRX">
        <Tile
          icon={STATUS_ICONS.fan}
          title="Fan"
          state={
            fanCurve ? (
              <State kind="on">curve</State>
            ) : (
              <State kind="off">{notInstalled("fan_ctl.sh") ? "stock, controller not installed" : "stock"}</State>
            )
          }
        >
          <div className="stats">
            <Stat label="Speed" value={fanCurve ? s.fan_pct ?? "?" : "100"} unit="%" bar={{ pct: fanCurve ? Number(s.fan_pct) || 0 : 100 }} />
            {fanCurve && Number.isFinite(temp) && <Stat label="Chip" value={temp.toFixed(1)} unit="°C" />}
          </div>
          {fanCurve && Number.isFinite(temp) && temp >= FAN_HOT_C && (
            <p className="bad small">At or above {FAN_HOT_C} °C: the fan runs at 100 %.</p>
          )}
        </Tile>
        <Tile icon={STATUS_ICONS.system} title="System">
          <div className="stats">
            {s.cpu_busy !== undefined ? (
              <Stat
                label="CPU"
                value={s.cpu_busy}
                unit="%"
                note={`last ${s.cpu_window ?? 10} s, ${s.cpu_cores ?? 2} cores`}
                bar={{ pct: Number(s.cpu_busy), warnAt: CPU_WARN_PCT }}
              />
            ) : (
              <Stat label="Load" value={s.loadavg?.split(" ")[0] ?? "?"} />
            )}
            {s.mem_available_kb && (
              <Stat
                label="Memory"
                value={Math.round(Number(s.mem_available_kb) / 1024)}
                unit="MB free"
                // the total from mod version 7 builds after 2026-11-28; older ones send only the free memory
                {...(Number(s.mem_total_kb) > 0 && {
                  note: `of ${Math.round(Number(s.mem_total_kb) / 1024)} MB`,
                  title: "Total: the memory Linux manages, without what the firmware reserves for video at boot",
                  bar: { pct: 100 - (100 * Number(s.mem_available_kb)) / Number(s.mem_total_kb) },
                })}
              />
            )}
          </div>
          <Lines rows={[["Up", uptimeText(s.uptime)]]} />
        </Tile>
      </Group>

      <Group title="Mod">
        <Tile
          icon={STATUS_ICONS.mod}
          title="Mod"
          state={outdated.length ? <State kind="bad">{outdated.length === 1 ? "1 part outdated" : `${outdated.length} parts outdated`}</State> : <State kind="on">up to date</State>}
        >
          <Lines
            rows={[
              ["Version", s.version ?? "?"],
              ["Boot", s.boot ?? "?"],
            ]}
          />
          {files && (
            <details className="tile-parts">
              <summary>
                {installedParts.length} part{installedParts.length === 1 ? "" : "s"} installed
              </summary>
              <ul>
                {installedParts.map((c) => {
                  const st = componentState(c.id, files);
                  return (
                    <li key={c.id}>
                      {st === "current" ? <State kind="on">{c.title}</State> : <State kind="bad">{`${c.title} (${STATE_TEXT[st]})`}</State>}
                    </li>
                  );
                })}
              </ul>
            </details>
          )}
          {pending.length > 0 && (
            <Notice kind="timer" className="small">
              Uploaded, installed at the next power-on: {pending.join(", ")}
            </Notice>
          )}
        </Tile>
      </Group>
    </div>
  );
}
