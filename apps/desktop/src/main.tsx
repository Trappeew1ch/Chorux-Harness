import { createRoot } from "react-dom/client";
import App from "./App";
import "./tokens.css";
import "./styles.css";
import "./bots.css";

document.documentElement.dataset.choruxBuild = "2026-11-22-a";

createRoot(document.getElementById("root")!).render(<App />);

// Chorux build marker 2026-11-22-a
