import { createRoot } from "react-dom/client";
import "@fontsource-variable/instrument-sans";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import { App } from "./App";
import "./style.css";

const root = document.getElementById("root");
if (!root) throw new Error("VeriGate root element missing");
createRoot(root).render(<App />);
