import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

/**
 * A root shell on the VRX in the page: xterm.js on the agent's WebSocket /api/term. Keystrokes go
 * as binary frames, a text frame "resize <cols> <rows>" follows the terminal's size.
 */
export function TerminalView({ url, onClosed }: { url: string; onClosed: (reason: string) => void }) {
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const term = new Terminal({
      fontSize: 13,
      fontFamily: 'ui-monospace, "Cascadia Mono", Consolas, monospace',
      cursorBlink: true,
      scrollback: 5000,
      theme: { background: "#111418", foreground: "#d8dee9" },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box.current!);
    fit.fit();

    const enc = new TextEncoder();
    const ws = new WebSocket(`${url}&cols=${term.cols}&rows=${term.rows}`);
    ws.binaryType = "arraybuffer";
    let closed = false;
    ws.onopen = () => term.focus();
    ws.onmessage = (e) => e.data instanceof ArrayBuffer && term.write(new Uint8Array(e.data));
    ws.onclose = () => {
      if (closed) return;
      closed = true;
      term.write("\r\n\x1b[2m[session ended]\x1b[0m\r\n");
      onClosed("The shell session ended.");
    };
    // binary frames: a text frame would be read as a control message by the agent
    const data = term.onData((d) => ws.readyState === WebSocket.OPEN && ws.send(enc.encode(d)));
    const resize = term.onResize(({ cols, rows }) => ws.readyState === WebSocket.OPEN && ws.send(`resize ${cols} ${rows}`));
    const ro = new ResizeObserver(() => fit.fit());
    ro.observe(box.current!);

    return () => {
      closed = true;
      ro.disconnect();
      data.dispose();
      resize.dispose();
      if (ws.readyState <= WebSocket.OPEN) ws.close();
      term.dispose();
    };
  }, [url, onClosed]);

  return <div className="terminal" ref={box} />;
}
