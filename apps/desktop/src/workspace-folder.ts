import { open } from "@tauri-apps/plugin-dialog";
import { api } from "./api";

export async function chooseWorkspaceFolder(title: string): Promise<string | null> {
  try {
    const selected = await open({ directory: true, multiple: false, title });
    if (typeof selected === "string" || selected === null) return selected;
  } catch { /* The desktop sidecar can open the native picker from a browser origin. */ }
  return (await api.chooseFolder()).cwd ?? null;
}
