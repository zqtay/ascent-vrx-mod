import type { DeviceInfo } from "../core/otra";
import type { WebSerialTransport } from "../core/webserial";
import { SUPPORTED_VERSION } from "../core/recipes";

interface Props {
  transport: WebSerialTransport | null;
  info: DeviceInfo | null;
  versionOk: boolean;
  busy: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}

export function ConnectCard({ transport, info, versionOk, busy, onConnect, onDisconnect }: Props) {
  return (
    <section className="card">
      <div className="card-head">
        <span className={`step ${transport && versionOk ? "ok" : ""}`}>1</span>
        <h2>Connect</h2>
      </div>
      {!transport ? (
        <>
          <p className="muted">
            Plug in the VRX, wait for it to boot, then pick its serial port (“USB Serial Device”). No driver needed. Close the Caddx PC Tool first.
          </p>
          <button className="primary" onClick={onConnect} disabled={busy}>
            Connect…
          </button>
        </>
      ) : (
        <>
          <dl className="facts">
            <dt>Firmware</dt>
            <dd className={versionOk ? "good" : "bad"}>
              {info?.version ?? "unknown"} {versionOk ? "✓" : `(needs ${SUPPORTED_VERSION})`}
            </dd>
            <dt>Device</dt>
            <dd>{info?.model ?? "unknown"}</dd>
            <dt>Port</dt>
            <dd>{transport.label}</dd>
          </dl>
          <button onClick={onDisconnect} disabled={busy}>
            Disconnect
          </button>
        </>
      )}
    </section>
  );
}
