import type { ReactNode } from "react";

interface Part {
  name: string;
  tag: string;
  why: ReactNode;
  use: ReactNode;
}

const PARTS: Part[] = [
  {
    name: "USB webcam (UVC)",
    tag: "Phone · modes: Webcam + RTSP, Webcam only",
    why: (
      <>
        The VRX shows up as a standard USB camera. Android camera apps bring their own webcam driver, so this works on any phone with USB-C/OTG. A
        small library inside the Caddx video app sends each frame to a spare hardware H.264 encoder, so the DVR keeps recording.
      </>
    ),
    use: (
      <>
        Plug the VRX into the phone and open a USB camera app (e.g. “USB Camera”). No setup. Windows camera apps can't show H.264, so use RTSP on a PC.
      </>
    ),
  },
  {
    name: "RTSP stream",
    tag: "PC · modes: Webcam + RTSP, RTSP only",
    why: (
      <>
        The Caddx video app already contains an RTSP server that is never switched on; the patch switches it on. It runs over the VRX's USB network
        link (RNDIS). The DVR pauses while a viewer is connected (Caddx's own behaviour).
      </>
    ),
    use: (
      <>
        Open <code>rtsp://192.168.3.102/live.ch01</code> in VLC. One-time on Windows: in Device Manager, set the RNDIS device's driver to Microsoft →{" "}
        <i>Remote NDIS Compatible Device</i>.
      </>
    ),
  },
  {
    name: "DHCP server",
    tag: "Automatic",
    why: (
      <>
        The VRX's USB network has a fixed address (<code>192.168.3.102</code>) but hands out none, so a PC would need a manual IP. This gives the PC{" "}
        <code>192.168.3.20</code>–<code>.29</code>. No gateway or DNS is sent, so the PC's internet is unaffected.
      </>
    ),
    use: (
      <>
        Nothing to do. If the PC gets no <code>192.168.3.x</code> address, set <code>192.168.3.10/24</code> by hand.
      </>
    ),
  },
  {
    name: "Telnet shell",
    tag: "Optional · Patch option",
    why: <>A root shell for development and debugging (logs, files, processes). Port 23, no password, reachable only over the USB cable.</>,
    use: (
      <>
        <code>telnet 192.168.3.102</code>. Leave it off unless you need it.
      </>
    ),
  },
];

export function Guide() {
  return (
    <details className="guide" id="how-it-works">
      <summary>How it works</summary>
      <div className="guide-body">
        {PARTS.map((p) => (
          <section key={p.name} className="part">
            <div className="part-head">
              <h3>{p.name}</h3>
              <span className="muted small">{p.tag}</span>
            </div>
            <dl>
              <dt>Why</dt>
              <dd>{p.why}</dd>
              <dt>Use</dt>
              <dd>{p.use}</dd>
            </dl>
          </section>
        ))}
        <p className="muted small">
          Installing: the VRX's updater can only write files, so the app uploads them under temporary names plus a list of their sizes. At the
          next power-on a hook in the boot script moves them into place, but only if every file arrived complete. Restore writes the stock scripts
          plus a one-time cleanup that deletes everything.
        </p>
      </div>
    </details>
  );
}
