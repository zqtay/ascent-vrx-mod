// Live video from the agent (WebSocket /api/video), decoded in the browser with WebCodecs.
//
// Each WebSocket message is one H.264 access unit (one picture) in Annex B format, after a
// 12-byte header: le32 sequence, le16 width, le16 height, u8 keyframe, 3 bytes 0. The stream
// starts at a keyframe. There is no player buffer: each picture is decoded and drawn as soon as it
// arrives, so the delay is about the VRX's (~50 ms) plus decoding.

export interface VideoStats {
  state: "connecting" | "waiting" | "playing" | "closed" | "error";
  width: number;
  height: number;
  /** pictures shown per second, over the last second */
  fps: number;
  /** keyframes skipped to catch up, decoder resets */
  drops: number;
  message?: string;
}

/** Parses the 12-byte header. */
export function parseVideoMessage(buf: ArrayBuffer): { seq: number; width: number; height: number; key: boolean; data: Uint8Array } | null {
  if (buf.byteLength < 13) return null;
  const v = new DataView(buf);
  return { seq: v.getUint32(0, true), width: v.getUint16(4, true), height: v.getUint16(6, true), key: v.getUint8(8) === 1, data: new Uint8Array(buf, 12) };
}

/** WebCodecs codec string ("avc1.PPCCLL") from the SPS in an Annex B keyframe, or null. */
export function codecFromKeyframe(d: Uint8Array): string | null {
  for (let i = 0; i + 4 < d.length; i++) {
    if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1 && (d[i + 3] & 0x1f) === 7 && i + 6 < d.length) {
      const hex = (b: number) => b.toString(16).padStart(2, "0");
      return `avc1.${hex(d[i + 4])}${hex(d[i + 5])}${hex(d[i + 6])}`;
    }
  }
  return null;
}

export const webCodecsSupported = () => typeof window !== "undefined" && "VideoDecoder" in window;

/** Plays the agent's video on a canvas. */
export class LiveVideo {
  private ws: WebSocket | null = null;
  private decoder: VideoDecoder | null = null;
  private needKey = true;
  private shown = 0;
  private statsTimer = 0;
  private stats: VideoStats = { state: "connecting", width: 0, height: 0, fps: 0, drops: 0 };

  constructor(private canvas: HTMLCanvasElement, private onStats: (s: VideoStats) => void) {}

  start(url: string) {
    this.stop();
    this.set({ state: "connecting", fps: 0, drops: 0, message: undefined });
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => this.set({ state: "waiting" });
    ws.onmessage = (e) => e.data instanceof ArrayBuffer && this.onPicture(e.data);
    ws.onerror = () => this.set({ state: "error", message: "The video connection failed." });
    ws.onclose = (e) => {
      if (this.ws !== ws) return; // replaced or stopped on purpose
      this.set({ state: this.stats.state === "error" ? "error" : "closed", message: this.stats.message ?? (e.code === 1006 ? "The VRX closed the video connection." : undefined) });
      this.closeDecoder();
    };
    this.ws = ws;
    this.statsTimer = window.setInterval(() => {
      this.set({ fps: this.shown });
      this.shown = 0;
    }, 1000);
  }

  stop() {
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
    clearInterval(this.statsTimer);
    this.closeDecoder();
  }

  private set(p: Partial<VideoStats>) {
    this.stats = { ...this.stats, ...p };
    this.onStats(this.stats);
  }

  private closeDecoder() {
    if (this.decoder && this.decoder.state !== "closed") this.decoder.close();
    this.decoder = null;
    this.needKey = true;
  }

  /** Starts over at the next keyframe (after a decoder error or a backlog). */
  private resync() {
    this.closeDecoder();
    this.set({ drops: this.stats.drops + 1 });
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send("idr");
  }

  private onPicture(buf: ArrayBuffer) {
    const m = parseVideoMessage(buf);
    if (!m) return;
    if (this.needKey) {
      if (!m.key) return;
      const codec = codecFromKeyframe(m.data);
      if (!codec) return;
      this.decoder = new VideoDecoder({
        output: (frame) => this.draw(frame),
        error: (e) => {
          this.set({ message: `Decoder: ${e.message}` });
          this.resync();
        },
      });
      // no description: the decoder takes Annex B (start codes, SPS/PPS in the keyframes)
      this.decoder.configure({ codec, optimizeForLatency: true });
      this.needKey = false;
      this.set({ width: m.width, height: m.height });
    }
    const dec = this.decoder!;
    // a backlog means the PC can't keep up: skip to the next keyframe rather than fall behind
    if (dec.decodeQueueSize > 4 && !m.key) return this.resync();
    dec.decode(new EncodedVideoChunk({ type: m.key ? "key" : "delta", timestamp: m.seq * 33333, data: m.data }));
  }

  private draw(frame: VideoFrame) {
    const c = this.canvas;
    if (c.width !== frame.displayWidth || c.height !== frame.displayHeight) {
      c.width = frame.displayWidth;
      c.height = frame.displayHeight;
    }
    c.getContext("2d")?.drawImage(frame, 0, 0);
    frame.close();
    this.shown++;
    if (this.stats.state !== "playing") this.set({ state: "playing", message: undefined });
  }
}
