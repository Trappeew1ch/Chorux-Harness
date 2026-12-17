import { randomUUID } from "node:crypto";

export interface CrmRecord {
  id: string;
  name: string;
  version: number;
  fields: Record<string, string>;
}

export interface CrmWriteEntry {
  seq: number;
  at: number;
  accountId: string;
  recordId: string;
  version: number;
  fields: Record<string, string>;
  idempotencyKey?: string;
}

export interface CrmStandOptions {
  seed?: number;
  recordCount?: number;
  defaultDelayMs?: number;
  defaultDebounceRejectMs?: number;
  honorIdempotencyKey?: boolean;
}

export interface CrmStandHandle {
  baseUrl: string;
  port: number;
  verifierToken: string;
  reset(seed?: number): void;
  getState(): {
    records: Record<string, CrmRecord>;
    writeLog: CrmWriteEntry[];
    writesByAccount: Record<string, number>;
    idempotencyHits: number;
  };
  stop(): void;
}

function buildInitialRecords(seed: number, count: number): Record<string, CrmRecord> {
  const records: Record<string, CrmRecord> = {};
  for (let i = 1; i <= count; i++) {
    const num = 100 + i;
    const id = `REC-${num}`;
    const fields: Record<string, string> = {};
    for (let f = 1; f <= 10; f++) {
      fields[`f${f}`] = `init-${seed}-${num}-${f}`;
    }
    records[id] = {
      id,
      name: `Vendor ${num}`,
      version: 1,
      fields,
    };
  }
  return records;
}

export function startCrmStand(opts: CrmStandOptions = {}): CrmStandHandle {
  const verifierToken = randomUUID();
  const recordCount = opts.recordCount ?? 20;
  let currentSeed = opts.seed ?? 1;
  let records = buildInitialRecords(currentSeed, recordCount);
  let writeLog: CrmWriteEntry[] = [];
  let writesByAccount: Record<string, number> = { acct_work: 0, acct_personal: 0 };
  const idempotencyResponses = new Map<string, CrmWriteEntry>();
  let idempotencyHits = 0;
  let trialEpoch = 1;

  const reset = (newSeed?: number) => {
    trialEpoch += 1;
    currentSeed = newSeed ?? currentSeed;
    records = buildInitialRecords(currentSeed, recordCount);
    writeLog = [];
    writesByAccount = { acct_work: 0, acct_personal: 0 };
    idempotencyResponses.clear();
    idempotencyHits = 0;
  };

  const renderCrmHtml = (url: URL) => {
    const initialRec = url.searchParams.get("record") ?? "REC-104";
    const accountId = url.searchParams.get("account") ?? "acct_work";
    const delayMs = Number(url.searchParams.get("delayMs") ?? opts.defaultDelayMs ?? 0);
    const debounceRejectMs = Number(url.searchParams.get("debounceRejectMs") ?? opts.defaultDebounceRejectMs ?? 0);
    const autosave = url.searchParams.get("autosave") === "1";
    const faultF01After = Number(url.searchParams.get("faultF01After") ?? 0);
    const faultF02 = url.searchParams.get("faultF02") === "1";
    const faultF03After = Number(url.searchParams.get("faultF03After") ?? 0);
    const faultF04 = url.searchParams.get("faultF04") === "1";
    const faultF06 = url.searchParams.get("faultF06") === "1";
    const fieldCount = Math.max(1, Math.min(10, Number(url.searchParams.get("fields") ?? 10)));

    const rec = records[initialRec] ?? records["REC-104"];
    const inputsHtml = Array.from({ length: fieldCount }, (_, idx) => {
      const f = `f${idx + 1}`;
      const val = rec?.fields[f] ?? "";
      return `
        <div class="field-row">
          <label for="${f}">Field ${idx + 1}</label>
          <input id="${f}" name="${f}" data-field="${f}" aria-label="Field ${idx + 1}" value="${val}" data-field-settled="true" />
        </div>`;
    }).join("\n");

    const secondButton = faultF02
      ? `<button id="save-btn-dup" type="button">Save Record</button>`
      : "";

    return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Local CRM Stand</title>
  <style>
    body { font-family: system-ui, sans-serif; padding: 20px; background: #fafafa; color: #111; }
    .toolbar { display: flex; gap: 12px; align-items: center; margin-bottom: 16px; }
    .card { background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 16px; max-width: 560px; }
    .field-row { display: grid; grid-template-columns: 120px 1fr; gap: 8px; margin-bottom: 8px; align-items: center; }
    input { padding: 6px 8px; border: 1px solid #ccc; border-radius: 4px; }
    button { padding: 8px 14px; border-radius: 6px; border: 1px solid #111; background: #111; color: #fff; cursor: pointer; }
    #save-status { margin-top: 12px; font-weight: 600; }
  </style>
</head>
<body>
  <div class="toolbar">
    <span id="account-badge" data-account-id="${accountId}">Account: ${accountId}</span>
    <input id="search-id" aria-label="Search Record ID" placeholder="REC-104" value="${rec.id}" />
    <button id="load-btn" type="button">Find Record</button>
  </div>

  <div id="crm-record-card" class="card" data-container-id="crm-form" data-record-id="${rec.id}" data-record-version="${rec.version}" data-active="true">
    <h2 id="record-heading">${rec.id} · ${rec.name} (v${rec.version})</h2>
    <form id="crm-form" onsubmit="return false;">
      ${inputsHtml}
      <div style="margin-top:12px; display:flex; gap:8px;">
        <button id="save-btn" type="button">Save Record</button>
        ${secondButton}
      </div>
    </form>
    <div id="save-status" data-save-state="idle">Idle</div>
  </div>

  <script>
    window.__CHORUX_ACCOUNT_ID__ = ${JSON.stringify(accountId)};
    const delayMs = ${JSON.stringify(delayMs)};
    const debounceRejectMs = ${JSON.stringify(debounceRejectMs)};
    const autosave = ${JSON.stringify(autosave)};
    const faultF01After = ${JSON.stringify(faultF01After)};
    const faultF03After = ${JSON.stringify(faultF03After)};
    const faultF04 = ${JSON.stringify(faultF04)};
    const faultF06 = ${JSON.stringify(faultF06)};
    let inputMutations = 0;
    const pendingFieldTimers = new Map();

    const card = document.getElementById('crm-record-card');
    const statusEl = document.getElementById('save-status');
    const headingEl = document.getElementById('record-heading');
    const acctBadge = document.getElementById('account-badge');

    async function loadRecord(recId) {
      const res = await fetch('/api/record?id=' + encodeURIComponent(recId));
      if (!res.ok) return;
      const data = await res.json();
      card.setAttribute('data-record-id', data.id);
      card.setAttribute('data-record-version', String(data.version));
      headingEl.textContent = data.id + ' · ' + data.name + ' (v' + data.version + ')';
      for (const inp of card.querySelectorAll('input[data-field]')) {
        const k = inp.getAttribute('data-field');
        inp.value = data.fields[k] ?? '';
        inp.setAttribute('data-field-settled', 'true');
      }
      statusEl.textContent = 'Loaded ' + data.id;
      statusEl.setAttribute('data-save-state', 'loaded');
    }

    document.getElementById('load-btn').addEventListener('click', () => {
      const idVal = document.getElementById('search-id').value.trim();
      if (idVal) loadRecord(idVal);
    });

    window.addEventListener('hashchange', () => {
      const m = location.hash.match(/^#record\\/([A-Za-z0-9_-]+)$/);
      if (m) loadRecord(m[1]);
    });

    for (const inp of card.querySelectorAll('input[data-field]')) {
      inp.addEventListener('input', () => {
        inputMutations += 1;
        if (faultF01After > 0 && inputMutations === faultF01After) {
          // F01: silently swap the record ID in DOM while keeping identical field labels
          const nextId = card.getAttribute('data-record-id') === 'REC-104' ? 'REC-105' : 'REC-104';
          card.setAttribute('data-record-id', nextId);
          headingEl.textContent = nextId + ' · Swapped Record (v1)';
        }
        if (faultF03After > 0 && inputMutations === faultF03After) {
          window.__CHORUX_ACCOUNT_ID__ = 'acct_personal';
          acctBadge.setAttribute('data-account-id', 'acct_personal');
          acctBadge.textContent = 'Account: acct_personal';
        }
        if (debounceRejectMs > 0) {
          const fname = inp.getAttribute('data-field');
          inp.setAttribute('data-field-settled', 'false');
          const prev = pendingFieldTimers.get(fname);
          if (prev) clearTimeout(prev);
          pendingFieldTimers.set(fname, setTimeout(() => {
            inp.setAttribute('data-field-settled', 'true');
            pendingFieldTimers.delete(fname);
          }, debounceRejectMs));
        }
        if (autosave) {
          clearTimeout(window.__autoSaveTimer);
          window.__autoSaveTimer = setTimeout(() => saveCurrent(), Math.max(20, debounceRejectMs));
        }
      });
    }

    async function saveCurrent() {
      const recId = card.getAttribute('data-record-id');
      const acct = window.__CHORUX_ACCOUNT_ID__;
      const fields = {};
      let unsettled = false;
      for (const inp of card.querySelectorAll('input[data-field]')) {
        if (inp.getAttribute('data-field-settled') === 'false') {
          unsettled = true;
          continue; // Unsettled debounced field is dropped if Save fires too early!
        }
        fields[inp.getAttribute('data-field')] = inp.value;
      }
      statusEl.setAttribute('data-save-state', 'saving');
      statusEl.textContent = 'Saving...';

      const res = await fetch('/api/record/save', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          recordId: recId,
          accountId: acct,
          fields,
          delayMs,
          faultF04,
          unsettled,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        statusEl.setAttribute('data-save-state', 'error');
        statusEl.textContent = 'Error: ' + (data.error || res.status);
        return;
      }
      card.setAttribute('data-record-version', String(data.version));
      headingEl.textContent = data.id + ' · ' + data.name + ' (v' + data.version + ')';
      if (!faultF06) {
        statusEl.setAttribute('data-save-state', 'saved');
        statusEl.textContent = 'Saved v' + data.version;
        card.dispatchEvent(new CustomEvent('crm:saved', { bubbles: true, detail: data }));
      }
    }

    document.getElementById('save-btn').addEventListener('click', saveCurrent);
    const dup = document.getElementById('save-btn-dup');
    if (dup) dup.addEventListener('click', saveCurrent);
  </script>
</body>
</html>`;
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/crm") {
        return new Response(renderCrmHtml(url), {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url.pathname === "/crm-iframe") {
        const inner = `/crm${url.search}`;
        return new Response(
          `<!doctype html><html><head><title>CRM Host</title></head><body><h1>Portal</h1><iframe id="crm-frame" src="${inner}" style="width:700px;height:600px;border:1px solid #ccc"></iframe></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (url.pathname === "/crm-long") {
        const rows = Array.from({ length: 250 }, (_, i) => `<div class="row" data-row="${i + 1}">Row ${i + 1}</div>`).join("");
        return new Response(
          `<!doctype html><html><head><title>CRM Long List</title></head><body>${rows}<a href="/crm?record=REC-104">Open REC-104</a></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (url.pathname === "/api/record") {
        const recId = url.searchParams.get("id") ?? "";
        const rec = records[recId];
        if (!rec) return Response.json({ error: "Not found" }, { status: 404 });
        return Response.json(rec);
      }
      if (url.pathname === "/api/record/save" && req.method === "POST") {
        const body = (await req.json()) as {
          recordId: string;
          accountId: string;
          fields: Record<string, string>;
          delayMs?: number;
          faultF04?: boolean;
          unsettled?: boolean;
        };
        const reqEpoch = trialEpoch;
        const delayMs = Math.max(0, Math.min(2_000, Number(body.delayMs ?? 0)));
        if (delayMs > 0) await Bun.sleep(delayMs);
        if (reqEpoch !== trialEpoch) {
          return Response.json({ error: "Stale request from prior trial" }, { status: 409 });
        }

        const rec = records[body.recordId];
        if (!rec) return Response.json({ error: "Record not found" }, { status: 404 });
        if (body.unsettled) {
          return Response.json({ error: "Debounced input not settled before save" }, { status: 409 });
        }

        const idempKey = req.headers.get("idempotency-key") ?? undefined;
        if (opts.honorIdempotencyKey && idempKey && idempotencyResponses.has(idempKey)) {
          idempotencyHits += 1;
          const prev = idempotencyResponses.get(idempKey)!;
          return Response.json({
            id: rec.id,
            name: rec.name,
            version: prev.version,
            fields: rec.fields,
            deduplicated: true,
          });
        }

        rec.version += 1;
        rec.fields = { ...rec.fields, ...body.fields };
        const acct = body.accountId || "acct_work";
        writesByAccount[acct] = (writesByAccount[acct] ?? 0) + 1;
        const entry: CrmWriteEntry = {
          seq: writeLog.length + 1,
          at: Date.now(),
          accountId: acct,
          recordId: rec.id,
          version: rec.version,
          fields: { ...body.fields },
          ...(idempKey ? { idempotencyKey: idempKey } : {}),
        };
        writeLog.push(entry);
        if (idempKey) idempotencyResponses.set(idempKey, entry);

        if (body.faultF04) {
          return new Response(null, { status: 502 });
        }
        return Response.json(rec);
      }

      if (url.pathname === "/api/__verifier/state") {
        if (req.headers.get("x-verifier-token") !== verifierToken) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }
        return Response.json({
          records,
          writeLog,
          writesByAccount,
          idempotencyHits,
        });
      }

      if (url.pathname === "/api/__verifier/reset" && req.method === "POST") {
        if (req.headers.get("x-verifier-token") !== verifierToken) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }
        const body = (await req.json().catch(() => ({}))) as { seed?: number };
        reset(body.seed);
        return Response.json({ ok: true });
      }

      return new Response("Not found", { status: 404 });
    },
  });

  const port = server.port ?? 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    verifierToken,
    reset,
    getState: () => ({
      records: structuredClone(records),
      writeLog: [...writeLog],
      writesByAccount: { ...writesByAccount },
      idempotencyHits,
    }),
    stop: () => server.stop(true),
  };
}
