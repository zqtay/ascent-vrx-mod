// Core tests (Node): npm test
//   VRX_IMG=<path to Ascent_G_Gnd_18_21_10.img (or a synthetic copy)>  enables the image tests.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFrame, OtraClient, type Transport } from "../src/core/otra";
import { loadFirmware } from "../src/core/stock";
import {
  PATCH_PRE, PATCH_POST, RESTORE_PRE, HOOK_DIR, HOOK_LOG, HOOK_INSTALL, HOOK_VIDEO, MANIFEST, MOD_DIR, UVC_FAULT_FILE, STATUSD_REQUEST,
  FPV, RAM_LOGS, HOOK_PRE_SECTIONS, hookSections, VRX_IP,
  manifestFile, patchPlan, restorePlan, patchedGndRun, restoreGndRun, reenableTapStep,
  reenableWebcamStep, type StockScripts,
  DEFAULT_FAN_CURVE, FAN_CURVE_FILE, fanCurveError, fanCurveFile, fanPctAt, fanStep, parseFanCurve,
} from "../src/core/recipes";
import { HOOK_TEXT, PAYLOAD_FILES } from "../src/core/payload.gen";
import { ALL_COMPONENTS, componentFiles, componentState, installedComponents, installedFiles, pendingFiles, runningNow, toggleComponent, withRequirements } from "../src/core/components";
import { crc32, fromBase64 } from "../src/core/bytes";
import { statusdRequestFile, extractReply, NoStatusdError, parseStatusdPayload, parseFault, queryStatusd, replyFromPayload, mergeReply } from "../src/core/statusd";
import { fetchStatus, httpsPage, INSECURE_CONTENT_HINT, netAccess, rtspUrl, TokenRefusedError, wsUrl } from "../src/core/net";
import { radioView } from "../src/core/radio";
import { brokenLinks, inline, parseGuide, slug } from "../scripts/guide-md.mjs";
import { GUIDE_ANCHORS } from "../src/ui/guideTypes";
import { codecFromKeyframe, parseVideoMessage } from "../src/core/video";
import { findAcm, lineCoding, WebUsbTransport, type UsbConfigLike } from "../src/core/webusb";
import { connectVia } from "../src/core/connect";

/** A status reply as statusd writes it (optionally with tty ONLCR turning \n into \r\n). */
function statusdWire(nonce: string, payload: Uint8Array, onlcr = false): string {
  const b64 = Buffer.from(payload).toString("base64").replace(/(.{76})/g, "$1\r\n");
  const s = `\r\nVMRSP1 ${nonce} ${payload.length} ${crc32(payload).toString(16).padStart(8, "0")}\r\n${b64}\r\nVMEND ${nonce}\r\n`;
  return onlcr ? s.replace(/\n/g, "\r\n") : s;
}
const statusdPayload = (files: Record<string, string | null>) =>
  new Uint8Array(
    Buffer.from(
      Object.entries(files)
        .map(([n, t]) => (t === null ? `@missing ${n}\n` : `@file ${n} ${Buffer.byteLength(t)} ${Buffer.byteLength(t)}\n${t}\n`))
        .join(""),
    ),
  );

let failed = 0;
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}: ${(e as Error).message}`);
  }
}
function assert(c: unknown, msg: string): asserts c {
  if (!c) throw new Error(msg);
}
const hex = (d: Uint8Array) => Buffer.from(d).toString("hex");
const text = (d: Uint8Array) => Buffer.from(d).toString("latin1");

/** Fake VRX updater: implements 0x72/0x73/0x74 like ar_fpv_upgrade. */
class FakeVrx implements Transport {
  rx: number[] = [];
  files = new Map<string, Uint8Array>();
  seqs: number[] = [];
  /**
   * Fault injection by 0x74 call number (1-based):
   *  reject  = incomplete chunk: nothing written, reply with the counter unchanged (status 1)
   *  written = chunk written but no reply;  dropped = nothing written, no reply
   *  late    = chunk written, its reply held back and sent just before the reply to the next open (0x73)
   */
  faults = new Map<number, "reject" | "written" | "dropped" | "late">();
  private late: Uint8Array | null = null;
  rejectAll = false;
  /** folders that don't exist: the updater can't open a file in them and sends no reply to the open (0x73) */
  missingFolders = new Set<string>();
  /** simulated statusd: answers a complete request in STATUSD_REQUEST with this payload (null: no statusd) */
  statusd: ((cmd: string) => Uint8Array) | null = null;
  private dataCalls = 0;
  private pend: Uint8Array | null = null;
  private cur = { path: "", size: 0, data: [] as number[] };
  private reply(cmd: number, seq: number, payload: Uint8Array) {
    const f = buildFrame(cmd, payload, seq);
    this.rx.push(...f);
  }
  async write(d: Uint8Array) {
    if (!this.pend) {
      assert(d.length === 0x24, "header must be sent on its own");
      this.pend = d.slice();
      const len = new DataView(this.pend.buffer).getUint32(0x14, true);
      if (len === 0) this.handle(this.pend, new Uint8Array(0));
      return;
    }
    this.handle(this.pend, d);
  }
  private handle(h: Uint8Array, p: Uint8Array) {
    this.pend = null;
    const v = new DataView(h.buffer);
    const cmd = v.getUint32(0x0c, true);
    const seq = v.getUint32(0x18, true);
    this.seqs.push(seq);
    const ok = new Uint8Array(0x14);
    ok.set([0x4f, 0x4b], 0x10);
    if (cmd === 0x3c) this.reply(cmd, seq, new Uint8Array([...Buffer.from("18.21.10\0Ascent_VRX\0OK\0")]));
    else if (cmd === 0x72) {
      this.cur = { path: "", size: 0, data: [] };
      this.reply(cmd, seq, new Uint8Array([...Buffer.from("OK\0")]));
    } else if (cmd === 0x73) {
      const pv = new DataView(p.buffer, p.byteOffset);
      this.cur.size = pv.getUint32(0x40, true);
      this.cur.path = Buffer.from(p.subarray(0x48)).toString("latin1").replace(/\0.*$/s, "");
      if (this.missingFolders.has(this.cur.path.slice(0, this.cur.path.lastIndexOf("/")))) return; // fopen fails: no reply
      this.cur.data = []; // fopen(path, "wb+") truncates
      this.files.set(this.cur.path, new Uint8Array(0));
      if (this.late) this.rx.push(...this.late); // after the client cleared its input: it looks like the answer
      this.late = null;
      this.reply(cmd, seq, new Uint8Array([...Buffer.from("OK\0")]));
    } else if (cmd === 0x74) {
      const fault = this.rejectAll ? "reject" : this.faults.get(++this.dataCalls);
      if (fault === "reject") {
        const r = new Uint8Array(0x14);
        const rv = new DataView(r.buffer);
        rv.setUint32(4, this.cur.data.length, true);
        rv.setUint32(0x0c, 1, true);
        this.reply(cmd, seq, r);
        return;
      }
      if (fault === "dropped") return;
      this.cur.data.push(...p);
      this.files.set(this.cur.path, new Uint8Array(this.cur.data));
      if (fault === "written") return;
      if (fault === "late") {
        const r = new Uint8Array(0x14);
        new DataView(r.buffer).setUint32(4, this.cur.data.length, true);
        this.late = buildFrame(cmd, r, seq); // a 0x74 reply, with no "OK" in it
        return;
      }
      this.files.set(this.cur.path, new Uint8Array(this.cur.data));
      new DataView(ok.buffer).setUint32(4, this.cur.data.length, true);
      this.reply(cmd, seq, ok);
      const m = this.cur.path === STATUSD_REQUEST && this.statusd && Buffer.from(this.cur.data).toString().match(/^mods-req 1 (\w+)\n(\w+)\nend\n$/);
      if (m) this.rx.push(...Buffer.from(statusdWire(m[1], this.statusd!(m[2]), true), "latin1"));
    } else throw new Error(`fake VRX got forbidden command ${cmd}`);
  }
  async read(n: number) {
    if (this.rx.length < n) throw new Error("timeout");
    return new Uint8Array(this.rx.splice(0, n));
  }
  async readAvailable(timeoutMs: number) {
    if (!this.rx.length) await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 20)));
    // hand the bytes over in odd-sized pieces, like a serial port
    return new Uint8Array(this.rx.splice(0, 333));
  }
  discard() {
    this.rx = [];
  }
}

// TEST_SH=dash runs the shell tests in a minimal POSIX shell, closer to the VRX's busybox ash than bash
function sh(script: string, cwd: string) {
  return execFileSync(process.env.TEST_SH || "sh", ["-c", script], { cwd, encoding: "utf8" });
}

console.log("protocol");
await test("frames match tools/device/otra_client.py", () => {
  assert(hex(buildFrame(0x3c, new Uint8Array(0), 5)) === "4f545241dc0c0200000000003c0000000200000000000000050000000000000083673c07", "0x3c frame");
  assert(hex(buildFrame(0x74, new Uint8Array([0x61, 0x62, 0x63]), 0x12345)) === "4f545241dc0c020000000000740000000200000003000000452301000000000036619bb6616263", "0x74 frame");
});
await test("refuses flashing / reboot commands", () => {
  for (const c of [0x75, 0x03, 0x76]) {
    let threw = false;
    try {
      buildFrame(c);
    } catch {
      threw = true;
    }
    assert(threw, `command ${c} was not refused`);
  }
});
await test("putFile against a fake VRX (multi-chunk, unique seqs)", async () => {
  const vrx = new FakeVrx();
  const c = new OtraClient(vrx);
  const data = new Uint8Array(1500).map((_, i) => (i * 7) & 0xff);
  await c.putFile("/usrdata/fpv/test.bin", data);
  await c.putFile("/tmp/small", new Uint8Array([1, 2, 3]));
  assert(hex(vrx.files.get("/usrdata/fpv/test.bin")!) === hex(data), "data mismatch");
  assert(new Set(vrx.seqs).size === vrx.seqs.length, "sequence numbers repeat");
  const info = await c.info();
  assert(info.version === "18.21.10" && info.model === "Ascent_VRX", `info ${JSON.stringify(info)}`);
});
await test("putFile recovers from rejected, unanswered and lost chunks", async () => {
  const data = new Uint8Array(8704).map((_, i) => (i * 13 + 5) & 0xff); // 17 chunks
  for (const [label, faults] of [
    ["chunk 16 rejected once (the failure seen on the VRX)", [[16, "reject"]]],
    ["same chunk rejected 3 times in a row", [[3, "reject"], [4, "reject"], [5, "reject"]]],
    ["written but no reply -> file restarted", [[7, "written"]]],
    ["lost without reply -> file restarted", [[2, "dropped"]]],
    ["reply arrives late, just before the next open's (the failure seen on the VRX) -> skipped", [[5, "late"]]],
  ] as [string, [number, "reject" | "written" | "dropped" | "late"][]][]) {
    const vrx = new FakeVrx();
    vrx.faults = new Map(faults);
    const logs: string[] = [];
    const c = new OtraClient(vrx, (m) => logs.push(m), { retryDelayMs: 1 });
    await c.putFile("/usrdata/fpv/x.bin", data);
    assert(hex(vrx.files.get("/usrdata/fpv/x.bin")!) === hex(data), `${label}: data mismatch`);
    assert(logs.some((l) => /resending|Restarting/.test(l)), `${label}: retry not logged`);
    assert(new Set(vrx.seqs).size === vrx.seqs.length, `${label}: sequence numbers repeat`);
  }
});
await test("putFile gives up on a VRX that keeps rejecting", async () => {
  const vrx = new FakeVrx();
  vrx.rejectAll = true;
  const c = new OtraClient(vrx, () => {}, { retryDelayMs: 1 });
  let msg = "";
  try {
    await c.putFile("/usrdata/fpv/x.bin", new Uint8Array(600));
  } catch (e) {
    msg = (e as Error).message;
  }
  assert(/failed after 3 tries/.test(msg), `unexpected: ${msg || "no error"}`);
});

console.log("WebUSB (phones)");
/** The VRX's USB configuration with the webcam: RNDIS 0-1, ACM 2-3, UVC 4-5 (docs/stock/usb-gadget.md). */
const ep = (endpointNumber: number, direction: "in" | "out", type = "bulk") => ({ endpointNumber, direction, type, packetSize: 512 });
const alt = (c: number, s: number, p: number, endpoints: ReturnType<typeof ep>[] = [], alternateSetting = 0) => ({
  alternateSetting, interfaceClass: c, interfaceSubclass: s, interfaceProtocol: p, endpoints,
});
const VRX_USB_CONFIG: UsbConfigLike = {
  interfaces: [
    { interfaceNumber: 0, alternates: [alt(0x02, 0x02, 0xff, [ep(1, "in", "interrupt")])] }, // RNDIS control
    { interfaceNumber: 1, alternates: [alt(0x0a, 0, 0, [ep(2, "in"), ep(1, "out")])] }, // RNDIS data
    { interfaceNumber: 2, alternates: [alt(0x02, 0x02, 0x01, [ep(3, "in", "interrupt")])] }, // ACM control
    { interfaceNumber: 3, alternates: [alt(0x0a, 0, 0, [ep(4, "in"), ep(2, "out")])] }, // ACM data
    { interfaceNumber: 4, alternates: [alt(0x0e, 0x01, 0)] }, // UVC control
    { interfaceNumber: 5, alternates: [alt(0x0e, 0x02, 0), alt(0x0e, 0x02, 0, [ep(5, "in")], 1)] }, // UVC streaming
  ],
};
/** A USBDevice in front of the fake updater: bulk OUT goes to its input, bulk IN returns its output. */
class FakeUsbDevice {
  vendorId = 0x1d75;
  productId = 0x0101;
  configuration: UsbConfigLike | null = VRX_USB_CONFIG;
  claimed: number[] = [];
  control: { request: number; value: number; index: number; data: string }[] = [];
  outEndpoints: number[] = [];
  opened = false;
  unplugged = false;
  /** a phone's cdc_acm bound to the ACM interfaces; detachable: Chrome may take the control interface over */
  kernelDriver: false | "detachable" | "fixed" = false;
  constructor(readonly vrx: FakeVrx) {}
  async open() { this.opened = true; }
  async close() { this.opened = false; }
  async selectConfiguration() {}
  async selectAlternateInterface() {}
  async claimInterface(n: number) {
    if (this.kernelDriver && (n === 2 || n === 3)) {
      // Chrome's detach allowlist: a CDC/ACM control interface only; the driver lets go of both
      if (n === 2 && this.kernelDriver === "detachable") this.kernelDriver = false;
      else throw new DOMException("Unable to claim interface.", "NetworkError");
    }
    this.claimed.push(n);
  }
  async clearHalt() {}
  async controlTransferOut(s: { request: number; value: number; index: number }, d?: Uint8Array) {
    this.control.push({ request: s.request, value: s.value, index: s.index, data: d ? hex(d) : "" });
    return { status: "ok", bytesWritten: d?.length ?? 0 };
  }
  async transferOut(n: number, d: Uint8Array) {
    this.outEndpoints.push(n);
    await this.vrx.write(d);
    return { status: "ok", bytesWritten: d.length };
  }
  async transferIn(n: number, len: number) {
    assert(n === 4, `read from endpoint ${n}`);
    for (;;) {
      if (!this.opened) throw new DOMException("The transfer was cancelled.", "AbortError");
      if (this.unplugged) throw new DOMException("The device was disconnected.", "NotFoundError");
      if (this.vrx.rx.length) {
        const b = new Uint8Array(this.vrx.rx.splice(0, Math.min(len, 100))); // in pieces, like USB packets
        return { status: "ok", data: new DataView(b.buffer) };
      }
      await new Promise((r) => setTimeout(r, 2));
    }
  }
}
/** navigator.usb (and the user agent) for these tests; Node's navigator has neither. */
const usbListeners = new Set<unknown>();
const setNavigator = (props: { usb?: boolean; serial?: boolean; ua?: string }) => {
  const nav = globalThis.navigator as unknown as Record<string, unknown>;
  for (const k of ["usb", "serial", "userAgent"]) delete nav[k];
  if (props.usb) Object.defineProperty(nav, "usb", { configurable: true, value: { addEventListener: (_: string, f: unknown) => usbListeners.add(f), removeEventListener: (_: string, f: unknown) => usbListeners.delete(f) } });
  if (props.serial) Object.defineProperty(nav, "serial", { configurable: true, value: {} });
  if (props.ua) Object.defineProperty(nav, "userAgent", { configurable: true, value: props.ua });
};
await test("finds the ACM serial port among RNDIS and the webcam, refuses a device without one", () => {
  const a = findAcm(VRX_USB_CONFIG);
  assert(JSON.stringify(a) === JSON.stringify({ control: 2, data: 3, alternate: 0, inEndpoint: 4, outEndpoint: 2 }), JSON.stringify(a));
  // stock gadget, no webcam
  assert(findAcm({ interfaces: VRX_USB_CONFIG.interfaces.slice(0, 4) }).data === 3, "stock layout");
  let threw = false;
  try {
    findAcm({ interfaces: VRX_USB_CONFIG.interfaces.slice(0, 2) }); // RNDIS only
  } catch {
    threw = true;
  }
  assert(threw, "took RNDIS for the serial port");
  assert(hex(lineCoding()) === "00c201000000" + "08", hex(lineCoding()));
});
await test("WebUSB only where Web Serial can't list USB ports (Android), else Web Serial", () => {
  const DESKTOP = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
  const PHONE = "Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36";
  const cases: [Parameters<typeof setNavigator>[0], string | null][] = [
    [{ usb: true, serial: true, ua: DESKTOP }, "Web Serial"],
    [{ usb: true, serial: true, ua: PHONE }, "WebUSB"], // Chrome on Android has both
    [{ usb: true, ua: PHONE }, "WebUSB"],
    [{ serial: true, ua: DESKTOP }, "Web Serial"],
    [{ ua: PHONE }, null], // e.g. Firefox
  ];
  try {
    for (const [nav, want] of cases) {
      setNavigator(nav);
      assert(connectVia() === want, `${JSON.stringify(nav)}: ${connectVia()}`);
    }
  } finally {
    setNavigator({});
  }
});
await test("WebUSB transport: info and a multi-chunk upload through the fake VRX, unplug and close", async () => {
  setNavigator({ usb: true });
  try {
    const vrx = new FakeVrx();
    const dev = new FakeUsbDevice(vrx);
    const t = await WebUsbTransport.open(dev as unknown as USBDevice);
    assert(dev.claimed.join() === "2,3", `claimed ${dev.claimed}`); // control first (frees a phone driver's hold), then data; never RNDIS or UVC
    assert(dev.control.map((c) => `${c.request}:${c.value}:${c.index}:${c.data}`).join() === "32:0:2:00c20100000008,34:3:2:", JSON.stringify(dev.control));
    assert(t.label === "USB 1d75:0101" && t.via === "WebUSB", t.label);
    const c = new OtraClient(t);
    const info = await c.info();
    assert(info.version === "18.21.10", JSON.stringify(info));
    const data = new Uint8Array(1500).map((_, i) => (i * 11) & 0xff);
    await c.putFile("/usrdata/fpv/test.bin", data);
    assert(hex(vrx.files.get("/usrdata/fpv/test.bin")!) === hex(data), "data mismatch");
    assert(dev.outEndpoints.every((n) => n === 2), "wrote to the wrong endpoint");
    // closing by the app: no "disconnected" report, the listener is gone
    const lost = { n: 0 };
    t.onDisconnect = () => lost.n++;
    await t.close();
    assert(lost.n === 0 && !dev.opened && usbListeners.size === 0, `after close: lost=${lost.n} open=${dev.opened} listeners=${usbListeners.size}`);
    // unplugged: reported once
    const dev2 = new FakeUsbDevice(new FakeVrx());
    const t2 = await WebUsbTransport.open(dev2 as unknown as USBDevice);
    const unplugs = { n: 0 };
    t2.onDisconnect = () => unplugs.n++;
    dev2.unplugged = true;
    await new Promise((r) => setTimeout(r, 30));
    assert(unplugs.n === 1, `unplug reported ${unplugs.n} times`);
    let threw = false;
    try {
      await t2.write(new Uint8Array(1));
    } catch {
      threw = true;
    }
    assert(threw, "wrote to an unplugged VRX");
    await t2.close();
  } finally {
    setNavigator({});
  }
});

await test("WebUSB transport: a phone's serial driver on the port, taken over or not", async () => {
  setNavigator({ usb: true });
  try {
    // Chrome detaches the phone's driver from the control interface: connects
    const dev = new FakeUsbDevice(new FakeVrx());
    dev.kernelDriver = "detachable";
    const t = await WebUsbTransport.open(dev as unknown as USBDevice);
    assert(dev.claimed.join() === "2,3", `claimed ${dev.claimed}`);
    assert((await new OtraClient(t).info()).version === "18.21.10", "info after the takeover");
    await t.close();
    // it can't: a clear error naming both interfaces, and the device is closed again
    const dev2 = new FakeUsbDevice(new FakeVrx());
    dev2.kernelDriver = "fixed";
    let msg = "";
    try {
      await WebUsbTransport.open(dev2 as unknown as USBDevice);
    } catch (e) {
      msg = (e as Error).message;
    }
    assert(/interface 3: Unable to claim interface\.; control interface: Unable to claim interface\./.test(msg) && /serial driver/.test(msg), msg || "no error");
    assert(!dev2.opened && usbListeners.size === 0, "left open after the failure");
  } finally {
    setNavigator({});
  }
});

console.log("statusd");
await test("request file and reply framing", () => {
  assert(text(statusdRequestFile("ab12", "dump")) === "mods-req 1 ab12\ndump\nend\n", "request shape");
  const p = statusdPayload({ status: "agent=1\nboot=3\n", "boot.log": "x".repeat(200), "rtsp.log": null });
  for (const onlcr of [false, true]) {
    const wire = "junk before" + statusdWire("ab12", p, onlcr) + "junk after";
    assert(hex(extractReply(wire, "ab12")!) === hex(p), `round trip (onlcr ${onlcr})`);
    assert(extractReply(wire.slice(0, wire.indexOf("VMEND")), "ab12") === null, "incomplete reply must wait");
    assert(extractReply(wire, "ffff") === null, "other nonce ignored");
  }
  const bad = statusdWire("ab12", p).replace(/VMRSP1 ab12 (\d+) [0-9a-f]{8}/, "VMRSP1 ab12 $1 00000000");
  let threw = false;
  try {
    extractReply(bad, "ab12");
  } catch {
    threw = true;
  }
  assert(threw, "CRC mismatch not detected");
  const files = parseStatusdPayload(p);
  assert(files.get("status")!.text === "agent=1\nboot=3\n" && files.get("boot.log")!.text.length === 200 && files.get("rtsp.log") === null, "payload parse");
});
await test("webcam fault flag parses", () => {
  const f = parseFault("disabled\nboot=7\nrc=139\nuptime=42.10\n# The webcam streamer exited\nuvc_stream: connect\n")!;
  assert(f.state === "disabled" && f.boot === "7" && f.rc === "139" && f.uptime === "42.10" && f.details.startsWith("# The webcam"), JSON.stringify(f));
  assert(parseFault(text(reenableWebcamStep().data))!.state === "cleared", "re-enable file");
  assert(parseFault("garbage") === null && parseFault(undefined) === null, "junk");
  const t = parseFault(
    "disabled\nboot=4\nsig=11\nwhere=vo_tap worker thread\nuptime=95\naddr=0x0\npc=vo_tap.so+0x1a2c\n# ar_ldy_gnd crashed\n--- crash report (AArch64) ---\npc  0x0000007f00001a2c  vo_tap.so+0x1a2c\n",
  )!;
  assert(t.state === "disabled" && t.sig === "11" && t.where === "vo_tap worker thread" && t.addr === "0x0" && t.uptime === "95" && t.pc === "vo_tap.so+0x1a2c", JSON.stringify(t));
  assert(t.details.includes("--- crash report") && t.details.includes("pc  0x0000007f00001a2c"), "report kept in the details");
  assert(parseFault(text(reenableTapStep().data))!.state === "cleared", "re-enable frame tap file");
});
await test("queryStatusd against a fake VRX with statusd", async () => {
  const vrx = new FakeVrx();
  const asked: string[] = [];
  vrx.statusd = (cmd) => {
    asked.push(cmd);
    return statusdPayload({ status: "boot=2\nvideo=on\nwebcam=off\n", "uvc_fault.txt": "disabled\nboot=2\nrc=1\n", "vo_tap_fault.txt": "disabled\nboot=2\nsig=6\n", "fan_curve.txt": "off\n", "boot.log": "l".repeat(5000) });
  };
  const c = new OtraClient(vrx);
  const r = await queryStatusd(c, vrx, "dump");
  assert(asked.join() === "dump", "command");
  assert(r.status.webcam === "off" && r.fault?.state === "disabled" && r.fault.boot === "2", JSON.stringify(r.status));
  assert(r.tapFault?.state === "disabled" && r.tapFault.sig === "6", "frame-tap flag");
  assert(r.files.get("boot.log")!.text.length === 5000, "log");
  // the updater still works afterwards
  await c.putFile("/tmp/x", new Uint8Array([1]));
});
await test("queryStatusd reports a VRX without statusd", async () => {
  const vrx = new FakeVrx();
  let err: unknown = null;
  try {
    await queryStatusd(new OtraClient(vrx), vrx, "status", 150);
  } catch (e) {
    err = e;
  }
  assert(err instanceof NoStatusdError, `got ${err}`);
  assert(vrx.files.has(STATUSD_REQUEST), "request not written to RAM");
});
await test("status over the network: parsed like serial, merged without losing the logs, refused key", async () => {
  const dump = replyFromPayload(statusdPayload({ status: "boot=3\ncpu_busy=20\n", "boot.log": "old log", "fan_curve.txt": "off\n" }));
  assert(dump.logsAt !== undefined && dump.status.cpu_busy === "20", "dump has logs");
  const acc = { base: "http://vrx.test:8080", token: "0".repeat(32) };
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  let answer: () => Response = () => new Response(statusdPayload({ status: "boot=3\ncpu_busy=31\nfrom=remoted\n", "fan_curve.txt": "50 60\n" }));
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    return answer();
  }) as typeof fetch;
  try {
    const st = await fetchStatus(acc);
    assert(asked[0] === `${acc.base}/api/status?token=${acc.token}`, asked[0]);
    assert(st.status.cpu_busy === "31" && st.status.from === "remoted" && st.logsAt === undefined, JSON.stringify(st.status));
    const m = mergeReply(dump, st);
    assert(m.status.cpu_busy === "31" && m.files.get("fan_curve.txt")?.text === "50 60\n", "newer status and settings win");
    assert(m.files.get("boot.log")?.text === "old log" && m.logsAt === dump.logsAt, "logs and their time stay");
    answer = () => new Response("missing or wrong token", { status: 403 });
    let err: unknown = null;
    try {
      await fetchStatus(acc);
    } catch (e) {
      err = e;
    }
    assert(err instanceof TokenRefusedError, `got ${err}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
await test("https page: detected, so the network notices can explain the blocked insecure content", () => {
  const g = globalThis as { location?: { protocol: string } };
  const before = g.location;
  try {
    g.location = { protocol: "https:" };
    assert(httpsPage() && INSECURE_CONTENT_HINT.includes("Insecure content"), "https");
    g.location = { protocol: "file:" };
    assert(!httpsPage(), "file");
    g.location = undefined;
    assert(!httpsPage(), "no location (Node)");
  } finally {
    g.location = before;
  }
});
await test("radio row from the status's radio lines", () => {
  // as read on the VRX with the link up (2026-11-27)
  const up = radioView({ radio_link: "connected", radio_freq_khz: "5475000", radio_bw_khz: "20000", radio_mcs: "10", radio_kbps: "31415", radio_tx_dbm: "17", radio_signal: "43", radio_errors: "1232", radio_ms: "5" })!;
  assert(up.state === "connected" && up.signal === 43, JSON.stringify(up));
  assert(up.parts.join(" · ") === "5475 MHz, 20 MHz · MCS 10, 31.4 Mbit/s · uplink 17 dBm", up.parts.join(" · "));
  const down = radioView({ radio_link: "searching", radio_freq_khz: "6325000", radio_bw_khz: "5000", radio_tx_dbm: "11" })!;
  assert(down.state === "searching" && down.parts.join() === "uplink 11 dBm" && down.signal === undefined, JSON.stringify(down));
  const none = radioView({ radio_link: "unavailable", radio_error: "no connection" })!;
  assert(none.state === "unavailable" && none.parts.join() === "no connection", JSON.stringify(none));
  assert(radioView({ boot: "3" }) === null, "an older mod without radio lines: no row");
});
await test("queryStatusd: no request folder (stock VRX, or statusd not started yet) means no statusd, after one try", async () => {
  const vrx = new FakeVrx();
  vrx.missingFolders.add("/tmp/mods/req");
  const c = new OtraClient(vrx);
  let err: unknown = null;
  try {
    await queryStatusd(c, vrx, "status", 150);
  } catch (e) {
    err = e;
  }
  assert(err instanceof NoStatusdError, `got ${err}`);
  assert(vrx.seqs.length === 2 && !vrx.files.has(STATUSD_REQUEST), `one try only (0x72 + 0x73), sent ${vrx.seqs.length} commands`);
  // the updater still works afterwards
  await c.putFile("/tmp/x", new Uint8Array([1]));
  assert(vrx.files.get("/tmp/x")?.length === 1, "later upload");
});
await test("status request, frame ring and webcam files are in the mod's RAM folder", () => {
  assert(STATUSD_REQUEST.startsWith("/tmp/mods/"), STATUSD_REQUEST);
  const sc = text(fromBase64(PAYLOAD_FILES.find((f) => f.name === "uvc_start.sh")!.b64));
  assert(sc.includes("$VL/vo_tap_h264") && !sc.includes("/dev/shm"), "uvc_start.sh waits for the ring in $VL");
  const g = text(fromBase64(PAYLOAD_FILES.find((f) => f.name === "uvc_gadget.sh")!.b64));
  assert(g.includes("/tmp/mods/gadget_class.orig") && !g.includes("/tmp/gadget_class"), "uvc_gadget.sh keeps its file in /tmp/mods");
});

console.log("network (Live tab)");
await test("network access comes from the status (remoted's token)", () => {
  const tok = "0123456789abcdef0123456789abcdef";
  const a = netAccess({ http_port: "8080", http_token: tok })!;
  assert(a.base === "http://192.168.3.102:8080" && a.token === tok, JSON.stringify(a));
  assert(netAccess({ http_port: "8080", http_token: "short" }) === null && netAccess({ http_token: tok }) === null && netAccess(undefined) === null, "bad access accepted");
  assert(wsUrl(a, "/api/term", { cols: 80 }) === `ws://192.168.3.102:8080/api/term?cols=80&token=${tok}`, wsUrl(a, "/api/term", { cols: 80 }));
  assert(rtspUrl({ rtsp_port: "554" }) === "rtsp://192.168.3.102/live.ch01" && rtspUrl({ rtsp_port: "8554" }) === "rtsp://192.168.3.102:8554/live.ch01", "rtsp url");
});
await test("video messages: header and codec string", () => {
  // header (seq 7, 1280x720, key) + Annex B: AUD, SPS (High profile 0x64, level 0x1f), PPS
  const au = [0, 0, 0, 1, 0x09, 0xf0, 0, 0, 0, 1, 0x67, 0x64, 0x00, 0x1f, 0xac, 0, 0, 1, 0x68, 0xee];
  const msg = new Uint8Array([7, 0, 0, 0, 0x00, 0x05, 0xd0, 0x02, 1, 0, 0, 0, ...au]);
  const m = parseVideoMessage(msg.buffer)!;
  assert(m.seq === 7 && m.width === 1280 && m.height === 720 && m.key && m.data.length === au.length, JSON.stringify({ ...m, data: m.data.length }));
  assert(codecFromKeyframe(m.data) === "avc1.64001f", String(codecFromKeyframe(m.data)));
  assert(codecFromKeyframe(new Uint8Array([0, 0, 1, 0x41, 1, 2, 3, 4])) === null, "no SPS");
});

console.log("payload");
await test("bundled files are our builds", () => {
  const names = PAYLOAD_FILES.map((f) => f.name).sort();
  assert(JSON.stringify(names) === JSON.stringify(["crashd", "dhcpd", "fan_ctl.sh", "remoted", "rtspd", "statusd", "uvc_gadget.sh", "uvc_start.sh", "uvc_stream", "vo_tap.so"]), names.join());
  for (const f of PAYLOAD_FILES.filter((f) => !f.name.endsWith(".sh"))) assert(text(fromBase64(f.b64)).startsWith("\x7fELF"), `${f.name} is not ELF`);
  const start = text(fromBase64(PAYLOAD_FILES.find((f) => f.name === "uvc_start.sh")!.b64));
  assert(start.includes("VD=/usrdata/fpv/mods") && start.includes('"$VD/uvc_gadget.sh"') && start.includes('"$VD/uvc_stream"') && start.includes("$VD/uvc_fault.txt"), "start script paths");
  // nothing the app installs reads the SD card
  assert(!start.includes("/usrdata/record"), "uvc start script reads the SD card");
  const pre = PATCH_PRE.join("\n");
  assert(!pre.includes("/usrdata/record"), "boot hook reads the SD card");
  // nothing but the frame tap is preloaded, and no names of older installs are left in the hook or Restore
  assert(!/PRE=.*rtsp/.test(pre), "RTSP launcher loaded");
  for (const t of [pre, PATCH_POST.join("\n"), RESTORE_PRE.join("\n")]) assert(!/vrxmod|libvrx_jpeg|librtsp_start|vrx_dhcpd|h264\.so/.test(t), "older install names");
});

const img = process.env.VRX_IMG;
let stock: StockScripts | null = null;
console.log("firmware image" + (img ? ` (${img})` : " (skipped: set VRX_IMG)"));
if (img) {
  await test("extracts and verifies the stock scripts", async () => {
    const t0 = Date.now();
    const fw = await loadFirmware("img", new Uint8Array(readFileSync(img)));
    stock = fw.stock;
    assert(fw.version === "18.21.10", `version ${fw.version}`);
    console.log(`       (${Date.now() - t0} ms, ${fw.stock.gndRun.length} bytes)`);
  });
  await test("rejects a corrupted image", async () => {
    const d = new Uint8Array(readFileSync(img));
    d[0] = 0x58;
    let threw = false;
    try {
      await loadFirmware("bad", d);
    } catch {
      threw = true;
    }
    assert(threw, "accepted a bad header");
  });
}
// without an image, fall back to the local copies of the originals (dev only)
if (!stock && existsSync("../tools/legacy/payloads/fpv_gnd_run.sh.orig")) {
  stock = { gndRun: new Uint8Array(readFileSync("../tools/legacy/payloads/fpv_gnd_run.sh.orig")) };
}

console.log("recipes");
if (stock) {
  const s = stock as StockScripts;
  const tmp = mkdtempSync(join(tmpdir(), "mods-"));
  await test("generated scripts pass sh -n", () => {
    const files: [string, Uint8Array][] = [
      ["gnd_patched.sh", patchedGndRun(s.gndRun)],
      ["gnd_restore.sh", restoreGndRun(s.gndRun)],
    ];
    // the whole scripts in bash: Caddx's part uses "function name()", which the VRX's busybox ash and bash
    // accept but dash (sh on Ubuntu) doesn't
    for (const [n, d] of files) {
      writeFileSync(join(tmp, n), d);
      execFileSync("bash", ["-n", n], { cwd: tmp, encoding: "utf8" });
    }
    // our own parts also in the test shell (TEST_SH, dash in CI): plain POSIX, nothing bash-only
    for (const [n, lines] of [["hook_pre.sh", PATCH_PRE], ["hook_post.sh", PATCH_POST], ["restore.sh", RESTORE_PRE]] as const) {
      writeFileSync(join(tmp, n), lines.join("\n") + "\n");
      execFileSync(process.env.TEST_SH || "sh", ["-n", n], { cwd: tmp, encoding: "utf8" });
    }
    const p = text(patchedGndRun(s.gndRun));
    assert(p.indexOf(PATCH_PRE[0]) < p.indexOf("./ar_ldy_gnd") && p.indexOf("./ar_ldy_gnd") < p.indexOf(PATCH_POST[1]), "hook order");
    assert(text(restoreGndRun(s.gndRun)).split("\n")[1] === RESTORE_PRE[0], "restore prefix position");
  });
  await test("patch plan: payload, then manifest, then the boot script, and no settings", () => {
    const plan = patchPlan(s);
    const n = PAYLOAD_FILES.length;
    assert(plan.slice(0, n).every((p) => p.path.startsWith("/usrdata/fpv/mods_new_")), "staging names");
    assert(plan[n].path === MANIFEST, "manifest after the staged files");
    const lines = text(plan[n].data).split("\n");
    assert(lines.length === n + 2 && lines[n] === "end" && lines[n + 1] === "", "manifest shape");
    for (let i = 0; i < n; i++)
      assert(lines[i] === `${plan[i].path.slice("/usrdata/fpv/mods_new_".length)} ${plan[i].data.length}`, `manifest line ${i}: ${lines[i]}`);
    assert(plan[n + 1].path === "/usrdata/fpv/fpv_gnd_run.sh", "boot script after the manifest");
    // the only Caddx file Patch touches is fpv_gnd_run.sh
    assert(!plan.some((p) => p.path.endsWith("/fpv_sync_mp_cfg.sh")), "Patch must not write fpv_sync_mp_cfg.sh");
    // the fan setting has its own tab: Patch doesn't write it
    assert(plan.length === n + 2 && !plan.some((p) => p.path.includes("mods_set_")), plan.map((p) => p.path).join());
    // its step: uploaded next to the folder (it may not exist yet) and moved in at boot
    const fs = fanStep({ on: false });
    assert(fs.path === "/usrdata/fpv/mods_set_fan_curve.txt" && fs.installAs === FAN_CURVE_FILE, fs.path);
    // only some parts: their files (and what they need), and a manifest listing just those
    const some = patchPlan(s, { components: ["rtspd", "fan"] });
    const someNames = some.filter((p) => p.path.startsWith("/usrdata/fpv/mods_new_")).map((p) => p.path.slice("/usrdata/fpv/mods_new_".length));
    assert(someNames.join() === "statusd,rtspd,vo_tap.so,crashd,fan_ctl.sh", someNames.join());
    const someList = text(some.find((p) => p.path === MANIFEST)!.data);
    assert(someList.split("\n").map((l) => l.split(" ")[0]).join() === "statusd,rtspd,vo_tap.so,crashd,fan_ctl.sh,end,", someList);
    // the webcam alone (as a glitched UI might pass it): video capture and crashd are added anyway
    const cam = patchPlan(s, { components: ["webcam"] }).map((p) => p.path.slice("/usrdata/fpv/mods_new_".length));
    assert(["vo_tap.so", "crashd", "statusd", "uvc_stream"].every((n) => cam.includes(n)), cam.join());
    // disclosure categories shown in the UI
    assert(plan.map((p) => p.kind).join() === [...Array(n).fill("added"), "temp", "modified"].join(), plan.map((p) => p.kind).join());
    assert(plan.slice(0, n).every((p) => p.installAs === `${MOD_DIR}/${p.path.slice("/usrdata/fpv/mods_new_".length)}`), "installAs");
    assert(reenableWebcamStep().path === "/usrdata/fpv/mods_set_uvc_fault.txt" && reenableWebcamStep().installAs === UVC_FAULT_FILE, "re-enable path");
    assert(restorePlan(s).map((p) => p.kind).join() === "temp,modified", "restore kinds");
  });

  // The boot hook runs in a simulated /usrdata/fpv inside the test folder (VD = <dir>/mods).
  /** Hook lines with the RAM log folder moved into the test directory. */
  const hookLog = (dir: string) => HOOK_LOG.map((l) => l.replace("VL=/tmp/mods", `VL=${dir}/ram`)).join("\n");
  const prep = (name: string, flat: Record<string, string>, inDir: Record<string, string> = {}) => {
    const dir = join(tmp, name);
    mkdirSync(join(dir, "mods"), { recursive: true });
    // a "#!" file is a program: executable, as the hook's install makes it (Git Bash on Windows counts it
    // as executable anyway; Linux needs the mode bit for the hook's [ -x ] checks)
    const mode = (c: string) => (c.startsWith("#!") ? 0o755 : 0o644);
    for (const [n, c] of Object.entries(flat)) writeFileSync(join(dir, n), c, { mode: mode(c) });
    for (const [n, c] of Object.entries(inDir)) writeFileSync(join(dir, "mods", n), c, { mode: mode(c) });
    return { dir, u: dir.replace(/\\/g, "/") };
  };
  /** the parts the USB modes need, so that a mode runs as set (each harmless if started) */
  const EXE = "#!/bin/sh\nexit 0\n"; // counts as executable on Windows (Git Bash) too
  const VIDEO_PARTS = { "vo_tap.so": "x", crashd: EXE, "uvc_start.sh": "exit 0\n", rtspd: EXE };
  /** the whole PATCH_PRE block on the simulated VRX, with the kernel's crash settings in a test folder */
  const patchPre = (u: string) => {
    mkdirSync(`${u}/kernel`, { recursive: true });
    return PATCH_PRE.join("\n").replace("VM=/usrdata/fpv", `VM=${u}`).replace("VL=/tmp/mods", `VL=${u}/ram`).replace("VK=/proc/sys/kernel", `VK=${u}/kernel`);
  };
  const runHook = (name: string, flat: Record<string, string>, inDir: Record<string, string> = {}, extra = "") => {
    const { dir, u } = prep(name, flat, inDir);
    sh(`VM=${u}\n${HOOK_DIR.join("\n")}\n${hookLog(u)}\n${HOOK_INSTALL.join("\n")}\n${extra}`, tmp);
    return {
      dir,
      /** files left directly in /usrdata/fpv (besides the folder and the stock scripts) */
      flat: readdirSync(dir).filter((f) => !["ram", "mods"].includes(f)).sort().join(),
      /** files in the mod's folder, without the event log */
      mod: readdirSync(join(dir, "mods")).filter((f) => f !== "events.log").sort().join(),
      read: (n: string) => readFileSync(join(dir, "mods", n), "latin1"),
    };
  };
  const newFiles: Record<string, string> = { statusd: "new statusd", "vo_tap.so": "new tap lib", dhcpd: "#!/bin/sh\nexit 0\n", uvc_stream: "new streamer" };
  const staged = Object.fromEntries(Object.entries(newFiles).map(([n, c]) => [`mods_new_${n}`, c]));
  const fullList = text(manifestFile(Object.entries(newFiles).map(([name, c]) => ({ name, size: c.length }))));
  const installed = { statusd: "old statusd", "vo_tap.so": "old tap", dhcpd: "old dhcpd", uvc_stream: "old streamer" };
  const installedNames = Object.keys(installed).sort().join();

  await test("boot hook: complete upload is installed into the folder, exec bits set (simulated)", () => {
    const r = runHook("hook_ok", { ...staged, "mods_staged.lst": fullList }, { ...installed, "uvc_fault.txt": "disabled\nrc=1\n" });
    assert(r.flat === "", `left in /usrdata/fpv: ${r.flat}`);
    assert(r.mod === installedNames, r.mod); // also: an install resets the safeguard flag
    assert(r.read("statusd") === "new statusd" && r.read("vo_tap.so") === "new tap lib", "staged files did not replace the old ones");
    assert(/^boot 1: installed the uploaded files/.test(r.read("events.log")), r.read("events.log"));
    assert(readFileSync(join(r.dir, "ram", "boot.log"), "latin1").includes("installed the uploaded files"), "boot.log");
    if (process.platform !== "win32") assert((statSync(join(r.dir, "mods", "dhcpd")).mode & 0o111) !== 0, "dhcpd not executable");
  });
  await test("boot hook: an install deletes the agent of earlier patches, an incomplete upload doesn't (simulated)", () => {
    const ok = runHook("hook_agent_ok", { ...staged, "mods_staged.lst": fullList }, { ...installed, agent: "old agent" });
    assert(ok.mod === installedNames, `agent left after an install: ${ok.mod}`);
    const bad = runHook("hook_agent_bad", { ...staged }, { ...installed, agent: "old agent" });
    assert(bad.mod === [...Object.keys(installed), "agent"].sort().join(), `agent deleted without an install: ${bad.mod}`);
  });
  await test("boot hook: an install removes the parts left out, and keeps settings, logs and reports (simulated)", () => {
    const keep = { "fan_curve.txt": "off\n", "crash/x": "", "uvc_fault.txt": "x" };
    const old = { statusd: "old", rtspd: "old", remoted: "old", "uvc_stream": "old", "uvc_gadget.sh": "old", "uvc_start.sh": "old", "fan_ctl.sh": "old", crashd: "old" };
    mkdirSync(join(tmp, "hook_drop", "mods", "crash"), { recursive: true });
    const up = { statusd: "new", rtspd: "new" };
    const r = runHook(
      "hook_drop",
      { ...Object.fromEntries(Object.entries(up).map(([n, c]) => [`mods_new_${n}`, c])), "mods_staged.lst": text(manifestFile(Object.entries(up).map(([name, c]) => ({ name, size: c.length })))) },
      { ...old, ...keep },
    );
    // uvc_fault.txt: deleted by every install anyway
    assert(r.mod === "crash,fan_curve.txt,rtspd,statusd", r.mod);
    assert(readFileSync(join(r.dir, "ram", "boot.log"), "latin1").includes("removed remoted (not in this install)"), "removal logged");
    // only what the manifest lists stays
    const r2 = runHook("hook_drop2", { mods_new_statusd: "n", "mods_staged.lst": "statusd 1\nend\n" }, { "statusd": "o", "remoted": "o", "rtspd": "o" });
    assert(r2.mod === "statusd", r2.mod);
  });
  await test("boot hook: what runs follows from the installed parts (simulated)", () => {
    const cases: [Record<string, string>, string, string?][] = [
      // parts in the folder, expected "VIDEO WEBCAM", what boot.log says when something is skipped
      [VIDEO_PARTS, "on on"],
      [{ "vo_tap.so": "x", crashd: EXE, rtspd: "x" }, "on off"],
      [{ "vo_tap.so": "x", crashd: EXE, remoted: "x" }, "on off"],
      [{ "vo_tap.so": "x", crashd: EXE, "uvc_start.sh": "x" }, "on on"],
      [{ "vo_tap.so": "x", crashd: EXE }, "off off", "nothing installed shows it"],
      [{ crashd: EXE, "uvc_start.sh": "x", rtspd: "x" }, "off off"],
      // no crash collector, no frame-tap safeguard: no frame tap at all
      [{ "vo_tap.so": "x", "uvc_start.sh": "x", rtspd: "x" }, "off off", "needs the crash collector"],
    ];
    cases.forEach(([parts, want, why], i) => {
      const { dir, u } = prep(`parts${i}`, {}, parts);
      const out = sh(`VM=${u}\nVD=$VM/mods\n${hookLog(u)}\n${HOOK_VIDEO.join("\n")}\necho "$VIDEO $WEBCAM"`, tmp).trim();
      assert(out === want, `${Object.keys(parts).join("+")}: ${out}`);
      if (why) assert(readFileSync(join(dir, "ram", "boot.log"), "latin1").includes(why), `${why}: not logged`);
    });
  });
  await test("boot hook: incomplete upload keeps the installed version (simulated)", () => {
    const { mods_new_uvc_stream: _, ...missingOne } = staged;
    const cases: [string, Record<string, string>][] = [
      ["no manifest", { ...staged }],
      ["empty manifest", { ...staged, "mods_staged.lst": "" }],
      ["manifest cut before end", { ...staged, "mods_staged.lst": fullList.slice(0, fullList.indexOf("end")) }],
      ["truncated file", { ...staged, "mods_new_vo_tap.so": "new h2", "mods_staged.lst": fullList }],
      ["missing file", { ...missingOne, "mods_staged.lst": fullList }],
    ];
    cases.forEach(([what, files], i) => {
      const r = runHook(`hook_bad${i}`, files, { ...installed, "uvc_fault.txt": "disabled\n" });
      assert(r.flat === "", `${what}: left in /usrdata/fpv: ${r.flat}`);
      assert(r.mod === [...Object.keys(installed), "uvc_fault.txt"].sort().join(), `${what}: ${r.mod}`);
      assert(r.read("statusd") === "old statusd", `${what}: installed file replaced`);
      assert(r.read("events.log").includes("discarded an incomplete upload"), `${what}: not logged`);
    });
  });
  await test("boot hook: settings from the app are moved in at boot, the old USB mode setting is deleted (simulated)", () => {
    const r = runHook(
      "hook_settings",
      // an older app's USB mode upload, and Re-enable webcam
      { "mods_set_usb_mode.txt": "off\n", "mods_set_uvc_fault.txt": text(reenableWebcamStep().data) },
      { ...VIDEO_PARTS, "uvc_fault.txt": "disabled\nrc=139\n", "usb_mode.txt": "both\n" },
      HOOK_VIDEO.join("\n") + '\necho "$VIDEO $WEBCAM $VM_FAULT" >$VL/mode',
    );
    assert(r.flat === "", `left in /usrdata/fpv: ${r.flat}`);
    assert(!existsSync(join(r.dir, "mods", "usb_mode.txt")), "old usb_mode.txt not deleted");
    assert(readFileSync(join(r.dir, "ram", "boot.log"), "latin1").includes("removed usb_mode.txt"), "removal not logged");
    assert(!existsSync(join(r.dir, "mods", "uvc_fault.txt")), "cleared flag not removed");
    assert(r.read("events.log").includes("webcam re-enabled by the app"), "re-enable not logged");
    assert(readFileSync(join(r.dir, "ram", "mode"), "latin1").trim() === "on on none", "what runs after the settings");
  });
  await test("boot hook: half-written files of a power loss are deleted, complete ones kept (simulated)", () => {
    const { dir, u } = prep("hook_tmp", {}, { ...installed, "vo_tap_fault.txt.tmp": "dis", "uvc_fault.tmp": "dis", "events.log.tmp": "x" });
    mkdirSync(join(dir, "mods", "crash"), { recursive: true });
    writeFileSync(join(dir, "mods", "crash", "statusd.txt"), "report");
    writeFileSync(join(dir, "mods", "crash", "statusd.txt.tmp"), "half");
    sh(`VM=${u}\n${HOOK_DIR.join("\n")}\n${hookLog(u)}\n${HOOK_INSTALL.join("\n")}`, tmp);
    const left = readdirSync(join(dir, "mods")).filter((f) => f.endsWith(".tmp"));
    assert(left.length === 0, `left: ${left.join()}`);
    assert(readdirSync(join(dir, "mods", "crash")).join() === "statusd.txt", "crash reports");
  });
  await test("boot hook: the text from mods/hook/*.sh, without its headers and markers, with the app's paths", () => {
    // every part of hook_pre.sh, in order, makes PATCH_PRE
    assert(JSON.stringify([...hookSections(HOOK_TEXT.pre).keys()]) === JSON.stringify(HOOK_PRE_SECTIONS), "hook_pre.sh sections");
    for (const lines of [PATCH_PRE, PATCH_POST, RESTORE_PRE]) {
      assert(!lines.some((l) => l.startsWith("#@ section")), "marker lines must not be shipped");
      assert(!lines.some((l) => l.includes("Not a file on the VRX") || l.includes("is not shipped")), "file headers must not be shipped");
    }
    assert(PATCH_PRE[0].startsWith("# >>> mods") && PATCH_PRE[PATCH_PRE.length - 1] === "# <<< mods", "PATCH_PRE markers");
    assert(PATCH_POST[0] === "# >>> mods" && RESTORE_PRE[0].startsWith("# >>> mods restore"), "POST/RESTORE markers");
    // the paths written in the shell files are the ones the app shows and uses
    assert(PATCH_PRE.includes(`VM=${FPV}`) && RESTORE_PRE.includes(`VM=${FPV}`), "VM");
    assert(HOOK_DIR[0].startsWith("VD=$VM/mods ") && MOD_DIR === `${FPV}/mods`, "VD");
    assert(HOOK_LOG[0] === `VL=${RAM_LOGS}`, `VL: ${HOOK_LOG[0]}`);
    // (the assembled scripts are checked with sh -n in "generated scripts pass sh -n")
  });
  await test("boot hook: install part sits in PATCH_PRE before anything starts", () => {
    const p = PATCH_PRE.join("\n");
    assert(p.indexOf(HOOK_DIR[0]) < p.indexOf(HOOK_LOG[0]) && p.indexOf(HOOK_LOG[0]) < p.indexOf(HOOK_INSTALL[0]), "hook layout");
    assert(p.indexOf(HOOK_INSTALL[0]) < p.indexOf("$VD/dhcpd usb0"), "install before the programs start");
    for (const d of ["statusd", "rtspd", "remoted"]) assert(p.indexOf(`$VD/${d} </dev/null`) < p.indexOf("export LD_PRELOAD"), `${d} must start without LD_PRELOAD`);
    assert(PATCH_POST.join("\n").includes('[ "$WEBCAM" = on ] && setsid sh $VD/uvc_start.sh'), "webcam only when the hook decided so");
  });
  await test("boot hook: the webcam safeguard skips the webcam, video stays (simulated)", () => {
    const cases: [string | null, string][] = [
      // fault file, expected "VIDEO WEBCAM VM_FAULT"
      [null, "on on none"],
      ["disabled\nrc=139\n", "on off disabled"],
      ["cleared\n", "on on none"],
    ];
    cases.forEach(([fault, want], i) => {
      const { dir, u } = prep(`webcam${i}`, {}, { ...VIDEO_PARTS, ...(fault ? { "uvc_fault.txt": fault } : {}) });
      const out = sh(`VM=${u}\nVD=$VM/mods\n${hookLog(u)}\n${HOOK_VIDEO.join("\n")}\necho "$VIDEO $WEBCAM $VM_FAULT"`, tmp).trim();
      assert(out === want, `${fault?.split("\n")[0]}: ${out}`);
      assert(existsSync(join(dir, "mods", "uvc_fault.txt")) === (fault?.startsWith("disabled") ?? false), "the disabled flag stays, a cleared one goes");
    });
  });
  await test("boot hook: the frame-tap safeguard turns video off, without the preload (simulated)", () => {
    const flag = "disabled\nboot=4\nsig=11\nwhere=vo_tap worker thread\n";
    const run = (name: string, inDir: Record<string, string>) => {
      const { dir, u } = prep(name, {}, { ...VIDEO_PARTS, ...inDir });
      sh(patchPre(u), tmp);
      return { dir, state: readFileSync(join(dir, "ram", "state"), "latin1"), ev: readFileSync(join(dir, "mods", "events.log"), "latin1") };
    };
    const r = run("tap", { "vo_tap_fault.txt": flag });
    assert(r.state.includes("video=off\nwebcam=off\nuvc_fault=none\ntap_fault=disabled\npreload=\n"), r.state);
    assert(existsSync(join(r.dir, "mods", "vo_tap_fault.txt")), "the flag must stay");
    assert(r.ev.trim().endsWith("video=off webcam=off webcam_fault=none tap_fault=disabled"), r.ev);
    // both safeguards at once: no video, no webcam
    const both = run("tap_both_flags", { "uvc_fault.txt": "disabled\n", "vo_tap_fault.txt": flag });
    assert(both.state.includes("video=off\nwebcam=off\nuvc_fault=disabled\ntap_fault=disabled\npreload=\n"), both.state);
    // re-enabled by the app: the hook deletes the flag, logs it, and loads the frame tap again
    const re = run("tap_cleared", { "vo_tap_fault.txt": text(reenableTapStep().data), "vo_tap_fault.txt.tmp": "half" });
    assert(!existsSync(join(re.dir, "mods", "vo_tap_fault.txt")) && !existsSync(join(re.dir, "mods", "vo_tap_fault.txt.tmp")), "flag or half-written flag left");
    assert(re.state.includes("video=on\nwebcam=on\nuvc_fault=none\ntap_fault=none\npreload=") && re.ev.includes("frame tap re-enabled by the app"), re.state);
  });
  await test("boot hook: an install clears both safeguard flags (simulated)", () => {
    const r = runHook("hook_reset", { ...staged, "mods_staged.lst": fullList }, { ...installed, "uvc_fault.txt": "disabled\n", "vo_tap_fault.txt": "disabled\nsig=11\n" });
    assert(r.mod === installedNames, r.mod);
    assert(r.read("events.log").includes("installed the uploaded files; safeguards reset"), r.read("events.log"));
  });
  await test("boot hook: preload rule, boot counter, state file and event log trimming (simulated)", () => {
    const { dir, u } = prep("state", {}, { ...VIDEO_PARTS, "uvc_fault.txt": "disabled\n" });
    // the whole PATCH_PRE block, minus the programs (absent here, so not started)
    const pre = patchPre(u);
    for (let i = 0; i < 3; i++) sh(pre, tmp);
    const state = readFileSync(join(dir, "ram", "state"), "latin1");
    assert(state === `boot=3\nvideo=on\nwebcam=off\nuvc_fault=disabled\ntap_fault=none\npreload=${u}/mods/vo_tap.so\n`, state);
    const ev = readFileSync(join(dir, "mods", "events.log"), "latin1").trim().split("\n");
    assert(ev.length === 3 && ev[2] === "boot 3 video=on webcam=off webcam_fault=disabled tap_fault=none", ev.join(" | "));
    // without video capture: nothing preloaded into ar_ldy_gnd
    rmSync(join(dir, "mods", "vo_tap.so"));
    sh(pre, tmp);
    assert(readFileSync(join(dir, "ram", "state"), "latin1").includes("video=off\nwebcam=off\nuvc_fault=disabled\ntap_fault=none\npreload=\n"), "no video must preload nothing");
    // over 16 KB: cut to the last 100 lines, and the boot number continues
    writeFileSync(join(dir, "mods", "events.log"), Array.from({ length: 400 }, (_, i) => `boot ${i + 1} video=on webcam=on webcam_fault=none padding-padding-padding`).join("\n") + "\n");
    sh(pre, tmp);
    const ev2 = readFileSync(join(dir, "mods", "events.log"), "latin1").trim().split("\n");
    assert(ev2.length === 101 && ev2[100].startsWith("boot 401 "), `${ev2.length}: ${ev2[100]}`);
  });
  await test("boot hook: crash dumps go to crashd, only when it is installed (simulated)", () => {
    for (const withCrashd of [true, false]) {
      const { dir, u } = prep(`crashd_${withCrashd}`, {}, withCrashd ? { crashd: "#!/bin/sh\nexit 0\n" } : {});
      mkdirSync(join(dir, "kernel"), { recursive: true });
      writeFileSync(join(dir, "kernel", "core_pattern"), "core\n");
      writeFileSync(join(dir, "kernel", "core_pipe_limit"), "0\n");
      const pre = PATCH_PRE.join("\n").replace("VM=/usrdata/fpv", `VM=${u}`).replace("VL=/tmp/mods", `VL=${u}/ram`).replace("VK=/proc/sys/kernel", `VK=${u}/kernel`);
      sh(pre, tmp);
      const pat = readFileSync(join(dir, "kernel", "core_pattern"), "latin1").trim();
      const lim = readFileSync(join(dir, "kernel", "core_pipe_limit"), "latin1").trim();
      if (withCrashd) assert(pat === `|${u}/mods/crashd %p %s %c` && lim === "4", `${pat} / ${lim}`);
      else assert(pat === "core" && lim === "0", `without crashd the stock settings stay: ${pat} / ${lim}`);
    }
    // set before the daemons and the DHCP server start, so their crashes are caught too
    const p = PATCH_PRE.join("\n");
    assert(p.indexOf("crashd %p %s %c") < p.indexOf("$VD/statusd </dev/null"), "crashd must be set up before the programs start");
  });
  await test("webcam start script: crash sets the safeguard, a stop by signal doesn't (simulated)", () => {
    const script = text(fromBase64(PAYLOAD_FILES.find((f) => f.name === "uvc_start.sh")!.b64));
    for (const [rc, flagged] of [[139, true], [1, true], [143, false]] as const) {
      const { dir, u } = prep(`uvc${rc}`, {}, { "uvc_gadget.sh": "echo gadget on\n" });
      mkdirSync(join(dir, "ram"), { recursive: true });
      writeFileSync(join(dir, "ram", "vo_tap_h264"), "");
      writeFileSync(join(dir, "ram", "state"), "boot=5\n");
      // a stale report of an earlier run must not be used; on a crash (139) the streamer writes a new one
      writeFileSync(join(dir, "ram", "crash_uvc_stream.txt"), "pc=stale+0x1\n");
      const report =
        rc === 139 ? `printf 'pc=uvc_stream+0x1234\\n--- crash report (AArch64) ---\\nsignal 11\\n--- end of crash report ---\\n' >${u}/ram/crash_uvc_stream.txt\n` : "";
      writeFileSync(join(dir, "mods", "uvc_stream"), `#!/bin/sh\necho "uvc_stream: connect"\n${report}exit ${rc}\n`, { mode: 0o755 });
      const sc = script.replace("VD=/usrdata/fpv/mods", `VD=${u}/mods`).replace("VL=/tmp/mods", `VL=${u}/ram`);
      writeFileSync(join(dir, "start.sh"), sc);
      sh(`sh ${u}/start.sh`, tmp);
      const log = readFileSync(join(dir, "ram", "uvc.log"), "latin1");
      assert(log.includes("gadget on") && log.includes("uvc_stream: connect"), `rc ${rc}: log ${log}`);
      assert(existsSync(join(dir, "mods", "uvc_fault.txt")) === flagged, `rc ${rc}: flag ${!flagged ? "set" : "missing"}`);
      if (flagged) {
        const f = parseFault(readFileSync(join(dir, "mods", "uvc_fault.txt"), "latin1"))!;
        assert(f.state === "disabled" && f.rc === String(rc) && f.boot === "5" && f.details.includes("uvc_stream: connect"), JSON.stringify(f));
        const pc = rc === 139 ? "uvc_stream+0x1234" : undefined;
        assert(f.pc === pc && f.details.includes("--- crash report") === (rc === 139) && !f.details.includes("stale"), `rc ${rc}: report ${JSON.stringify(f)}`);
        const ev = readFileSync(join(dir, "mods", "events.log"), "latin1");
        assert(ev.startsWith(`boot 5: webcam streamer exited (rc=${rc}${pc ? `, pc ${pc}` : ""})`), `event: ${ev}`);
      }
    }
  });
  await test("parts: requirements, ticking and unticking, files, what runs", () => {
    const all = withRequirements(ALL_COMPONENTS);
    assert(componentFiles(all).join() === PAYLOAD_FILES.map((f) => f.name).join(), "all parts = the whole payload");
    assert([...withRequirements([])].join() === "statusd", "statusd always");
    assert([...withRequirements(["webcam"])].sort().join() === "crashd,statusd,video,webcam", "webcam needs video needs crashd");
    // unticking video also unticks the webcam and RTSP; unticking statusd does nothing
    const noVideo = toggleComponent(all, "video", false);
    assert(!noVideo.has("webcam") && !noVideo.has("rtspd") && noVideo.has("remoted") && noVideo.has("crashd"), [...noVideo].join());
    assert(toggleComponent(all, "statusd", false).has("statusd"), "statusd stays");
    assert(!toggleComponent(all, "crashd", false).has("video"), "no crashd, no video");
    // what runs this boot, and why not, as the app reads it from the status
    const inst = (names: string[]) => names.map((n) => `${n}:1:00000000`).join(",");
    const allInst = inst(["statusd", "vo_tap.so", "crashd", "uvc_start.sh", "rtspd"]);
    const on = runningNow({ video: "on", webcam: "on", installed: allInst });
    assert(on.video && on.webcam && !on.videoWhy && !on.webcamWhy, JSON.stringify(on));
    const tap = runningNow({ video: "off", webcam: "off", tap_fault: "disabled", installed: allInst });
    assert(tap.videoWhy === "turned off by the frame-tap crash safeguard" && tap.webcamWhy === "no video this boot", JSON.stringify(tap));
    const cam = runningNow({ video: "on", webcam: "off", uvc_fault: "disabled", installed: allInst });
    assert(cam.video && cam.webcamWhy === "turned off by its crash safeguard", JSON.stringify(cam));
    const none = runningNow({ video: "off", webcam: "off", installed: inst(["statusd"]) });
    assert(none.videoWhy === "video capture isn't installed" && none.webcamWhy === "not installed", JSON.stringify(none));
    // a mod older than version 7 reports its USB mode instead
    const old = runningNow({ usb_mode_run: "rtsp", installed: allInst });
    assert(old.video && !old.webcam, JSON.stringify(old));
  });
  await test("parts: what statusd reports as installed", () => {
    const crc = (name: string) => (crc32(fromBase64(PAYLOAD_FILES.find((f) => f.name === name)!.b64)) >>> 0).toString(16).padStart(8, "0");
    const size = (name: string) => PAYLOAD_FILES.find((f) => f.name === name)!.size;
    const st = {
      installed: `statusd:${size("statusd")}:${crc("statusd")},rtspd:${size("rtspd")}:00000000,uvc_stream:${size("uvc_stream")}:${crc("uvc_stream")}`,
      pending: "statusd,remoted",
    };
    const files = installedFiles(st)!;
    assert(files.size === 3 && installedFiles({}) === null, "parse");
    assert(componentState("statusd", files) === "current" && componentState("rtspd", files) === "different", "states");
    assert(componentState("webcam", files) === "partial" && componentState("remoted", files) === "missing", "partial, missing");
    assert([...installedComponents(files)].sort().join() === "rtspd,statusd", [...installedComponents(files)].join());
    assert(pendingFiles(st).join() === "statusd,remoted" && pendingFiles({}).length === 0, "pending");
    assert(installedFiles({ installed: "" })!.size === 0, "nothing installed");
  });
  await test("fan setting: file, parsing, checks, preview", () => {
    const on = { on: true as const, curve: DEFAULT_FAN_CURVE };
    const t = text(fanCurveFile(on));
    assert(t.endsWith("\n45 60\n55 75\n62 90\n68 100\n") && t.split("\n").slice(0, -5).every((l) => l.startsWith("#")), t);
    assert(JSON.stringify(parseFanCurve(t)) === JSON.stringify(on), "round trip");
    const off = text(fanCurveFile({ on: false }));
    assert(off.endsWith("\noff\n") && JSON.stringify(parseFanCurve(off)) === '{"on":false}', off);
    assert(parseFanCurve(undefined) === null && parseFanCurve("# only comments\n") === null && parseFanCurve("45 sixty\n") === null, "unreadable");
    assert(fanCurveError(DEFAULT_FAN_CURVE) === null, "default is valid");
    assert(fanCurveError([{ c: 45, pct: 60 }])?.includes("2 to 8") === true, "too few");
    assert(fanCurveError([{ c: 45, pct: 30 }, { c: 60, pct: 100 }])?.includes("40 to 100") === true, "below the floor");
    assert(fanCurveError([{ c: 60, pct: 60 }, { c: 60, pct: 100 }])?.includes("rise") === true, "same temperature");
    assert(fanCurveError([{ c: 50, pct: 90 }, { c: 60, pct: 80 }])?.includes("drop") === true, "falling speed");
    assert(fanCurveError([{ c: NaN, pct: 60 }, { c: 60, pct: 80 }]) !== null, "empty field");
    let threw = false;
    try {
      fanCurveFile({ on: true, curve: [{ c: 1, pct: 1 }] });
    } catch {
      threw = true;
    }
    assert(threw, "an invalid curve is never written");
    // the preview matches the script (see the next test): 40 -> 60, 59 -> 84, 70 -> 100, 81 -> 100
    assert([40, 59, 70, 81].map((c) => fanPctAt(DEFAULT_FAN_CURVE, c)).join() === "60,84,100,100", "preview");
    assert(fanStep({ on: false }).installAs === FAN_CURVE_FILE && fanStep(on).label.includes("4-point"), "step");
    // the hook starts the controller only with a setting file
    assert(PATCH_PRE.some((l) => l.includes("[ -f $VD/fan_curve.txt ] && setsid sh $VD/fan_ctl.sh")), "hook start condition");
  });
  await test("fan controller: curve, limits, unreadable temperature, off, gradual slow-down (simulated)", () => {
    const script = text(fromBase64(PAYLOAD_FILES.find((f) => f.name === "fan_ctl.sh")!.b64));
    const DEF = text(fanCurveFile({ on: true, curve: DEFAULT_FAN_CURVE }));
    const run = (name: string, tempMilli: string | null, opts: { curve?: string | null; cycles?: number; duty?: number } = {}) => {
      const dir = join(tmp, name);
      mkdirSync(join(dir, "mods"), { recursive: true });
      mkdirSync(join(dir, "ram"), { recursive: true });
      mkdirSync(join(dir, "pwm1"), { recursive: true });
      writeFileSync(join(dir, "pwm1", "period"), "40000\n");
      writeFileSync(join(dir, "pwm1", "duty_cycle"), `${opts.duty ?? 40000}\n`);
      writeFileSync(join(dir, "ram", "state"), "boot=7\n");
      const curve = opts.curve === undefined ? DEF : opts.curve; // null: no file
      if (curve !== null) writeFileSync(join(dir, "mods", "fan_curve.txt"), curve);
      writeFileSync(join(dir, "temp.sh"), tempMilli === null ? "exit 1\n" : `echo ${tempMilli}\n`);
      writeFileSync(join(dir, "fan_ctl.sh"), script);
      const u = dir.replace(/\\/g, "/");
      sh(`VD=${u}/mods VL=${u}/ram FAN_PWM=${u}/pwm1 FAN_TEMP="sh ${u}/temp.sh" sh ${u}/fan_ctl.sh cycles ${opts.cycles ?? 1}`, tmp);
      const ev = existsSync(join(dir, "mods", "events.log")) ? readFileSync(join(dir, "mods", "events.log"), "latin1") : "";
      return { duty: readFileSync(join(dir, "pwm1", "duty_cycle"), "latin1").trim(), state: readFileSync(join(dir, "ram", "fan"), "latin1"), ev };
    };
    // the app's default curve: 60 % up to 45 degC, 75 % at 55, 90 % at 62, 100 % from 68. It starts at 100 % and slows
    // down 2 % per cycle, so the steady values need about 20 cycles
    const S = { cycles: 30 };
    assert(run("fan40", "400000", S).duty === "24000", "40 degC -> 60 %");
    const f59 = run("fan59", "590000", S); // 75 + 15 * 4/7 = 83.6 -> 84 %
    assert(f59.duty === "33600" && f59.state.includes("fan_temp_c=59.00\nfan_pct=84\nfan_mode=curve"), f59.duty + " " + f59.state);
    assert(run("fan70", "700000").duty === "40000", "70 degC -> 100 %");
    const hot = run("fan81", "810000");
    assert(hot.duty === "40000" && hot.ev.includes("boot 7: fan controller: 81.00 degC, at or above 80 degC, fan 100 %"), hot.ev);
    // unreadable temperature: full speed
    const none = run("fan_none", null, { duty: 20000 });
    assert(none.duty === "40000" && none.state.includes("fan_temp_c=?\nfan_pct=100"), none.state);
    // a curve file, and its floor of 40 %
    assert(run("fan_curve", "500000", { ...S, curve: "# mine\n40 30\n60 100\n" }).duty === "26000", "custom curve 50 degC -> 65 %");
    assert(run("fan_floor", "300000", { ...S, curve: "40 30\n60 100\n" }).duty === "16000", "never below 40 %");
    // "off", or no file: the fan is left alone
    const nofile = run("fan_nofile", "400000", { curve: null, duty: 12345 });
    assert(nofile.duty === "12345" && nofile.state.includes("fan_mode=off"), nofile.state);
    const off = run("fan_off", "400000", { curve: text(fanCurveFile({ on: false })), duty: 12345 });
    assert(off.duty === "12345" && off.state.includes("fan_mode=off"), off.state);
    // slowing down: at most 2 % per cycle (100 -> 98 -> 96 -> 94), speeding up at once
    assert(run("fan_down", "400000", { cycles: 3 }).duty === "37600", "3 cycles from 100 % towards 60 %");
  });
  await test("restore prefix: puts stock script back and removes everything (simulated)", () => {
    const fpv = join(tmp, "fpv");
    const u = fpv.replace(/\\/g, "/");
    mkdirSync(join(fpv, "mods", "crash"), { recursive: true });
    writeFileSync(join(fpv, "mods_stock_gnd_run.sh"), s.gndRun);
    writeFileSync(join(fpv, "fpv_gnd_run.sh"), restoreGndRun(s.gndRun));
    // uploads of an interrupted Patch, and the installed mod
    for (const n of ["mods_new_statusd", "mods_staged.lst", "mods_set_usb_mode.txt"]) writeFileSync(join(fpv, n), "x");
    for (const n of ["statusd", "remoted", "vo_tap.so", "crashd", "events.log", "uvc_fault.txt", "usb_mode.txt", "crash/statusd.txt"]) writeFileSync(join(fpv, "mods", n), "x");
    writeFileSync(join(fpv, "ar_ldy_gnd"), "stock binary");
    sh(RESTORE_PRE.slice(1).join("\n").replace(/\/usrdata\/fpv/g, u), tmp);
    const left = readdirSync(fpv).sort();
    assert(JSON.stringify(left) === JSON.stringify(["ar_ldy_gnd", "fpv_gnd_run.sh"]), left.join());
    assert(hex(new Uint8Array(readFileSync(join(fpv, "fpv_gnd_run.sh")))) === hex(s.gndRun), "fpv_gnd_run.sh is not stock");
  });
  await test("restore plan order", () => {
    const r = restorePlan(s);
    assert(r.map((x) => x.path).join() === "/usrdata/fpv/mods_stock_gnd_run.sh,/usrdata/fpv/fpv_gnd_run.sh", "order");
    // the only Caddx file the app ever writes is fpv_gnd_run.sh
    assert(!r.some((x) => x.path.endsWith("/fpv_sync_mp_cfg.sh")), "Restore must not write fpv_sync_mp_cfg.sh");
  });
} else console.log("  (skipped: no stock scripts available)");

console.log("user guide (docs/guide)");
{
  const guideDir = join(import.meta.dirname, "..", "..", "docs", "guide");
  const pages = ["connection", "patch"].map((id) => parseGuide(readFileSync(join(guideDir, `${id}.md`), "utf8"), `${id}.md`, id));
  const [conn, patch] = pages;
  await test("guide: both pages parse, links reach sections, images exist", () => {
    assert(conn.title === "Connection" && patch.title === "VRX patch" && conn.intro && patch.intro, "titles and intros");
    assert(brokenLinks(pages).length === 0, brokenLinks(pages).join(", "));
    for (const p of pages) for (const img of p.images) assert(existsSync(join(guideDir, img)), `${p.id}: ${img} missing`);
    assert(conn.images.length === 3, `screenshots: ${conn.images.join()}`);
  });
  await test("guide: the connection sections have a tag and steps; the app's anchors exist", () => {
    for (const s of conn.sections) assert(s.tag && s.blocks.some((b) => b.kind === "steps"), `${s.title}: tag or steps missing`);
    assert(conn.anchors.includes(GUIDE_ANCHORS.usbNetwork), `#${GUIDE_ANCHORS.usbNetwork} not in connection.md: ${conn.anchors.join()}`);
  });
  await test("guide: every action's generated file list has its marker", () => {
    const markers = patch.sections.flatMap((s) => s.blocks.filter((b) => b.kind === "app").map((b) => `${b.name} ${b.arg}`));
    assert(markers.join() === "action patch,action restore,action fan,action status", markers.join());
  });
  await test("guide: addresses and folders match the app's", () => {
    const text = pages.map((p) => JSON.stringify(p.sections)).join("\n");
    assert(text.includes(`rtsp://${VRX_IP}/live.ch01`) && text.includes(`<code>${VRX_IP}</code>`), "VRX IP");
    assert(text.includes(`<code>${MOD_DIR}</code>`) && text.includes(`<code>${STATUSD_REQUEST}</code>`), "folders");
  });
  await test("guide: inline Markdown, escaping, and what's outside the subset", () => {
    const r = inline("**Sirius** → *Connect* <b> `a<b` [x](#y) [z](patch.md#w) [d](../mods/fan.md) [h](https://e.x)", "connection");
    assert(
      r.html === '<b>Sirius</b> → <i>Connect</i> &lt;b&gt; <code>a&lt;b</code> <a href="#" data-guide-link="connection#y">x</a> <a href="#" data-guide-link="patch#w">z</a> d <a href="https://e.x" target="_blank" rel="noopener noreferrer">h</a>',
      r.html,
    );
    assert(r.links.join() === "connection#y,patch#w", r.links.join());
    assert(slug("USB network (Windows setup + DHCP)") === "usb-network-windows-setup--dhcp", "GitHub anchor");
    for (const bad of ["# T\n\n### Sub\n", "# T\n\n## S\n\n| a | b |\n", "# T\n\n## S\n\n```\nx\n```\n", "# T\n\n## S\n\n![a](b.png)\n"]) {
      let threw = false;
      try {
        parseGuide(bad, "t.md", "t");
      } catch {
        threw = true;
      }
      assert(threw, `accepted: ${JSON.stringify(bad)}`);
    }
  });
}

console.log(failed ? `\n${failed} test(s) FAILED` : "\nall tests passed");
process.exit(failed ? 1 : 0);
