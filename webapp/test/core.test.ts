// Core tests (Node): npm test
//   VRX_IMG=<path to Ascent_G_Gnd_18_21_10.img (or a synthetic copy)>  enables the image tests.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFrame, OtraClient, type Transport } from "../src/core/otra";
import { loadFirmware } from "../src/core/stock";
import {
  PATCH_PRE, PATCH_POST, RESTORE_PRE, patchPlan, restorePlan, patchedGndRun, restoreGndRun, syncCfgWithTelnet, usbModeFile, type StockScripts,
} from "../src/core/recipes";
import { PAYLOAD_FILES } from "../src/core/payload.gen";
import { fromBase64 } from "../src/core/bytes";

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
      this.reply(cmd, seq, new Uint8Array([...Buffer.from("OK\0")]));
    } else if (cmd === 0x74) {
      this.cur.data.push(...p);
      this.files.set(this.cur.path, new Uint8Array(this.cur.data));
      new DataView(ok.buffer).setUint32(4, this.cur.data.length, true);
      this.reply(cmd, seq, ok);
    } else throw new Error(`fake VRX got forbidden command ${cmd}`);
  }
  async read(n: number) {
    if (this.rx.length < n) throw new Error("timeout");
    return new Uint8Array(this.rx.splice(0, n));
  }
  discard() {
    this.rx = [];
  }
}

function sh(script: string, cwd: string) {
  return execFileSync("sh", ["-c", script], { cwd, encoding: "utf8" });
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

console.log("payload");
await test("bundled files are our builds", () => {
  const names = PAYLOAD_FILES.map((f) => f.name).sort();
  assert(JSON.stringify(names) === JSON.stringify(["vrxmod_dhcpd", "vrxmod_h264.so", "vrxmod_rtsp.so", "vrxmod_uvc_gadget.sh", "vrxmod_uvc_start.sh", "vrxmod_uvc_stream"]), names.join());
  for (const f of PAYLOAD_FILES.filter((f) => !f.name.endsWith(".sh"))) assert(text(fromBase64(f.b64)).startsWith("\x7fELF"), `${f.name} is not ELF`);
  const start = text(fromBase64(PAYLOAD_FILES.find((f) => f.name === "vrxmod_uvc_start.sh")!.b64));
  assert(start.includes('"$D/vrxmod_uvc_gadget.sh"') && start.includes('"$D/vrxmod_uvc_stream"'), "uvc_start.sh not renamed");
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
  await test("patch plan: payload first, boot scripts last, staging names", () => {
    const plan = patchPlan(s, { telnet: false, usbMode: "uvc" });
    assert(plan.slice(0, 6).every((p) => p.path.startsWith("/usrdata/fpv/vrxmod_new_")), "staging names");
    assert(plan[6].path === "/usrdata/fpv/fpv_gnd_run.sh" && plan[7].path === "/usrdata/fpv/fpv_sync_mp_cfg.sh", "script order");
    assert(hex(plan[7].data) === hex(s.syncCfg), "no-telnet must write the stock script");
    assert(plan[8].path === "/usrdata/record/usb_mode.txt" && text(plan[8].data).trimEnd().endsWith("\nuvc"), "usb mode");
    assert(patchPlan(s, { telnet: true, usbMode: null }).length === 8, "telnet plan length");
  });
  await test("boot hook: installs staged files, cleans the old install, sets exec bits (simulated)", () => {
    const fpv = join(tmp, "fpv").replace(/\\/g, "/");
    mkdirSync(join(tmp, "fpv", "uvc"), { recursive: true });
    for (const n of ["vrxmod_new_rtsp.so", "vrxmod_new_h264.so", "vrxmod_new_uvc_stream", "vrxmod_new_uvc_start.sh", "vrxmod_rtsp.so", "libvrx_jpeg.so", "vrx_dhcpd", "fpv_gnd_run.sh.orig"])
      writeFileSync(join(tmp, "fpv", n), n === "vrxmod_rtsp.so" ? "old" : n);
    writeFileSync(join(tmp, "fpv", "vrxmod_new_dhcpd"), "#!/bin/sh\nexit 0\n");
    // run only the file-management part of the hook (stop before the daemon / usb_mode lines)
    const pre = PATCH_PRE.slice(1, 5).join("\n").replace(/\/usrdata\/fpv/g, fpv);
    sh(`VM=${fpv}\n${pre}`, tmp);
    const left = readdirSync(join(tmp, "fpv")).sort();
    assert(JSON.stringify(left) === JSON.stringify(["vrxmod_dhcpd", "vrxmod_h264.so", "vrxmod_rtsp.so", "vrxmod_uvc_start.sh", "vrxmod_uvc_stream"]), left.join());
    assert(readFileSync(join(tmp, "fpv", "vrxmod_rtsp.so"), "latin1") === "vrxmod_new_rtsp.so", "staged file did not replace the old one");
    if (process.platform !== "win32") assert((statSync(join(tmp, "fpv", "vrxmod_dhcpd")).mode & 0o111) !== 0, "dhcpd not executable");
  });
  await test("restore prefix: puts stock script back and removes everything (simulated)", () => {
    const fpv = join(tmp, "fpv").replace(/\\/g, "/");
    mkdirSync(join(tmp, "fpv", "uvc"), { recursive: true });
    writeFileSync(join(tmp, "fpv", "vrxmod_stock_gnd_run.sh"), s.gndRun);
    writeFileSync(join(tmp, "fpv", "fpv_gnd_run.sh"), restoreGndRun(s.gndRun));
    writeFileSync(join(tmp, "fpv", "vrxmod_new_rtsp.so"), "x");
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
