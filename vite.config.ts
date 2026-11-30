import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// base './' so the packaged Tauri build resolves assets over the tauri:// (and http://tauri.localhost) protocol.
// Dev server URL (port 1420, strictPort) is what Tauri loads during development.
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
});
