import { useEffect, useState, type ReactNode } from "react";
import vlcPng from "../../assets/vlc.png";
import rndisPng from "../../assets/rndis.png";
import comportPng from "../../assets/comport.png";
import {
  patchBootActions, patchOverview, RESTORE_BOOT_ACTIONS, restoreOverview, STATUS_BOOT_ACTIONS, statusOverview, USB_MODE_BOOT_ACTIONS, usbModeOverview, FAN_BOOT_ACTIONS, fanOverview,
  type BootActions, type FileChange,
} from "../core/recipes";
import { BootList, FileGroups } from "./PlanList";

interface Part {
  /** anchor for links into the guide (element id "guide-<id>") */
  id?: string;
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
    tag: "PC · Chrome or Edge · needed for everything in this app",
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
    tag: "Phone · USB mode: Webcam + network video",
    about: (
      <>
        The VRX shows up as a standard USB camera. Android camera apps bring their own webcam driver, so this works on any phone with USB-C/OTG. A
        small library inside the Caddx video app sends each frame to a spare hardware H.264 encoder, so the DVR keeps recording. The same encoder
        feeds RTSP and the Live tab, and it only runs while someone watches.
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
    tag: "PC · USB modes: Webcam + network video, Network video only",
    about: (
      <>
        The mod's RTSP server (rtspd) serves the video as an RTSP stream over the VRX's USB network link (RNDIS): the same H.264 as the webcam, 1280×720 at about
        30 fps. It runs in its own program, not inside the Caddx video app, and the DVR keeps recording while you watch.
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
    note: (
      <>
        VLC buffers a second by default, which adds up to about 2 s of delay. For less, set <i>Show more options</i> → <i>Caching</i> to about 150
        ms. The Live tab has no buffer at all.
      </>
    ),
    shot: {
      src: vlcPng,
      alt: "VLC: Media menu, Open Network Stream, with the network URL rtsp://192.168.3.102/live.ch01 entered",
      caption: <>Steps 2–3: VLC → Media → Open Network Stream</>,
    },
  },
  {
    name: "Live tab: video and terminal",
    tag: "PC · Chrome or Edge · needs the USB network",
    about: (
      <>
        The Live tab shows the video right in this app, decoded as it arrives with no player buffer, and opens a root shell on the VRX for
        development and debugging. Both talk to the mod's remoted over the USB network. remoted makes a new access key at every boot, and the app
        reads it over the serial port, so other programs and web pages on the PC can't use them.
      </>
    ),
    steps: [
      <>
        Set up the USB network once (see <i>USB network</i> below).
      </>,
      <>Connect this app to the VRX as usual (serial port). It reads the access key from the mod's status.</>,
      <>
        Open the <i>Live</i> tab → <i>Start video</i> or <i>Open terminal</i>.
      </>,
    ],
    note: <>If the browser asks to allow access to devices on your local network, allow it: that is the VRX on the USB cable.</>,
  },
  {
    id: "usb-network",
    name: "USB network (Windows setup + DHCP)",
    tag: "PC · only for RTSP and the Live tab",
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
];

export type GuideTab = "connection" | "patch";

const ACTIONS: { name: string; about: ReactNode; files: FileChange[]; boot: BootActions }[] = [
  {
    name: "Patch",
    about: <>Installs the parts of the mod you tick, or updates them on a VRX that is already patched; parts you deselect are removed at the next power-on. The USB mode and the fan controller are set in their own tabs.</>,
    files: patchOverview(),
    boot: patchBootActions(),
  },
  {
    name: "Restore",
    about: <>Puts the stock boot script back. The mod files are removed at the next power-on, after which the VRX runs exactly as stock.</>,
    files: restoreOverview(),
    boot: RESTORE_BOOT_ACTIONS,
  },
  {
    name: "USB mode",
    about: <>Writes only the USB mode setting.</>,
    files: usbModeOverview(),
    boot: USB_MODE_BOOT_ACTIONS,
  },
  {
    name: "Fan",
    about: <>Writes only the fan controller setting: Off (the stock 100 %), or the temperature curve.</>,
    files: fanOverview(),
    boot: FAN_BOOT_ACTIONS,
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

export function Guide({ tab, onTab, onBack, focus }: { tab: GuideTab; onTab: (t: GuideTab) => void; onBack: () => void; focus?: string | null }) {
  const [zoom, setZoom] = useState<Part["shot"] | null>(null);
  // opened from a link to one section: scroll to it once the guide is shown
  useEffect(() => {
    if (tab === "connection" && focus) document.getElementById(`guide-${focus}`)?.scrollIntoView({ block: "start" });
  }, [tab, focus]);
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
          <p className="muted">How to connect, and how to watch the video.</p>
          <div className="guide-body">
            {PARTS.map((p) => (
              <section key={p.name} id={p.id ? `guide-${p.id}` : undefined} className="part">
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
                create folders, delete, rename or set permissions. So Patch uploads files under temporary names next to the mod's folder, plus a list of
                their sizes, then the boot script. At the next power-on a hook in the boot script creates the folder <code>/usrdata/fpv/mods</code> and
                moves the files in, but only if every file arrived complete. Settings (USB mode, re-enabling the webcam) are uploaded the same way and
                moved in at the next power-on. The boot script is written after the files, so an interrupted upload leaves the VRX booting as before. Restore writes
                the stock script plus a one-time cleanup.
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
                The updater can't send files back, so the mod includes a small status daemon (<code>mods/statusd</code>). The app uploads a short
                request to <code>/tmp/mods/req/status</code> (RAM). statusd sees it, deletes it, and writes the answer straight to the same serial port: the
                live state, the logs, and remoted's access key. The Caddx updater itself is not changed. A VRX without statusd never
                answers, and the app then reports that the mod isn't installed.
              </p>
              <p>
                With that key, while the Status tab is open, the app reads the live state once a second from remoted over the USB network
                instead (the logs only on Refresh). Over serial that would be one upload per second, and every upload keeps a file open in the
                updater until power-off.
              </p>
              <p>
                Two more daemons serve the USB network: rtspd the RTSP stream (port 554), and remoted the Live tab's video and terminal (port 8080). Each
                viewer or session
                runs in its own process, so a problem there can't affect the goggles or the serial port.
              </p>
              <p>
                Logs are in <code>/tmp/mods</code> in RAM and start fresh at every power-on: the boot hook, the daemons (statusd: processes
                starting and exiting; rtspd and remoted: viewers and sessions), the webcam, the frame tap, the DHCP server, the crash collector and the fan
                controller. Each is kept under 96 KB. Kept in flash:{" "}
                <code>mods/events.log</code> (one line per boot, installs and webcam crashes, under 16 KB) and the safeguard flag. Use Save all logs in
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
                If that happens, the webcam start script writes <code>mods/uvc_fault.txt</code>. At every later power-on the boot hook skips the
                webcam: Webcam + network video runs as Network video only. The serial port therefore stays reachable. The app shows the crash
                (exit code, boot number, the last log lines) on connect, and <b>Re-enable webcam</b> tries the webcam again at the next power-on. Patching
                again also re-enables it. Stopping the streamer by a signal, as a reboot does, doesn't count as a crash.
              </p>
              <p>
                The frame tap (<code>vo_tap.so</code>) runs inside the Caddx video app, so a crash there stops the goggle video until a power-cycle.
                It has its own safeguard: if the video app crashes while the frame tap is loaded, the mod's crash collector writes{" "}
                <code>mods/vo_tap_fault.txt</code>, and from the next power-on the VRX starts the video app without the frame tap, exactly as stock
                (the USB mode runs as Off). The app shows the crash on connect, and <b>Re-enable video output</b> loads the frame tap again at the
                next power-on.
              </p>
              <p>
                Crash reports: the mod hands every crash dump to its crash collector (<code>crashd</code>). For the mod's own programs, and for the
                video app while the frame tap is loaded, it writes a short report (registers, code addresses, stack) to{" "}
                <code>mods/crash/</code> instead of a core dump of up to tens of MB in the small flash; every other program still gets its stock{" "}
                <code>core</code> file. The reports are listed with the logs in the Status tab.
              </p>
            </section>
            <section className="part">
              <h3>Nothing else changes</h3>
              <p>
                The bootloader, kernel, system partition, <code>/factory</code> and every Caddx program stay stock, and no firmware is flashed. Everything
                the app and the mod write to flash is in <code>/usrdata/fpv</code> in the VRX's internal flash: the folder <code>mods</code> and the
                boot script <code>fpv_gnd_run.sh</code>. The SD card is not used. Logs and status requests are in <code>/tmp</code> (RAM). A stock Caddx firmware update also
                removes the mod.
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
