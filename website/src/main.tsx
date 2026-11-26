import { createRoot, hydrateRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { App } from "./App";
import "./styles/global.css";

function detectBasename(): string {
  const proxy = /^(\/api\/preview\/proxy\/\d+)(?:\/|$)/.exec(window.location.pathname);
  return proxy?.[1] ?? import.meta.env.BASE_URL.replace(/\/$/, "");
}

const root = document.getElementById("root")!;
const app = <BrowserRouter basename={detectBasename()}><App /></BrowserRouter>;
if (root.dataset.prerendered === "true") hydrateRoot(root, app);
else createRoot(root).render(app);
