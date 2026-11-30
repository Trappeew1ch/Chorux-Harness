import { invoke, isTauri } from "@tauri-apps/api/core";
import {
  isPermissionGranted,
  onAction,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";

export const DEFAULT_CHORUX_NOTIFICATION_TITLE = "Chorux Notification";
export const CHORUX_WEB_ICON_PATH = "/chorux-icon.png";

export type NotificationStatus = "granted" | "denied" | "prompt" | "unsupported";

export interface ChoruxNotificationPayload {
  title?: string;
  body: string;
  subtitle?: string;
  sound?: string;
  dedupeKey?: string;
  /** Deliver even when the main Chorux window is currently focused (explicit alerts/tools). */
  allowWhenFocused?: boolean;
}

const recentNotifications = new Map<string, number>();
let actionListenerReady = false;

function tauriRuntime(): boolean {
  try {
    return typeof window !== "undefined" && isTauri();
  } catch {
    return false;
  }
}

export async function focusDesktopWindow(): Promise<void> {
  if (tauriRuntime()) {
    try {
      await invoke("focus_main_window");
      return;
    } catch { /* fall through to browser focus */ }
  }
  if (typeof window !== "undefined" && typeof window.focus === "function") {
    try { window.focus(); } catch { /* ignore */ }
  }
}

function registerTauriActionListenerOnce(): void {
  if (actionListenerReady || !tauriRuntime()) return;
  actionListenerReady = true;
  void onAction(() => {
    void focusDesktopWindow();
  }).catch(() => {
    actionListenerReady = false;
  });
}

export function resolveNotificationTitle(title?: string): string {
  const trimmed = title?.trim();
  return trimmed ? trimmed : DEFAULT_CHORUX_NOTIFICATION_TITLE;
}

export function resolveNotificationBody(body: string, subtitle?: string): string {
  const cleanBody = body.trim();
  const cleanSub = subtitle?.trim();
  if (!cleanSub) return cleanBody;
  if (!cleanBody) return cleanSub;
  return `${cleanSub} — ${cleanBody}`;
}

export async function desktopNotificationStatus(): Promise<NotificationStatus> {
  if (tauriRuntime()) {
    try {
      const granted = await isPermissionGranted();
      return granted ? "granted" : "prompt";
    } catch {
      return "prompt";
    }
  }
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "granted") return "granted";
  if (Notification.permission === "denied") return "denied";
  return "prompt";
}

export async function ensureNotificationPermission(): Promise<boolean> {
  if (tauriRuntime()) {
    try {
      let granted = await isPermissionGranted();
      if (!granted) {
        const res = await requestPermission();
        granted = res === "granted";
      }
      return granted;
    } catch {
      return true;
    }
  }
  if (typeof Notification === "undefined") return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  try {
    const res = await Notification.requestPermission();
    return res === "granted";
  } catch {
    return false;
  }
}

function shouldDedupe(key: string | undefined, nowMs = Date.now(), windowMs = 4_000): boolean {
  if (!key) return false;
  const previous = recentNotifications.get(key);
  if (previous !== undefined && nowMs - previous < windowMs) return true;
  recentNotifications.set(key, nowMs);
  if (recentNotifications.size > 200) {
    for (const [k, ts] of recentNotifications) {
      if (nowMs - ts > windowMs) recentNotifications.delete(k);
    }
  }
  return false;
}

export function resetNotificationDedupe(): void {
  recentNotifications.clear();
}

export function isWindowFocused(): boolean {
  if (typeof document === "undefined") return false;
  if (document.hidden) return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

/**
 * Send a native OS notification with Chorux branding and app icon.
 * Uses Tauri's native notification plugin in desktop builds (macOS bundle avatar &
 * Windows AppUserModelID toast icon), falling back safely to Web Notifications in browsers.
 */
export async function sendChoruxNotification(payload: ChoruxNotificationPayload): Promise<boolean> {
  if (!payload.allowWhenFocused && isWindowFocused()) return false;
  if (shouldDedupe(payload.dedupeKey)) return false;

  const title = resolveNotificationTitle(payload.title);
  const body = resolveNotificationBody(payload.body, payload.subtitle);

  if (tauriRuntime()) {
    try {
      const granted = await ensureNotificationPermission();
      if (!granted) return false;
      registerTauriActionListenerOnce();
      sendNotification({
        title,
        body,
        ...(payload.sound?.trim() ? { sound: payload.sound.trim() } : {}),
      });
      return true;
    } catch {
      /* fall back to web Notification below */
    }
  }

  if (typeof Notification === "undefined") return false;
  const granted = await ensureNotificationPermission();
  if (!granted) return false;
  try {
    const note = new Notification(title, {
      body,
      icon: CHORUX_WEB_ICON_PATH,
    });
    note.onclick = () => {
      void focusDesktopWindow();
    };
    return true;
  } catch {
    return false;
  }
}

export async function sendSampleChoruxNotification(): Promise<boolean> {
  return sendChoruxNotification({
    title: DEFAULT_CHORUX_NOTIFICATION_TITLE,
    body: "Chorux desktop notifications are enabled and ready.",
    sound: "Glass",
    allowWhenFocused: true,
  });
}
