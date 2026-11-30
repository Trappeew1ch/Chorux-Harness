import { beforeEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_CHORUX_NOTIFICATION_TITLE,
  resetNotificationDedupe,
  resolveNotificationBody,
  resolveNotificationTitle,
  sendChoruxNotification,
} from "./notifications";

describe("desktop notifications helper", () => {
  beforeEach(() => {
    resetNotificationDedupe();
  });

  test("defaults empty titles to Chorux Notification instead of test wording", () => {
    expect(resolveNotificationTitle(undefined)).toBe(DEFAULT_CHORUX_NOTIFICATION_TITLE);
    expect(resolveNotificationTitle("   ")).toBe("Chorux Notification");
    expect(resolveNotificationTitle("Chorux · Bot Watch")).toBe("Chorux · Bot Watch");
    expect(resolveNotificationBody("New finding", "Watch")).toBe("Watch — New finding");
    expect(resolveNotificationBody("Ready for review")).toBe("Ready for review");
  });

  test("uses Web Notification fallback cleanly and deduplicates identical keys", async () => {
    const sent: Array<{ title: string; body?: string; icon?: string }> = [];
    const originalNotification = (globalThis as { Notification?: unknown }).Notification;
    class FakeNotification {
      static permission: NotificationPermission = "granted";
      static requestPermission = async () => "granted" as NotificationPermission;
      onclick: (() => void) | null = null;
      constructor(title: string, opts?: NotificationOptions) {
        sent.push({ title, body: opts?.body, icon: opts?.icon });
      }
    }
    (globalThis as { Notification?: unknown }).Notification = FakeNotification;
    try {
      const first = await sendChoruxNotification({
        body: "PR review digest ready",
        dedupeKey: "watch:bot1:100",
        allowWhenFocused: true,
      });
      const duplicate = await sendChoruxNotification({
        body: "PR review digest ready",
        dedupeKey: "watch:bot1:100",
        allowWhenFocused: true,
      });
      expect(first).toBe(true);
      expect(duplicate).toBe(false);
      expect(sent).toEqual([{
        title: "Chorux Notification",
        body: "PR review digest ready",
        icon: "/chorux-icon.png",
      }]);
    } finally {
      (globalThis as { Notification?: unknown }).Notification = originalNotification;
    }
  });
});
