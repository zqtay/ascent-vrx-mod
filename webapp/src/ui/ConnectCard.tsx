import type { DeviceInfo } from "../core/otra";
import { connectVia, type SerialTransport } from "../core/connect";
import { SUPPORTED_VERSION } from "../core/recipes";
import { BUTTON_ICONS, CircleCheck, Ico, Lead } from "./icons";

interface Props {
  transport: SerialTransport | null;
  info: DeviceInfo | null;
  versionOk: boolean;
  busy: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  /** opens How it works on the Connection tab */
  onHelp: () => void;
}

export function ConnectCard({ transport, info, versionOk, busy, onConnect, onDisconnect, onHelp }: Props) {
  return (
    <section className="card">
      <div className="card-head">
        <span className={`step ${transport && versionOk ? "ok" : ""}`}>1</span>
        <h2>Connect</h2>
      </div>
      {!transport ? (
        <>
          {connectVia() === "WebUSB" ? (
            <p className="muted">
              Plug the VRX into this phone, wait for it to boot, then pick <b>Sirius</b> and allow Chrome to use it when Android asks.
            </p>
          ) : (
            <p className="muted">
              Plug in the VRX, wait for it to boot, then pick <b>Sirius - CDC Abstract Control Model (ACM) (COMx)</b>. Close the Caddx PC Tool first.
            </p>
          )}
          <div className="row">
            <button className="primary" onClick={onConnect} disabled={busy}>
              <Lead icon={BUTTON_ICONS.connect} />
              Connect…
            </button>
            <button className="link small" onClick={onHelp}>
              <Lead icon={BUTTON_ICONS.help} />
              Which port?
            </button>
          </div>
        </>
      ) : (
        <>
          <dl className="facts">
            <dt>Firmware</dt>
            <dd className={versionOk ? "good" : "bad"}>
              {info?.version ?? "unknown"} {versionOk ? <Ico icon={CircleCheck} /> : `(needs ${SUPPORTED_VERSION})`}
            </dd>
            <dt>Device</dt>
            <dd>{info?.model ?? "unknown"}</dd>
            <dt>Port</dt>
            <dd>
              {transport.label}
              {transport.via === "WebUSB" && <span className="muted"> · WebUSB</span>}
            </dd>
          </dl>
          <button onClick={onDisconnect} disabled={busy}>
            <Lead icon={BUTTON_ICONS.disconnect} />
            Disconnect
          </button>
        </>
      )}
    </section>
  );
}
