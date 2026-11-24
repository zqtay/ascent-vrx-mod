import { useEffect, useState, type ReactNode } from "react";
import vlcPng from "../../assets/vlc.png";
import puttyPng from "../../assets/putty.png";
import rndisPng from "../../assets/rndis.png";
import comportPng from "../../assets/comport.png";
import {
  patchBootActions, patchOverview, RESTORE_BOOT_ACTIONS, restoreOverview, STATUS_BOOT_ACTIONS, statusOverview, USB_MODE_BOOT_ACTIONS, usbModeOverview,
  type BootActions, type FileChange,
} from "../core/recipes";
import { BootList, FileGroups } from "./PlanList";

interface Part {
  name: string;
  tag: string;
  /** what it is and why it's there */
  about: ReactNode;
  /** how to use it, as numbered steps */
  steps: ReactNode[];
  /** remarks after the steps (not a step) */
  note?: ReactNode;
  shot?: { src: string; alt: string; caption: ReactNode };
}

const PARTS: Part[] = [
  {
    name: "Connecting this app",
    tag: "PC · Chrome or Edge · needed for Patch, Restore and USB mode",
    about: (
      <>
        The app talks to the VRX's updater over its USB serial port (Web Serial), the same port the Caddx PC Tool uses. Windows installs the
        driver for it automatically, and only one program can use the port at a time.
      </>
    ),
    steps: [
      <>Plug the VRX into the PC and wait for it to boot.</>,
      <>Close the Caddx PC Tool and any serial terminal.</>,
      <>
        Click <i>Connect…</i> in this app.
      </>,
      <>
        Pick <b>Sirius - CDC Abstract Control Model (ACM) (COMx)</b> → <i>Connect</i>. The COM number varies by PC.
      </>,
    ],
    note: (
      <>
        Not listed? Replug the USB cable and wait for the VRX to boot. “Access denied”: another program or browser tab still has the port open. In
        Device Manager the same port shows up as <i>Ports → USB Serial Device (COMx)</i>.
      </>
    ),
    shot: {
      src: comportPng,
      alt: "Browser dialog: wants to connect to a serial port, listing Sirius - CDC Abstract Control Model (ACM) (COM7)",
      caption: <>Step 4: the browser's port picker (here COM7)</>,
    },
  },
  {
    name: "USB webcam (UVC)",
    tag: "Phone · modes: Webcam + RTSP, Webcam only",
    about: (
      <>
        The VRX shows up as a standard USB camera. Android camera apps bring their own webcam driver, so this works on any phone with USB-C/OTG. A
        small library inside the Caddx video app sends each frame to a spare hardware H.264 encoder, so the DVR keeps recording.
      </>
    ),
    steps: [
      <>Plug the VRX into the phone with a USB-C/OTG cable.</>,
      <>Open a USB camera app (e.g. “USB Camera”) and allow it to use the VRX.</>,
    ],
    note: <>No setup needed. Windows camera apps can't show H.264, so use RTSP on a PC.</>,
  },
  {
    name: "RTSP stream",
    tag: "PC · modes: Webcam + RTSP, RTSP only",
    about: (
      <>
        The Caddx video app already contains an RTSP server that is never switched on; the patch switches it on. It runs over the VRX's USB network
        link (RNDIS). The DVR pauses while a viewer is connected (Caddx's own behaviour).
      </>
    ),
    steps: [
      <>
        Set up the USB network once (see <i>USB network</i> below).
      </>,
      <>
        In VLC: <i>Media</i> → <i>Open Network Stream</i>.
      </>,
      <>
        Enter <code>rtsp://192.168.3.102/live.ch01</code> → <i>Play</i>.
      </>,
    ],
    shot: {
      src: vlcPng,
      alt: "VLC: Media menu, Open Network Stream, with the network URL rtsp://192.168.3.102/live.ch01 entered",
      caption: <>Steps 2–3: VLC → Media → Open Network Stream</>,
    },
  },
  {
    name: "USB network (Windows setup + DHCP)",
    tag: "PC · used by RTSP and telnet; not needed for this app or the phone webcam",
    about: (
      <>
        The VRX is also a USB network adapter (RNDIS) at <code>192.168.3.102</code>. Windows doesn't load a driver for it by itself, so it shows up
        as <i>RNDIS</i> under <i>Other devices</i>. The patch's DHCP server gives the PC an address (<code>192.168.3.20</code>–<code>.29</code>), so
        no manual IP is needed. No gateway or DNS is sent, so the PC's internet is unaffected.
      </>
    ),
    steps: [
      <>Plug in the VRX and wait for it to boot.</>,
      <>
        Open Device Manager (Win+X → <i>Device Manager</i>).
      </>,
      <>
        Under <i>Other devices</i>, right-click <i>RNDIS</i> → <i>Update driver</i>.
      </>,
      <>
        <i>Browse my computer for drivers</i>.
      </>,
      <>
        <i>Let me pick from a list of available drivers on my computer</i>.
      </>,
      <>
        Device type: <i>Network adapters</i> → <i>Next</i>.
      </>,
      <>
        Manufacturer <i>Microsoft</i>, model <i>Remote NDIS Compatible Device</i> → <i>Next</i>.
      </>,
      <>
        Confirm the driver warning with <i>Yes</i>. The VRX now appears under <i>Network adapters</i>.
      </>,
    ],
    note: (
      <>
        One-time only. If the PC then gets no <code>192.168.3.x</code> address, set <code>192.168.3.10/24</code> on the adapter by hand.
      </>
    ),
    shot: {
      src: rndisPng,
      alt: "Device Manager with RNDIS under Other devices, and the Update Drivers dialog with Microsoft and Remote NDIS Compatible Device selected",
      caption: <>Step 7: Microsoft → Remote NDIS Compatible Device (RNDIS is still under Other devices on the left)</>,
    },
  },
  {
    name: "Telnet shell",
    tag: "Optional · Patch option, for development",
    about: <>A root shell for development and debugging (logs, files, processes). Port 23, no password, reachable only over the USB cable.</>,
    steps: [
      <>
        Patch with <i>Enable root shell</i> ticked, then set up the USB network once (see <i>USB network</i>).
      </>,
      <>
        Run <code>telnet 192.168.3.102</code>, or in PuTTY: host <code>192.168.3.102</code>, port <code>23</code>, connection type <b>Other → Telnet</b>{" "}
        (not SSH) → <i>Open</i>.
      </>,
      <>Press Enter if the window stays black.</>,
    ],
    note: <>Leave telnet off unless you need it.</>,
    shot: {
      src: puttyPng,
      alt: "PuTTY session settings: host 192.168.3.102, port 23, connection type Other: Telnet",
      caption: <>Step 2: PuTTY, connection type Other → Telnet</>,
    },
  },
];

export type GuideTab = "connection" | "patch";

const ACTIONS: { name: string; about: ReactNode; files: FileChange[]; boot: BootActions }[] = [
  {
    name: "Patch",
    about: <>Installs the mod, or updates it on a VRX that is already patched. The telnet and USB mode options change two of the files.</>,
    files: patchOverview(),
    boot: patchBootActions(),
  },
  {
    name: "Restore",
    about: <>Puts the stock boot scripts back. The mod files are removed at the next power-on, after which the VRX runs exactly as stock.</>,
    files: restoreOverview(),
    boot: RESTORE_BOOT_ACTIONS,
  },
  {
    name: "USB mode",
    about: <>Writes only the USB mode setting. No firmware image needed.</>,
    files: usbModeOverview(),
    boot: USB_MODE_BOOT_ACTIONS,
  },
  {
    name: "Status",
    about: (
      <>
        Reads what the mod is doing and its logs. Runs automatically when you connect. Nothing is written to flash, except by{" "}
        <b>Re-enable webcam</b>, which appears only after a webcam crash.
      </>
    ),
    files: statusOverview(),
    boot: STATUS_BOOT_ACTIONS,
  },
];

export function Guide({ tab, onTab, onBack }: { tab: GuideTab; onTab: (t: GuideTab) => void; onBack: () => void }) {
  const [zoom, setZoom] = useState<Part["shot"] | null>(null);
  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setZoom(null);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom]);
  return (
    <section className="guide-page" aria-labelledby="guide-title">
      <h2 id="guide-title" className="guide-title">How it works</h2>
      <nav className="tabs" role="tablist">
        {(
          [
            ["connection", "Connection"],
            ["patch", "VRX patch"],
          ] as [GuideTab, string][]
        ).map(([id, label]) => (
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? "tab active" : "tab"} onClick={() => onTab(id)}>
            {label}
          </button>
        ))}
      </nav>

      {tab === "connection" && (
        <>
          <p className="muted">How to watch the video and reach the VRX. The USB mode decides whether the webcam, RTSP or both run.</p>
          <div className="guide-body">
            {PARTS.map((p) => (
              <section key={p.name} className="part">
                <div className="part-head">
                  <h3>{p.name}</h3>
                  <span className="muted small">{p.tag}</span>
                </div>
                <p>{p.about}</p>
                <h4 className="steps-head">Steps</h4>
                <ol className="steps">
                  {p.steps.map((st, i) => (
                    <li key={i}>{st}</li>
                  ))}
                </ol>
                {p.note && <p className="muted small">{p.note}</p>}
                {p.shot && (
                  <figure className="shot">
                    <button className="shot-btn" onClick={() => setZoom(p.shot)} aria-label={`Enlarge: ${p.shot.alt}`}>
                      <img src={p.shot.src} alt={p.shot.alt} />
                    </button>
                    <figcaption className="muted small">{p.shot.caption}</figcaption>
                  </figure>
                )}
              </section>
            ))}
          </div>
        </>
      )}

      {tab === "patch" && (
        <>
          <p className="muted">What each action writes to the VRX, and what happens at power-on.</p>
          <div className="guide-body">
            <section className="part">
              <h3>How the files get onto the VRX</h3>
              <p>
                The app uses the VRX's updater over the USB serial port, the same file upload the Caddx PC Tool uses. It can only write files: it can't
                delete, rename or set permissions. So Patch uploads files under temporary names plus a list of their sizes, then the boot script. At the
                next power-on a hook in the boot script moves the files into place, but only if every file arrived complete. Boot scripts are written
                last, so an interrupted upload leaves the VRX booting as before. Restore writes the stock scripts plus a one-time cleanup.
              </p>
            </section>
            {ACTIONS.map((a) => (
              <section key={a.name} className="part">
                <h3>{a.name}</h3>
                <p>{a.about}</p>
                <FileGroups files={a.files} />
                <BootList boot={a.boot} />
              </section>
            ))}
            <section className="part">
              <h3>Status and logs</h3>
              <p>
                The updater can't send files back, so the mod includes a small status agent (<code>vrxmod_agent</code>). The app uploads a short request
                to <code>/tmp/vrxmod_req</code> (RAM). The agent sees it, deletes it, and writes the answer straight to the same serial port: the live
                state and the logs. The Caddx updater itself is not changed. A VRX without the agent never answers, and the app then reports that the
                mod isn't installed.
              </p>
              <p>
                Logs are in <code>/tmp/vrxmod</code> in RAM and start fresh at every power-on: the boot hook, the agent (processes starting and
                exiting), the webcam, its encoder, the RTSP launcher and the DHCP server. Each is kept under 96 KB. Kept in flash:{" "}
                <code>vrxmod_events.log</code> (one line per boot, installs and webcam crashes, under 16 KB) and the safeguard flag. Use Save all logs in
                the Status tab to keep a copy, for example to report a problem.
              </p>
            </section>
            <section className="part">
              <h3>Webcam crash safeguard</h3>
              <p>
                The VRX's USB is one device with several functions: network, serial and, with the mod, the webcam. Once the webcam is part of it, the
                Artosyn webcam driver keeps all of USB connected only while the webcam streamer runs. If the streamer exits, USB disappears, serial
                included, until the next power-cycle. The goggles themselves keep working.
              </p>
              <p>
                If that happens, the webcam start script writes <code>vrxmod_uvc_fault.txt</code>. At every later power-on the boot hook skips the
                webcam: Webcam + RTSP runs as RTSP only, and Webcam only runs as Off. The serial port therefore stays reachable. The app shows the crash
                (exit code, boot number, the last log lines) on connect, and <b>Re-enable webcam</b> tries the webcam again at the next power-on. Patching
                again also re-enables it. Stopping the streamer by a signal, as a reboot does, doesn't count as a crash.
              </p>
            </section>
            <section className="part">
              <h3>Nothing else changes</h3>
              <p>
                The bootloader, kernel, system partition, <code>/factory</code> and every Caddx program stay stock, and no firmware is flashed. Everything
                the app and the mod write to flash is in <code>/usrdata/fpv</code> in the VRX's internal flash; the SD card is not used. Logs and status
                requests are in <code>/tmp</code> (RAM). A stock Caddx firmware update also removes the mod.
              </p>
            </section>
          </div>
        </>
      )}

      <div>
        <button onClick={onBack}>← Back to the app</button>
      </div>
      {zoom && (
        <div className="zoom" role="dialog" aria-modal="true" aria-label={zoom.alt} onClick={() => setZoom(null)}>
          <img src={zoom.src} alt={zoom.alt} />
          <p className="small">{zoom.caption} · click or press Esc to close</p>
        </div>
      )}
    </section>
  );
}
