import { createHash } from "node:crypto";
import {
  id,
  type Action,
  type AdapterObserveScope,
  type AdapterPerformOptions,
  type AdapterPerformResult,
  type AdapterVerifyResult,
  type ComputerAdapter,
  type EvidenceRef,
  type Observation,
  type ObservationRef,
  type Predicate,
  type PredicateCheckResult,
} from "@chorux/core";
import type { BrowserSpaceHandle } from "../browser";

interface DomObservePayload {
  url: string;
  origin: string;
  accountId?: string;
  recordId?: string;
  recordVersion?: string | number;
  refs: Array<{
    ref: string;
    role: string;
    label: string;
    parent?: string;
    containerId?: string;
    recordId?: string;
    value?: string | number | boolean;
    disabled: boolean;
    visible: boolean;
    occluded: boolean;
  }>;
  truncated: boolean;
}

function buildObserveJs(scope: AdapterObserveScope): string {
  return `(() => {
    const scopeRecordId = ${JSON.stringify(scope.recordId ?? null)};
    const scopeContainerId = ${JSON.stringify(scope.containerId ?? null)};
    const acctEl = document.querySelector('[data-account-id]');
    const accountId = (typeof window.__CHORUX_ACCOUNT_ID__ === 'string' && window.__CHORUX_ACCOUNT_ID__)
      || acctEl?.getAttribute('data-account-id')
      || undefined;

    let root = document;
    if (scopeContainerId) {
      const c = document.getElementById(scopeContainerId) || document.querySelector('[data-container-id="' + CSS.escape(scopeContainerId) + '"]');
      if (c) root = c;
    } else if (scopeRecordId) {
      const r = document.querySelector('[data-record-id="' + CSS.escape(scopeRecordId) + '"]');
      if (r) root = r;
    }

    const activeRecEl = root !== document
      ? root
      : (document.querySelector('[data-record-id][data-active="true"]') || document.querySelector('[data-record-id]'));
    const recordId = activeRecEl?.getAttribute?.('data-record-id') || undefined;
    const rawVer = activeRecEl?.getAttribute?.('data-record-version')
      || document.querySelector('[data-record-version]')?.getAttribute('data-record-version')
      || undefined;
    const recordVersion = rawVer !== undefined && /^\\d+$/.test(rawVer) ? Number(rawVer) : rawVer;

    const nodes = Array.from(root.querySelectorAll('input, textarea, select, button, [role="textbox"], [role="button"], [role="combobox"], [contenteditable="true"]'));
    const refs = [];
    const maxRefs = 250;
    for (let i = 0; i < nodes.length && refs.length < maxRefs; i++) {
      const el = nodes[i];
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role')
        || (tag === 'button' ? 'button'
          : tag === 'select' ? 'combobox'
          : tag === 'textarea' ? 'textbox'
          : tag === 'input' ? ((el.type === 'checkbox') ? 'checkbox' : (el.type === 'radio') ? 'radio' : (el.type === 'submit' || el.type === 'button') ? 'button' : 'textbox')
          : 'textbox');
      const idAttr = el.getAttribute('data-testid') || el.getAttribute('data-field') || el.id || el.getAttribute('name') || '';
      const labelAttr = el.getAttribute('aria-label')
        || (el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]')?.textContent?.trim() : '')
        || el.closest('label')?.textContent?.trim()
        || (tag === 'button' ? (el.textContent || '').trim() : '')
        || el.getAttribute('placeholder')
        || idAttr;
      const ref = idAttr ? ('#' + (el.id || idAttr)) : ('[data-chorux-idx="' + i + '"]');
      const recEl = el.closest('[data-record-id]');
      const contEl = el.closest('[data-container-id], form, section, article');
      const st = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible = el.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none' && rect.width > 0 && rect.height > 0;
      const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      let value;
      if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) value = Boolean(el.checked);
      else if ('value' in el && typeof el.value === 'string') value = el.value;
      else if (el.isContentEditable) value = el.innerText;

      refs.push({
        ref: el.id ? ('#' + el.id) : (el.getAttribute('data-field') ? ('[data-field="' + el.getAttribute('data-field') + '"]') : (el.getAttribute('name') ? ('[name="' + el.getAttribute('name') + '"]') : ref)),
        role,
        label: String(labelAttr || '').slice(0, 200),
        parent: contEl?.getAttribute('aria-label') || contEl?.id || undefined,
        containerId: contEl?.getAttribute('data-container-id') || contEl?.id || undefined,
        recordId: recEl?.getAttribute('data-record-id') || undefined,
        value,
        disabled,
        visible,
        occluded: false,
      });
    }
    return {
      url: location.href,
      origin: location.origin,
      accountId,
      recordId,
      recordVersion,
      refs,
      truncated: nodes.length > maxRefs,
    };
  })()`;
}

function buildPerformDomJs(params: {
  action: Action;
  opts: AdapterPerformOptions;
}): string {
  const { action, opts } = params;
  const target = action.ref ?? action.resourceId ?? "";
  const value = opts.slots.value ?? opts.slots.text ?? "";
  return `(() => {
    const target = ${JSON.stringify(target)};
    const verb = ${JSON.stringify(action.verb)};
    const expectedOrigin = ${JSON.stringify(opts.expectedOrigin ?? null)};
    const expectedAccount = ${JSON.stringify(opts.expectedAccountId ?? null)};
    const expectedRecord = ${JSON.stringify(opts.expectedRecordId ?? null)};
    const wantValue = ${JSON.stringify(value)};

    if (expectedOrigin && location.origin !== expectedOrigin) {
      return { ok: false, outcome: 'failed_before_dispatch', reason: 'Origin changed: expected ' + expectedOrigin + ', got ' + location.origin };
    }
    const acctEl = document.querySelector('[data-account-id]');
    const actualAccount = (typeof window.__CHORUX_ACCOUNT_ID__ === 'string' && window.__CHORUX_ACCOUNT_ID__)
      || acctEl?.getAttribute('data-account-id')
      || null;
    if (expectedAccount && actualAccount && actualAccount !== expectedAccount) {
      return { ok: false, outcome: 'denied', reason: 'Account switched: expected ' + expectedAccount + ', got ' + actualAccount };
    }

    let root = document;
    if (expectedRecord) {
      const recContainer = document.querySelector('[data-record-id="' + CSS.escape(expectedRecord) + '"]');
      if (!recContainer) {
        const activeAny = document.querySelector('[data-record-id]')?.getAttribute('data-record-id') || 'none';
        return { ok: false, outcome: 'failed_before_dispatch', reason: 'Expected record ' + expectedRecord + ' missing (active: ' + activeAny + ')' };
      }
      root = recContainer;
    }

    let matches = [];
    if (target.startsWith('label:')) {
      const wantLabel = target.slice(6);
      const candidates = Array.from(root.querySelectorAll('button, input, textarea, select, [role="button"], [role="textbox"]'));
      matches = candidates.filter((el) => {
        const lbl = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim();
        return lbl === wantLabel;
      });
    } else if (target.startsWith('#') || target.startsWith('[') || target.startsWith('.')) {
      matches = Array.from(root.querySelectorAll(target));
    } else {
      const byId = root.querySelector('#' + CSS.escape(target));
      if (byId) matches = [byId];
      else {
        const byField = Array.from(root.querySelectorAll('[data-field="' + CSS.escape(target) + '"], [name="' + CSS.escape(target) + '"]'));
        if (byField.length) matches = byField;
        else {
          const candidates = Array.from(root.querySelectorAll('button, input, textarea, select'));
          matches = candidates.filter((el) => (el.getAttribute('aria-label') || el.textContent || '').trim() === target);
        }
      }
    }

    if (matches.length === 0) {
      return { ok: false, outcome: 'failed_before_dispatch', reason: 'Target not found: ' + target };
    }
    if (matches.length > 1) {
      return { ok: false, outcome: 'ambiguous', reason: 'Ambiguous target (' + matches.length + ' matches) for ' + target };
    }
    const el = matches[0];
    const recEl = el.closest('[data-record-id]');
    const actualRecord = recEl?.getAttribute('data-record-id') || null;
    if (expectedRecord && actualRecord !== expectedRecord) {
      return { ok: false, outcome: 'failed_before_dispatch', reason: 'Record mismatch: expected ' + expectedRecord + ', got ' + (actualRecord || 'none') };
    }

    const st = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const visible = el.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none' && rect.width > 0 && rect.height > 0;
    const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
    if (!visible || disabled) {
      return { ok: false, outcome: 'failed_before_dispatch', reason: 'Target is not visible and enabled: ' + target };
    }

    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    const hit = document.elementFromPoint(cx, cy);
    if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
      return { ok: false, outcome: 'failed_before_dispatch', reason: 'Target occluded by ' + hit.tagName.toLowerCase() };
    }

    if (verb === 'read') {
      const val = 'value' in el ? el.value : (el.textContent || '').trim();
      const verAttr = recEl?.getAttribute('data-record-version') || document.querySelector('[data-record-version]')?.getAttribute('data-record-version');
      return {
        ok: true,
        dispatched: false,
        value: val,
        recordId: actualRecord || undefined,
        version: verAttr && /^\\d+$/.test(verAttr) ? Number(verAttr) : verAttr || undefined,
      };
    }

    if (verb === 'set') {
      el.focus();
      const strVal = String(wantValue);
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc?.set) desc.set.call(el, strVal);
      else if ('value' in el) el.value = strVal;
      else el.textContent = strVal;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new Event('blur', { bubbles: true }));
      const accepted = 'value' in el ? el.value : el.textContent;
      const verAttr = recEl?.getAttribute('data-record-version') || document.querySelector('[data-record-version]')?.getAttribute('data-record-version');
      return {
        ok: true,
        dispatched: true,
        acceptedValue: accepted,
        recordId: actualRecord || undefined,
        version: verAttr && /^\\d+$/.test(verAttr) ? Number(verAttr) : verAttr || undefined,
      };
    }

    if (verb === 'select') {
      if (!(el instanceof HTMLSelectElement)) {
        return { ok: false, outcome: 'failed_before_dispatch', reason: 'Target is not a select control' };
      }
      const strVal = String(wantValue);
      const opt = Array.from(el.options).find((o) => o.value === strVal)
        || Array.from(el.options).find((o) => (o.textContent || '').trim() === strVal);
      if (!opt) {
        return { ok: false, outcome: 'failed_before_dispatch', reason: 'Select option not found: ' + strVal };
      }
      el.focus();
      el.value = opt.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, dispatched: true, acceptedValue: el.value, recordId: actualRecord || undefined };
    }

    if (verb === 'press' || verb === 'commit') {
      return {
        ok: true,
        needClick: true,
        cx,
        cy,
        recordId: actualRecord || undefined,
      };
    }

    return { ok: false, outcome: 'failed_before_dispatch', reason: 'Unsupported verb: ' + verb };
  })()`;
}

function buildVerifyPredicatesJs(predicates: readonly Predicate[], scope?: AdapterObserveScope): string {
  return `(() => {
    const preds = ${JSON.stringify(predicates)};
    const scopeRecordId = ${JSON.stringify(scope?.recordId ?? null)};
    const scopeContainerId = ${JSON.stringify(scope?.containerId ?? null)};
    let root = document;
    if (scopeContainerId) {
      const c = document.getElementById(scopeContainerId) || document.querySelector('[data-container-id="' + CSS.escape(scopeContainerId) + '"]');
      if (c) root = c;
    } else if (scopeRecordId) {
      const r = document.querySelector('[data-record-id="' + CSS.escape(scopeRecordId) + '"]');
      if (r) root = r;
    }

    const resolveTarget = (target, recId, contId) => {
      let searchRoot = root;
      if (contId) {
        const c = document.getElementById(contId) || document.querySelector('[data-container-id="' + CSS.escape(contId) + '"]');
        if (!c) return [];
        searchRoot = c;
      } else if (recId) {
        const r = document.querySelector('[data-record-id="' + CSS.escape(recId) + '"]');
        if (!r) return [];
        searchRoot = r;
      }
      if (target.startsWith('#') || target.startsWith('[') || target.startsWith('.')) {
        return Array.from(searchRoot.querySelectorAll(target));
      }
      if (target.startsWith('label:')) {
        const lbl = target.slice(6);
        return Array.from(searchRoot.querySelectorAll('button, input, textarea, select')).filter(
          (el) => (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim() === lbl,
        );
      }
      const byId = searchRoot.querySelector('#' + CSS.escape(target));
      if (byId) return [byId];
      return Array.from(searchRoot.querySelectorAll('[data-field="' + CSS.escape(target) + '"], [name="' + CSS.escape(target) + '"]'));
    };

    const results = [];
    let allOk = true;
    for (const p of preds) {
      if (p.kind === 'fieldEquals') {
        const els = resolveTarget(p.target, p.recordId, p.containerId);
        if (els.length !== 1) {
          allOk = false;
          results.push({ ok: false, predicate: p, reason: els.length === 0 ? 'target_missing' : 'ambiguous_target' });
          continue;
        }
        const el = els[0];
        if (el.getAttribute?.('data-field-settled') === 'false') {
          allOk = false;
          results.push({ ok: false, predicate: p, reason: 'field_unsettled' });
          continue;
        }
        const actual = el.type === 'checkbox' || el.type === 'radio'
          ? Boolean(el.checked)
          : ('value' in el ? el.value : (el.textContent || '').trim());
        const ok = actual === p.expected || String(actual) === String(p.expected);
        if (!ok) allOk = false;
        results.push({ ok, predicate: p, observed: actual, ...(ok ? {} : { reason: 'value_mismatch' }) });
      } else if (p.kind === 'objectVersionIs') {
        const obj = document.querySelector('[data-record-id="' + CSS.escape(p.objectId) + '"]')
          || document.getElementById(p.objectId);
        const rawVer = obj?.getAttribute('data-record-version');
        const observed = rawVer !== undefined && rawVer !== null && /^\\d+$/.test(rawVer) ? Number(rawVer) : rawVer;
        const ok = Boolean(obj) && observed !== undefined && observed !== null && String(observed) === String(p.expectedVersion);
        if (!ok) allOk = false;
        results.push({ ok, predicate: p, observed, ...(ok ? {} : { reason: obj ? 'version_mismatch' : 'object_missing' }) });
      } else if (p.kind === 'uniqueMatch') {
        let searchRoot = root;
        if (p.containerId) {
          searchRoot = document.getElementById(p.containerId) || document.querySelector('[data-container-id="' + CSS.escape(p.containerId) + '"]');
        } else if (p.recordId) {
          searchRoot = document.querySelector('[data-record-id="' + CSS.escape(p.recordId) + '"]');
        }
        if (!searchRoot) {
          allOk = false;
          results.push({ ok: false, predicate: p, observed: 0, reason: 'container_missing' });
          continue;
        }
        const all = Array.from(searchRoot.querySelectorAll('button, input, textarea, select, [role]'));
        const hits = all.filter((el) => {
          const tag = el.tagName.toLowerCase();
          const role = el.getAttribute('role') || (tag === 'button' ? 'button' : tag === 'select' ? 'combobox' : 'textbox');
          const lbl = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim();
          if (p.role && role !== p.role) return false;
          if (p.label && lbl !== p.label) return false;
          return true;
        });
        const ok = hits.length === 1;
        if (!ok) allOk = false;
        results.push({ ok, predicate: p, observed: hits.length, ...(ok ? {} : { reason: hits.length === 0 ? 'no_match' : 'multiple_matches' }) });
      } else if (p.kind === 'visibleEnabled') {
        const els = resolveTarget(p.target, p.recordId, p.containerId);
        if (els.length !== 1) {
          allOk = false;
          results.push({ ok: false, predicate: p, reason: 'target_not_unique' });
          continue;
        }
        const el = els[0];
        const st = getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        const visible = el.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none' && rect.width > 0 && rect.height > 0;
        const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
        const ok = visible && !disabled;
        if (!ok) allOk = false;
        results.push({ ok, predicate: p, observed: { visible, disabled }, ...(ok ? {} : { reason: 'not_visible_or_disabled' }) });
      } else {
        allOk = false;
        results.push({ ok: false, predicate: p, reason: 'unsupported_dom_predicate' });
      }
    }
    const verEl = root !== document ? root : document.querySelector('[data-record-id], [data-record-version]');
    const rawVersion = verEl?.getAttribute?.('data-record-version');
    const observedVersion = rawVersion && /^\\d+$/.test(rawVersion) ? Number(rawVersion) : rawVersion || undefined;
    return { ok: allOk, results, observedVersion, url: location.href };
  })()`;
}

export class BrowserComputerAdapter implements ComputerAdapter {
  readonly name = "browser-cdp-verified";
  readonly layer = "L1" as const;
  private revision = 0;

  constructor(private readonly handle: BrowserSpaceHandle) {}

  async observe(scope: AdapterObserveScope, signal: AbortSignal): Promise<Observation> {
    return this.handle.use(signal, async (sig) => {
      const tabInfo = this.handle.getTabInfo();
      const dom = await this.handle.evaluate<DomObservePayload>(buildObserveJs(scope), sig);
      this.revision += 1;
      const refs: ObservationRef[] = dom.refs.map((r) => ({
        ref: r.ref,
        role: r.role,
        label: r.label,
        ...(r.parent ? { parent: r.parent } : {}),
        operations: r.role === "button" ? ["press"] : r.role === "combobox" ? ["read", "select"] : ["read", "set"],
        state: r.disabled ? "disabled" : r.visible ? "visible" : "hidden",
        fingerprint: createHash("sha1")
          .update(`${r.ref}:${r.role}:${r.label}:${r.recordId ?? ""}:${String(r.value ?? "")}`)
          .digest("hex")
          .slice(0, 12),
        ...(r.containerId ? { containerId: r.containerId } : {}),
        ...(r.recordId ? { recordId: r.recordId } : {}),
        ...(r.value !== undefined ? { value: r.value } : {}),
        disabled: r.disabled,
        visible: r.visible,
        occluded: r.occluded,
      }));
      return {
        observationId: id("obs"),
        surfaceId: `${this.handle.spaceId}:${tabInfo.tabId}`,
        spaceId: this.handle.spaceId,
        targetId: tabInfo.targetId,
        loaderId: tabInfo.loaderId,
        generation: tabInfo.generation,
        revision: this.revision,
        capturedAt: Date.now(),
        url: dom.url,
        origin: dom.origin,
        ...(dom.accountId ? { accountId: dom.accountId } : {}),
        ...(dom.recordId ? { recordId: dom.recordId } : {}),
        ...(dom.recordVersion !== undefined ? { recordVersion: dom.recordVersion } : {}),
        dialogOpen: Boolean(tabInfo.lastDialog),
        refs,
        changed: [],
        removed: [],
        truncated: dom.truncated,
      };
    });
  }

  async perform(action: Action, opts: AdapterPerformOptions): Promise<AdapterPerformResult> {
    return this.handle.use(opts.signal, async (sig) => {
      const t0 = performance.now();
      const tabInfo = this.handle.getTabInfo();
      if (tabInfo.lastDialog) {
        return {
          dispatched: false,
          outcome: "ambiguous",
          evidenceRefs: [],
          safeError: `Unexpected browser dialog (${tabInfo.lastDialog.type}): ${tabInfo.lastDialog.message}`,
          recovery: "Inspect and dismiss dialog before continuing.",
        };
      }
      if (opts.expectedGeneration !== undefined && tabInfo.generation !== opts.expectedGeneration) {
        return {
          dispatched: false,
          outcome: "failed_before_dispatch",
          evidenceRefs: [],
          safeError: `Document generation changed (${opts.expectedGeneration} -> ${tabInfo.generation})`,
          recovery: "Re-observe the new document before acting.",
        };
      }

      const tDom0 = performance.now();
      const domRes = await this.handle.evaluate<{
        ok: boolean;
        outcome?: AdapterPerformResult["outcome"];
        reason?: string;
        dispatched?: boolean;
        needClick?: boolean;
        cx?: number;
        cy?: number;
        acceptedValue?: unknown;
        value?: unknown;
        recordId?: string;
        version?: string | number;
      }>(buildPerformDomJs({ action, opts }), sig);
      let transportMs = performance.now() - tDom0;

      if (!domRes.ok) {
        return {
          dispatched: false,
          outcome: domRes.outcome ?? "failed_before_dispatch",
          evidenceRefs: [],
          safeError: domRes.reason ?? "Pre-action DOM guard failed",
        };
      }

      if (domRes.needClick && typeof domRes.cx === "number" && typeof domRes.cy === "number") {
        const clickT0 = performance.now();
        await this.handle.clickPoint(domRes.cx, domRes.cy, sig);
        transportMs += performance.now() - clickT0;
      }

      const postInfo = this.handle.getTabInfo();
      if (postInfo.lastDialog) {
        return {
          dispatched: true,
          outcome: "ambiguous",
          evidenceRefs: [],
          safeError: `Dialog opened during action (${postInfo.lastDialog.type}): ${postInfo.lastDialog.message}`,
          browserTimings: { sleepMs: 0, snapshotMs: 0, transportMs, appWaitMs: Math.max(0, performance.now() - t0 - transportMs) },
        };
      }

      const objectId = domRes.recordId ?? action.ref ?? action.resourceId ?? tabInfo.url ?? "page";
      return {
        dispatched: Boolean(domRes.dispatched || domRes.needClick),
        outcome: "verified",
        ...(domRes.version !== undefined ? { observedVersion: domRes.version } : {}),
        evidenceRefs: [{
          method: "browser-dom-readback",
          objectId,
          ...(domRes.version !== undefined ? { version: domRes.version } : {}),
          capturedAt: Date.now(),
          safeLink: postInfo.url,
        }],
        browserTimings: {
          sleepMs: 0,
          snapshotMs: 0,
          transportMs,
          appWaitMs: 0,
        },
      };
    });
  }

  async verify(
    predicates: Predicate[],
    deadlineMs: number,
    signal: AbortSignal,
    scope?: AdapterObserveScope,
  ): Promise<AdapterVerifyResult> {
    return this.handle.use(signal, async (sig) => {
      const waitT0 = performance.now();
      const verifyJs = buildVerifyPredicatesJs(predicates, scope);

      // Install a lightweight temporary MutationObserver wake signal in the page and clean up on exit.
      await this.handle.evaluate<void>(`(() => {
        if (window.__choruxVerifyObserver) {
          try { window.__choruxVerifyObserver.disconnect(); } catch {}
        }
        window.__choruxVerifyDirty = false;
        window.__choruxVerifyObserver = new MutationObserver(() => {
          window.__choruxVerifyDirty = true;
          if (typeof window.__choruxVerifyWake === 'function') {
            const w = window.__choruxVerifyWake;
            window.__choruxVerifyWake = null;
            w();
          }
        });
        window.__choruxVerifyObserver.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
      })()`, sig).catch(() => undefined);

      try {
        let backoffMs = 10;
        let lastRes: {
          ok: boolean;
          results: PredicateCheckResult[];
          observedVersion?: string | number;
          url?: string;
        } = { ok: false, results: [] };

        while (true) {
          sig.throwIfAborted();
          lastRes = await this.handle.evaluate<{
            ok: boolean;
            results: PredicateCheckResult[];
            observedVersion?: string | number;
            url?: string;
          }>(verifyJs, sig);

          if (lastRes.ok) {
            return {
              ok: true,
              results: lastRes.results,
              observedVersion: lastRes.observedVersion,
              evidenceRefs: [{
                method: "dom-predicate-verify",
                objectId: scope?.recordId ?? scope?.resourceKey ?? "page",
                ...(lastRes.observedVersion !== undefined ? { version: lastRes.observedVersion } : {}),
                capturedAt: Date.now(),
                safeLink: lastRes.url,
              }],
              waitForStateMs: performance.now() - waitT0,
            };
          }

          const remaining = deadlineMs - Date.now();
          if (remaining <= 0) {
            return {
              ok: false,
              results: lastRes.results,
              observedVersion: lastRes.observedVersion,
              evidenceRefs: [],
              waitForStateMs: performance.now() - waitT0,
              safeError: lastRes.results.find((r) => !r.ok)?.reason ?? "Predicate verification timed out",
            };
          }

          const sliceMs = Math.min(backoffMs, remaining);
          await this.handle.evaluate<void>(`new Promise((resolve) => {
            if (window.__choruxVerifyDirty) {
              window.__choruxVerifyDirty = false;
              resolve();
              return;
            }
            const t = setTimeout(() => { window.__choruxVerifyWake = null; resolve(); }, ${Math.max(5, Math.round(sliceMs))});
            window.__choruxVerifyWake = () => { clearTimeout(t); window.__choruxVerifyDirty = false; resolve(); };
          })`, sig).catch(() => Bun.sleep(sliceMs));
          backoffMs = Math.min(80, backoffMs * 2);
        }
      } finally {
        await this.handle.evaluate<void>(`(() => {
          if (window.__choruxVerifyObserver) {
            try { window.__choruxVerifyObserver.disconnect(); } catch {}
            window.__choruxVerifyObserver = null;
          }
          window.__choruxVerifyWake = null;
        })()`, AbortSignal.timeout(500)).catch(() => undefined);
      }
    });
  }

  async lookupReceipt(operationId: string, accountId: string, signal: AbortSignal) {
    return this.handle.use(signal, async (sig) => {
      const hit = await this.handle.evaluate<{ found: boolean; version?: number; url?: string }>(`(() => {
        const row = document.querySelector('[data-receipt-op="' + CSS.escape(${JSON.stringify(operationId)}) + '"][data-receipt-account="' + CSS.escape(${JSON.stringify(accountId)}) + '"]');
        if (!row) return { found: false };
        const rawVer = row.getAttribute('data-record-version');
        return { found: true, version: rawVer && /^\\d+$/.test(rawVer) ? Number(rawVer) : undefined, url: location.href };
      })()`, sig).catch((): { found: boolean; version?: number; url?: string } => ({ found: false }));
      if (!hit.found) return null;
      return {
        operationId,
        outcome: "verified" as const,
        adapter: this.name,
        ...(hit.version !== undefined ? { observedVersion: hit.version } : {}),
        evidenceRefs: [{
          method: "dom-receipt-lookup",
          objectId: operationId,
          ...(hit.version !== undefined ? { version: hit.version } : {}),
          capturedAt: Date.now(),
          safeLink: hit.url,
        }],
        elapsedMs: 0,
      };
    });
  }
}
