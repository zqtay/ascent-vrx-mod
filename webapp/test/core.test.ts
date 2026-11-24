// Core tests (Node): npm test
//   VRX_IMG=<path to Ascent_G_Gnd_18_21_10.img (or a synthetic copy)>  enables the image tests.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFrame, OtraClient, type Transport } from "../src/core/otra";
import { loadFirmware } from "../src/core/stock";
import {
  PATCH_PRE, PATCH_POST, RESTORE_PRE, HOOK_LOG, HOOK_INSTALL, HOOK_MODE, MANIFEST, AGENT_REQUEST, manifestFile, patchPlan, restorePlan, patchedGndRun, restoreGndRun,
  syncCfgWithTelnet, usbModeFile, reenableWebcamStep, type StockScripts,
} from "../src/core/recipes";
import { PAYLOAD_FILES } from "../src/core/payload.gen";
import { crc32, fromBase64 } from "../src/core/bytes";
import { agentRequestFile, extractReply, NoAgentError, parseAgentPayload, parseFault, queryAgent } from "../src/core/agent";

/** An agent reply as vrxmod_agent writes it (optionally with tty ONLCR turning \n into \r\n). */
function agentWire(nonce: string, payload: Uint8Array, onlcr = false): string {
  const b64 = Buffer.from(payload).toString("base64").replace(/(.{76})/g, "$1\r\n");
  const s = `\r\nVMRSP1 ${nonce} ${payload.length} ${crc32(payload).toString(16).padStart(8, "0")}\r\n${b64}\r\nVMEND ${nonce}\r\n`;
  return onlcr ? s.replace(/\n/g, "\r\n") : s;
}
const agentPayload = (files: Record<string, string | null>) =>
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
   */
  faults = new Map<number, "reject" | "written" | "dropped">();
  rejectAll = false;
  /** simulated vrxmod_agent: answers a complete request in AGENT_REQUEST with this payload (null: no agent) */
  agent: ((cmd: string) => Uint8Array) | null = null;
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
      this.cur.data = []; // fopen(path, "wb+") truncates
      this.files.set(this.cur.path, new Uint8Array(0));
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
      this.files.set(this.cur.path, new Uint8Array(this.cur.data));
      new DataView(ok.buffer).setUint32(4, this.cur.data.length, true);
      this.reply(cmd, seq, ok);
      const m = this.cur.path === AGENT_REQUEST && this.agent && Buffer.from(this.cur.data).toString().match(/^vrxmod-req 1 (\w+)\n(\w+)\nend\n$/);
      if (m) this.rx.push(...Buffer.from(agentWire(m[1], this.agent!(m[2]), true), "latin1"));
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
await test("frames match tools/otra_client.py", () => {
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
  ] as [string, [number, "reject" | "written" | "dropped"][]][]) {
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

console.log("status agent");
await test("request file and reply framing", () => {
  assert(text(agentRequestFile("ab12", "dump")) === "vrxmod-req 1 ab12\ndump\nend\n", "request shape");
  const p = agentPayload({ status: "agent=1\nboot=3\n", "boot.log": "x".repeat(200), "rtsp.log": null });
  for (const onlcr of [false, true]) {
    const wire = "junk before" + agentWire("ab12", p, onlcr) + "junk after";
    assert(hex(extractReply(wire, "ab12")!) === hex(p), `round trip (onlcr ${onlcr})`);
    assert(extractReply(wire.slice(0, wire.indexOf("VMEND")), "ab12") === null, "incomplete reply must wait");
    assert(extractReply(wire, "ffff") === null, "other nonce ignored");
  }
  const bad = agentWire("ab12", p).replace(/VMRSP1 ab12 (\d+) [0-9a-f]{8}/, "VMRSP1 ab12 $1 00000000");
  let threw = false;
  try {
    extractReply(bad, "ab12");
  } catch {
    threw = true;
  }
  assert(threw, "CRC mismatch not detected");
  const files = parseAgentPayload(p);
  assert(files.get("status")!.text === "agent=1\nboot=3\n" && files.get("boot.log")!.text.length === 200 && files.get("rtsp.log") === null, "payload parse");
});
await test("webcam fault flag parses", () => {
  const f = parseFault("disabled\nboot=7\nrc=139\nuptime=42.10\n# The webcam streamer exited\nuvc_stream: connect\n")!;
  assert(f.state === "disabled" && f.boot === "7" && f.rc === "139" && f.uptime === "42.10" && f.details.startsWith("# The webcam"), JSON.stringify(f));
  assert(parseFault(text(reenableWebcamStep().data))!.state === "cleared", "re-enable file");
  assert(parseFault("garbage") === null && parseFault(undefined) === null, "junk");
});
await test("queryAgent against a fake VRX with an agent", async () => {
  const vrx = new FakeVrx();
  const asked: string[] = [];
  vrx.agent = (cmd) => {
    asked.push(cmd);
    return agentPayload({ status: "agent=1\nusb_mode=both\nusb_mode_run=rtsp\n", "vrxmod_uvc_fault.txt": "disabled\nboot=2\nrc=1\n", "vrxmod_usb_mode.txt": "both\n", "boot.log": "l".repeat(5000) });
  };
  const c = new OtraClient(vrx);
  const r = await queryAgent(c, vrx, "dump");
  assert(asked.join() === "dump", "command");
  assert(r.status.usb_mode_run === "rtsp" && r.fault?.state === "disabled" && r.fault.boot === "2", JSON.stringify(r.status));
  assert(r.files.get("boot.log")!.text.length === 5000, "log");
  // the updater still works afterwards
  await c.putFile("/tmp/x", new Uint8Array([1]));
});
await test("queryAgent reports a VRX without the agent", async () => {
  const vrx = new FakeVrx();
  let err: unknown = null;
  try {
    await queryAgent(new OtraClient(vrx), vrx, "status", 150);
  } catch (e) {
    err = e;
  }
  assert(err instanceof NoAgentError, `got ${err}`);
  assert(vrx.files.has(AGENT_REQUEST), "request not written to RAM");
});

console.log("payload");
await test("bundled files are our builds", () => {
  const names = PAYLOAD_FILES.map((f) => f.name).sort();
  assert(
    JSON.stringify(names) === JSON.stringify(["vrxmod_agent", "vrxmod_dhcpd", "vrxmod_h264.so", "vrxmod_rtsp.so", "vrxmod_uvc_gadget.sh", "vrxmod_uvc_start.sh", "vrxmod_uvc_stream"]),
    names.join(),
  );
  for (const f of PAYLOAD_FILES.filter((f) => !f.name.endsWith(".sh"))) assert(text(fromBase64(f.b64)).startsWith("\x7fELF"), `${f.name} is not ELF`);
  const start = text(fromBase64(PAYLOAD_FILES.find((f) => f.name === "vrxmod_uvc_start.sh")!.b64));
  assert(start.includes('"$VM/vrxmod_uvc_gadget.sh"') && start.includes('"$VM/vrxmod_uvc_stream"') && start.includes("vrxmod_uvc_fault.txt"), "start script");
  // the USB mode lives in internal flash; nothing the app installs reads the SD card
  assert(!start.includes("/usrdata/record"), "uvc start script reads the SD card");
  assert(PATCH_PRE.join("\n").includes("$VM/vrxmod_usb_mode.txt") && !PATCH_PRE.join("\n").includes("/usrdata/record"), "boot hook still reads the SD card");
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
    console.log(`       (${Date.now() - t0} ms, ${fw.stock.gndRun.length} + ${fw.stock.syncCfg.length} bytes)`);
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
if (!stock && existsSync("../tools/payloads/fpv_gnd_run.sh.orig")) {
  stock = { gndRun: new Uint8Array(readFileSync("../tools/payloads/fpv_gnd_run.sh.orig")), syncCfg: new Uint8Array(readFileSync("../tools/payloads/fpv_sync_mp_cfg.sh.orig")) };
}

console.log("recipes");
if (stock) {
  const s = stock as StockScripts;
  const tmp = mkdtempSync(join(tmpdir(), "vrxmod-"));
  await test("generated scripts pass sh -n", () => {
    const files: [string, Uint8Array][] = [
      ["gnd_patched.sh", patchedGndRun(s.gndRun)],
      ["gnd_restore.sh", restoreGndRun(s.gndRun)],
      ["sync_telnet.sh", syncCfgWithTelnet(s.syncCfg)],
    ];
    for (const [n, d] of files) {
      writeFileSync(join(tmp, n), d);
      sh(`sh -n ${n}`, tmp);
    }
    const p = text(patchedGndRun(s.gndRun));
    assert(p.indexOf(PATCH_PRE[0]) < p.indexOf("./ar_ldy_gnd") && p.indexOf("./ar_ldy_gnd") < p.indexOf(PATCH_POST[1]), "hook order");
    assert(text(restoreGndRun(s.gndRun)).split("\n")[1] === RESTORE_PRE[0], "restore prefix position");
  });
  await test("patch plan: payload, then manifest, then boot scripts", () => {
    const plan = patchPlan(s, { telnet: false, usbMode: "uvc" });
    const n = PAYLOAD_FILES.length;
    assert(plan.slice(0, n).every((p) => p.path.startsWith("/usrdata/fpv/vrxmod_new_")), "staging names");
    assert(plan[n].path === MANIFEST, "manifest after the staged files");
    const lines = text(plan[n].data).split("\n");
    assert(lines.length === n + 2 && lines[n] === "end" && lines[n + 1] === "", "manifest shape");
    for (let i = 0; i < n; i++)
      assert(lines[i] === `${plan[i].path.slice("/usrdata/fpv/vrxmod_new_".length)} ${plan[i].data.length}`, `manifest line ${i}: ${lines[i]}`);
    assert(plan[n + 1].path === "/usrdata/fpv/fpv_gnd_run.sh" && plan[n + 2].path === "/usrdata/fpv/fpv_sync_mp_cfg.sh", "script order");
    assert(hex(plan[n + 2].data) === hex(s.syncCfg), "no-telnet must write the stock script");
    assert(plan[n + 3].path === "/usrdata/fpv/vrxmod_usb_mode.txt" && text(plan[n + 3].data).trimEnd().endsWith("\nuvc"), "usb mode in internal flash");
    assert(patchPlan(s, { telnet: true, usbMode: null }).length === n + 3, "telnet plan length");
    // disclosure categories shown in the UI
    assert(plan.map((p) => p.kind).join() === [...Array(n).fill("added"), "temp", "modified", "modified", "added"].join(), plan.map((p) => p.kind).join());
    assert(plan.slice(0, n).every((p) => p.installAs === p.path.replace("/vrxmod_new_", "/vrxmod_")), "installAs");
    assert(restorePlan(s).map((p) => p.kind).join() === "temp,modified,modified", "restore kinds");
  });

  // Runs the hook's file-management part in a simulated /usrdata/fpv.
  /** Hook lines with the RAM log folder moved into the test directory. */
  const hookLog = (dir: string) => HOOK_LOG.map((l) => l.replace("VL=/tmp/vrxmod", `VL=${dir}/ram`)).join("\n");
  const runHook = (name: string, files: Record<string, string>) => {
    const dir = join(tmp, name);
    mkdirSync(join(dir, "uvc"), { recursive: true });
    for (const [n, c] of Object.entries(files)) writeFileSync(join(dir, n), c);
    const d = dir.replace(/\\/g, "/");
    sh(`VM=${d}\n${hookLog(d)}\n${HOOK_INSTALL.join("\n")}`, tmp);
    // the hook's own files are not part of the comparisons below
    const left = readdirSync(dir).filter((f) => f !== "ram" && f !== "vrxmod_events.log").sort().join();
    return { dir, left, read: (n: string) => readFileSync(join(dir, n), "latin1") };
  };
  const newFiles: Record<string, string> = { "rtsp.so": "new rtsp", "h264.so": "new h264 lib", dhcpd: "#!/bin/sh\nexit 0\n", uvc_stream: "new streamer" };
  const staged = Object.fromEntries(Object.entries(newFiles).map(([n, c]) => [`vrxmod_new_${n}`, c]));
  const fullList = text(manifestFile(Object.entries(newFiles).map(([name, c]) => ({ name, size: c.length }))));
  const installed = { "vrxmod_rtsp.so": "old rtsp", "vrxmod_h264.so": "old h264", vrxmod_dhcpd: "old dhcpd", vrxmod_uvc_stream: "old streamer" };
  const installedNames = Object.keys(installed).sort().join();

  await test("boot hook: complete upload is installed, old manual install removed, exec bits set (simulated)", () => {
    const r = runHook("hook_ok", {
      ...installed, ...staged, "vrxmod_staged.lst": fullList,
      "libvrx_jpeg.so": "x", vrx_dhcpd: "x", "librtsp_start.so": "x", "fpv_gnd_run.sh.orig": "x",
      "vrxmod_uvc_fault.txt": "disabled\nrc=1\n",
    });
    assert(r.left === installedNames, r.left); // also: an install resets the safeguard flag
    assert(r.read("vrxmod_rtsp.so") === "new rtsp" && r.read("vrxmod_h264.so") === "new h264 lib", "staged files did not replace the old ones");
    assert(/^boot 1: installed the uploaded files/.test(r.read("vrxmod_events.log")), r.read("vrxmod_events.log"));
    assert(r.read("ram/boot.log").includes("installed the uploaded files"), "boot.log");
    if (process.platform !== "win32") assert((statSync(join(r.dir, "vrxmod_dhcpd")).mode & 0o111) !== 0, "dhcpd not executable");
  });
  await test("boot hook: incomplete upload keeps the installed version (simulated)", () => {
    const { vrxmod_new_uvc_stream: _, ...missingOne } = staged;
    const cases: [string, Record<string, string>][] = [
      ["no manifest", { ...staged }],
      ["empty manifest", { ...staged, "vrxmod_staged.lst": "" }],
      ["manifest cut before end", { ...staged, "vrxmod_staged.lst": fullList.slice(0, fullList.indexOf("end")) }],
      ["truncated file", { ...staged, "vrxmod_new_h264.so": "new h2", "vrxmod_staged.lst": fullList }],
      ["missing file", { ...missingOne, "vrxmod_staged.lst": fullList }],
    ];
    cases.forEach(([what, files], i) => {
      const r = runHook(`hook_bad${i}`, { ...installed, ...files, "vrxmod_uvc_fault.txt": "disabled\n" });
      assert(r.left === [...Object.keys(installed), "vrxmod_uvc_fault.txt"].sort().join(), `${what}: ${r.left}`);
      assert(r.read("vrxmod_rtsp.so") === "old rtsp", `${what}: installed file replaced`);
      assert(r.read("vrxmod_events.log").includes("discarded an incomplete upload"), `${what}: not logged`);
    });
  });
  await test("boot hook: install part sits in PATCH_PRE before anything starts", () => {
    const p = PATCH_PRE.join("\n");
    assert(p.includes(HOOK_INSTALL.join("\n")) && p.indexOf(HOOK_INSTALL[0]) < p.indexOf("vrxmod_dhcpd usb0"), "hook layout");
    assert(p.indexOf("vrxmod_agent </dev/null") < p.indexOf("export LD_PRELOAD"), "agent must start without LD_PRELOAD");
  });
  await test("boot hook: webcam safeguard decides what runs (simulated)", () => {
    const cases: [string, string | null, string | null, string][] = [
      // usb_mode file, fault file, expected "USB_MODE USB_RUN VM_FAULT"
      ["both", null, null, "both both none"],
      ["both", "disabled\nrc=139\n", null, "both rtsp disabled"],
      ["uvc", "disabled\n", null, "uvc off disabled"],
      ["rtsp", "disabled\n", null, "rtsp rtsp disabled"],
      ["both", "cleared\n# by the app\n", "gone", "both both none"],
      ["junk", null, null, "both both none"],
    ];
    cases.forEach(([mode, fault, after, want], i) => {
      const d = join(tmp, `mode${i}`);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "vrxmod_usb_mode.txt"), mode === "junk" ? "# nothing\n" : usbModeFile(mode as "both"));
      if (fault) writeFileSync(join(d, "vrxmod_uvc_fault.txt"), fault);
      const u = d.replace(/\\/g, "/");
      const out = sh(`VM=${u}\n${hookLog(u)}\n${HOOK_MODE.join("\n")}\necho "$USB_MODE $USB_RUN $VM_FAULT"`, tmp).trim();
      assert(out === want, `${mode}/${fault?.split("\n")[0]}: ${out}`);
      if (after === "gone") {
        assert(!existsSync(join(d, "vrxmod_uvc_fault.txt")), "cleared flag not removed");
        assert(readFileSync(join(d, "vrxmod_events.log"), "latin1").includes("webcam re-enabled by the app"), "re-enable not logged");
      }
      if (fault?.startsWith("disabled")) assert(existsSync(join(d, "vrxmod_uvc_fault.txt")), "disabled flag must stay");
    });
  });
  await test("boot hook: boot counter, state file and event log trimming (simulated)", () => {
    const d = join(tmp, "state");
    mkdirSync(d, { recursive: true });
    const u = d.replace(/\\/g, "/");
    // the whole PATCH_PRE block, minus the programs (absent here, so not started)
    const pre = PATCH_PRE.join("\n").replace("VM=/usrdata/fpv", `VM=${u}`).replace("VL=/tmp/vrxmod", `VL=${u}/ram`);
    writeFileSync(join(d, "vrxmod_rtsp.so"), "x");
    writeFileSync(join(d, "vrxmod_usb_mode.txt"), usbModeFile("both"));
    writeFileSync(join(d, "vrxmod_uvc_fault.txt"), "disabled\n");
    for (let i = 0; i < 3; i++) sh(pre, tmp);
    const state = readFileSync(join(d, "ram", "state"), "latin1");
    assert(state === `boot=3\nusb_mode=both\nusb_mode_run=rtsp\nuvc_fault=disabled\npreload=${u}/vrxmod_rtsp.so\n`, state);
    const ev = readFileSync(join(d, "vrxmod_events.log"), "latin1").trim().split("\n");
    assert(ev.length === 3 && ev[2] === "boot 3 mode=both run=rtsp webcam_fault=disabled", ev.join(" | "));
    // over 16 KB: cut to the last 100 lines, and the boot number continues
    writeFileSync(join(d, "vrxmod_events.log"), Array.from({ length: 400 }, (_, i) => `boot ${i + 1} mode=both run=both webcam_fault=none padding-padding-padding`).join("\n") + "\n");
    sh(pre, tmp);
    const ev2 = readFileSync(join(d, "vrxmod_events.log"), "latin1").trim().split("\n");
    assert(ev2.length === 101 && ev2[100].startsWith("boot 401 "), `${ev2.length}: ${ev2[100]}`);
  });
  await test("webcam start script: crash sets the safeguard, a stop by signal doesn't (simulated)", () => {
    const script = text(fromBase64(PAYLOAD_FILES.find((f) => f.name === "vrxmod_uvc_start.sh")!.b64));
    for (const [rc, flagged] of [[139, true], [1, true], [143, false]] as const) {
      const d = join(tmp, `uvc${rc}`);
      mkdirSync(join(d, "ram"), { recursive: true });
      const u = d.replace(/\\/g, "/");
      writeFileSync(join(d, "ring"), "");
      writeFileSync(join(d, "ram", "state"), "boot=5\n");
      writeFileSync(join(d, "vrxmod_uvc_gadget.sh"), "echo gadget on\n");
      writeFileSync(join(d, "vrxmod_uvc_stream"), `#!/bin/sh\necho "uvc_stream: connect"\nexit ${rc}\n`, { mode: 0o755 });
      const s = script.replace("VM=/usrdata/fpv", `VM=${u}`).replace("VL=/tmp/vrxmod", `VL=${u}/ram`).replaceAll("/dev/shm/vrx_h264", `${u}/ring`);
      writeFileSync(join(d, "start.sh"), s);
      sh(`sh ${u}/start.sh`, tmp);
      const log = readFileSync(join(d, "ram", "uvc.log"), "latin1");
      assert(log.includes("gadget on") && log.includes("uvc_stream: connect"), `rc ${rc}: log ${log}`);
      assert(existsSync(join(d, "vrxmod_uvc_fault.txt")) === flagged, `rc ${rc}: flag ${!flagged ? "set" : "missing"}`);
      if (flagged) {
        const f = parseFault(readFileSync(join(d, "vrxmod_uvc_fault.txt"), "latin1"))!;
        assert(f.state === "disabled" && f.rc === String(rc) && f.boot === "5" && f.details.includes("uvc_stream: connect"), JSON.stringify(f));
        assert(readFileSync(join(d, "vrxmod_events.log"), "latin1").startsWith(`boot 5: webcam streamer exited (rc=${rc})`), "event");
      }
    }
  });
  await test("restore prefix: puts stock script back and removes everything (simulated)", () => {
    const fpv = join(tmp, "fpv").replace(/\\/g, "/");
    mkdirSync(join(tmp, "fpv", "uvc"), { recursive: true });
    writeFileSync(join(tmp, "fpv", "vrxmod_stock_gnd_run.sh"), s.gndRun);
    writeFileSync(join(tmp, "fpv", "fpv_gnd_run.sh"), restoreGndRun(s.gndRun));
    writeFileSync(join(tmp, "fpv", "vrxmod_new_rtsp.so"), "x");
    writeFileSync(join(tmp, "fpv", "vrxmod_staged.lst"), "rtsp.so 1\nend\n");
    writeFileSync(join(tmp, "fpv", "vrxmod_usb_mode.txt"), usbModeFile("rtsp"));
    for (const n of ["vrxmod_agent", "vrxmod_events.log", "vrxmod_uvc_fault.txt"]) writeFileSync(join(tmp, "fpv", n), "x");
    writeFileSync(join(tmp, "fpv", "ar_ldy_gnd"), "stock binary");
    const prefix = RESTORE_PRE.slice(1).join("\n").replace(/\/usrdata\/fpv/g, fpv);
    sh(prefix, tmp);
    const left = readdirSync(join(tmp, "fpv")).sort();
    assert(JSON.stringify(left) === JSON.stringify(["ar_ldy_gnd", "fpv_gnd_run.sh"]), left.join());
    assert(hex(new Uint8Array(readFileSync(join(tmp, "fpv", "fpv_gnd_run.sh")))) === hex(s.gndRun), "fpv_gnd_run.sh is not stock");
  });
  await test("restore plan order", () => {
    const r = restorePlan(s);
    assert(r.map((x) => x.path).join() === "/usrdata/fpv/vrxmod_stock_gnd_run.sh,/usrdata/fpv/fpv_gnd_run.sh,/usrdata/fpv/fpv_sync_mp_cfg.sh", "order");
  });
  await test("usb_mode.txt parses with the hook's own pipeline", () => {
    for (const m of ["both", "uvc", "rtsp", "off"] as const) {
      writeFileSync(join(tmp, "usb_mode.txt"), usbModeFile(m));
      const out = sh(`grep -v '^#' usb_mode.txt | tr -cd 'a-zA-Z\\n' | tr 'A-Z' 'a-z' | grep -E '^(both|uvc|rtsp|off)$' | head -1`, tmp).trim();
      assert(out === m, `${m} -> ${out}`);
    }
  });
} else console.log("  (skipped: no stock scripts available)");

console.log(failed ? `\n${failed} test(s) FAILED` : "\nall tests passed");
process.exit(failed ? 1 : 0);
