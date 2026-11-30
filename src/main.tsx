import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
// Installs window.expozi when running inside Tauri; no-op under Electron.
import "./tauri-bridge";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
