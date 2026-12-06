import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
// Installs the window.expozi bridge when running inside Tauri.
import "./tauri-bridge";
import App from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
