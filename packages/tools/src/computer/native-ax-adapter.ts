import { createHash } from "node:crypto";
import {
  id,
  type Action,
  type AdapterObserveScope,
  type AdapterPerformOptions,
  type AdapterPerformResult,
  type AdapterVerifyResult,
  type ComputerAdapter,
  type Observation,
  type ObservationRef,
  type Predicate,
  type PredicateCheckResult,
} from "@chorux/core";
import { NativeAXHelperCrashError, NativeAXHelperError, type NativeAXHelperClient, type NativeAXObserveResult } from "./native-ax-client";

export class NativeAXComputerAdapter implements ComputerAdapter {
  readonly name = "macos-native-ax";
  readonly layer = "L2" as const;
  private revision = 0;
  private lastObserveByKey = new Map<string, NativeAXObserveResult>();

  constructor(
    private readonly client: NativeAXHelperClient,
    private readonly options: { mode?: "dry-run" | "background" | "drive" | "guide"; allowDrive?: boolean } = {},
  ) {}

  async observe(scope: AdapterObserveScope, signal: AbortSignal): Promise<Observation> {
    const appName = scope.containerId ?? scope.resourceKey.split(":")[0];
    const res = await this.client.observe({ app: appName, limit: 120 }, signal);
    this.revision += 1;
    this.lastObserveByKey.set(scope.resourceKey, res);

    const refs: ObservationRef[] = res.elements.map((el) => ({
      ref: el.handle,
      role: el.role,
      label: el.title || el.label || el.identifier || el.role,
      operations: el.role.includes("Text") || el.role.includes("Field") ? ["read", "set"] : ["read", "press"],
      state: el.enabled ? "enabled" : "disabled",
      fingerprint: createHash("sha1")
        .update(`${res.pid}:${res.startSec}:${el.handle}:${el.role}:${el.identifier}:${el.title}`)
        .digest("hex")
        .slice(0, 12),
      containerId: res.appName,
      ...(el.identifier ? { recordId: el.identifier } : {}),
      ...(el.value !== undefined ? { value: el.value } : {}),
      disabled: !el.enabled,
      visible: true,
      occluded: false,
    }));

    return {
      observationId: id("axobs"),
      surfaceId: `ax:${res.pid}:${res.startSec}`,
      targetId: `${res.pid}`,
      generation: res.generation,
      revision: this.revision,
      capturedAt: Date.now(),
      accountId: scope.accountId ?? "local-mac",
      recordId: res.appName,
      refs,
      changed: [],
      removed: [],
      truncated: res.truncated,
    };
  }

  async perform(action: Action, opts: AdapterPerformOptions): Promise<AdapterPerformResult> {
    const target = action.ref ?? action.resourceId ?? "";
    const lastObs = [...this.lastObserveByKey.values()].at(-1);
    const matchedEl = lastObs?.elements.find((e) => e.handle === target || e.identifier === target || e.title === target);
    const handle = matchedEl?.handle ?? (target.startsWith("ax_") ? target : undefined);
    const axAction = action.verb === "set" ? "setValue" : action.verb === "press" ? "press" : "focus";

    try {
      const res = await this.client.perform({
        mode: this.options.mode ?? "background",
        allowDrive: Boolean(this.options.allowDrive),
        app: lastObs?.appName,
        ...(handle ? { handle, action: axAction } : {}),
        ...(axAction === "setValue" ? { value: String(opts.slots.value ?? opts.slots.text ?? "") } : {}),
        ...(typeof opts.slots.command === "string" ? { command: opts.slots.command } : {}),
        ...(lastObs ? {
          expectedPid: lastObs.pid,
          expectedStartSec: lastObs.startSec,
          expectedStartUsec: lastObs.startUsec,
        } : {}),
      }, opts.signal);

      return {
        dispatched: true,
        outcome: "verified",
        evidenceRefs: [{
          method: res.via,
          objectId: handle ?? target,
          capturedAt: Date.now(),
        }],
      };
    } catch (err) {
      if (err instanceof NativeAXHelperCrashError) {
        return {
          dispatched: true,
          outcome: "unknown_after_dispatch",
          evidenceRefs: [],
          safeError: err.message,
          recovery: "Helper crashed after dispatch; inspect target app AX state before retrying.",
        };
      }
      if (err instanceof NativeAXHelperError) {
        const deniedCodes = new Set(["privacy_excluded", "drive_forbidden", "permission_denied", "guide_mode"]);
        return {
          dispatched: false,
          outcome: deniedCodes.has(err.code) ? "denied" : "failed_before_dispatch",
          evidenceRefs: [],
          safeError: err.message,
        };
      }
      throw err;
    }
  }

  async verify(
    predicates: Predicate[],
    deadlineMs: number,
    signal: AbortSignal,
    scope?: AdapterObserveScope,
  ): Promise<AdapterVerifyResult> {
    const t0 = performance.now();
    let backoffMs = 15;
    while (true) {
      signal.throwIfAborted();
      const results: PredicateCheckResult[] = [];
      let allOk = true;
      const obs = scope ? this.lastObserveByKey.get(scope.resourceKey) : [...this.lastObserveByKey.values()].at(-1);

      for (const p of predicates) {
        if (p.kind === "fieldEquals") {
          const el = obs?.elements.find((e) => e.handle === p.target || e.identifier === p.target || e.title === p.target);
          if (!el) {
            allOk = false;
            results.push({ ok: false, predicate: p, reason: "handle_missing" });
            continue;
          }
          const v = await this.client.verify({ handle: el.handle, expectedValue: String(p.expected) }, signal);
          if (!v.ok) allOk = false;
          results.push({ ok: v.ok, predicate: p, observed: v.observedValue, ...(v.ok ? {} : { reason: "ax_value_mismatch" }) });
        } else if (p.kind === "visibleEnabled") {
          const el = obs?.elements.find((e) => e.handle === p.target || e.identifier === p.target || e.title === p.target);
          if (!el) {
            allOk = false;
            results.push({ ok: false, predicate: p, reason: "handle_missing" });
            continue;
          }
          const v = await this.client.verify({ handle: el.handle, expectedEnabled: true }, signal);
          if (!v.ok) allOk = false;
          results.push({ ok: v.ok, predicate: p, observed: v.observedEnabled, ...(v.ok ? {} : { reason: "ax_disabled" }) });
        } else {
          allOk = false;
          results.push({ ok: false, predicate: p, reason: "unsupported_ax_predicate" });
        }
      }

      if (allOk) {
        return {
          ok: true,
          results,
          evidenceRefs: [{
            method: "ax-readback",
            objectId: scope?.resourceKey ?? "ax-app",
            capturedAt: Date.now(),
          }],
          waitForStateMs: performance.now() - t0,
        };
      }
      if (Date.now() >= deadlineMs) {
        return {
          ok: false,
          results,
          evidenceRefs: [],
          waitForStateMs: performance.now() - t0,
          safeError: results.find((r) => !r.ok)?.reason ?? "AX predicate verification timed out",
        };
      }
      await Bun.sleep(Math.min(backoffMs, Math.max(5, deadlineMs - Date.now())));
      backoffMs = Math.min(100, backoffMs * 2);
    }
  }
}
