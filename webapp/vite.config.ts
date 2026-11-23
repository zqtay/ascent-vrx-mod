import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds ONE self-contained dist/index.html (scripts, styles and VRX payload inlined),
// so the app works offline by opening the file in Chrome or Edge.
export default defineConfig({
  plugins: [react(), viteSingleFile()],
  base: "./",
  build: { target: "es2022", chunkSizeWarningLimit: 2000 },
});
