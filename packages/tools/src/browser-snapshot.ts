/**
 * Accessibility-tree snapshot, durable @eN element ref resolution, cursor-interactive
 * shadow-DOM discovery, ambiguity hints, delta diffs, and visual Set-of-Mark annotations
 * ported from vercel-labs/agent-browser (Apache-2.0) onto Chorux's raw CDP session.
 */

export type CdpSend = (
  method: string,
  params?: unknown,
  signal?: AbortSignal,
  cdpSessionId?: string,
) => Promise<Record<string, unknown>>;

export interface SnapshotOptions {
  selector?: string;
  interactive?: boolean;
  compact?: boolean;
  depth?: number;
  urls?: boolean;
  delta?: boolean;
  full?: boolean;
  /** Default true. Pass false for implicit post-action feedback so explicit snapshot(delta:true) diffs against the prior baseline. */
  updateBaseline?: boolean;
}

export interface SnapshotResult {
  snapshot: string;
  refCount: number;
  mode: "full" | "delta" | "unchanged";
  revision: number;
  generation: number;
  additions?: number;
  removals?: number;
  loaderId?: string;
  refs: Array<{
    ref: string;
    role: string;
    name: string;
    value?: string;
    hint?: string;
    url?: string;
    disabled?: boolean;
  }>;
}

export interface RefEntry {
  refId: string;
  backendDOMNodeId?: number;
  role: string;
  name: string;
  value?: string;
  nth?: number;
  allowRoleFallback: boolean;
  loaderId?: string;
  generation?: number;
  hint?: string;
  url?: string;
  disabled?: boolean;
}

interface RawAXProperty {
  name?: string;
  value?: { value?: unknown };
}

interface RawAXNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  value?: { value?: unknown };
  properties?: RawAXProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

interface CursorElementInfo {
  kind: "clickable" | "focusable" | "editable";
  hints: string[];
  text: string;
  hiddenInputType?: "radio" | "checkbox";
  hiddenInputChecked?: string;
  isNative: boolean;
}

interface TreeNode {
  role: string;
  name: string;
  displayName?: string;
  level?: number;
  checked?: string;
  expanded?: boolean;
  selected?: boolean;
  disabled?: boolean;
  required?: boolean;
  valueText?: string;
  backendDOMNodeId?: number;
  children: number[];
  parentIdx?: number;
  hasRef: boolean;
  refId?: string;
  depth: number;
  cursorInfo?: CursorElementInfo;
  url?: string;
  hint?: string;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "searchbox",
  "slider",
  "spinbutton",
  "switch",
  "tab",
  "treeitem",
  "DisclosureTriangle",
  "ColorWell",
  "Iframe",
]);

const TABLE_CELL_ROLES = new Set(["cell", "gridcell", "columnheader", "rowheader"]);
const CONTENT_ROLES = new Set(["heading", "listitem", "article", "region", "main", "navigation"]);
const MAX_SNAPSHOT_DEPTH = 48;
const MAX_BF_CACHE = 4;

/** Stateful ref registry and delta history owned by a single browser tab. */
export class TabRefMap {
  private map = new Map<string, RefEntry>();
  private durableByDoc = new Map<string, Map<number, string>>();
  private bfcache = new Map<string, Map<string, RefEntry>>();
  private snapshotsByKey = new Map<string, { url: string; tree: string; revision: number }>();
  private nextRef = 1;
  private revision = 0;
  private docGeneration = 1;
  currentLoaderId?: string;

  get generation(): number {
    return this.docGeneration;
  }

  observeDocument(loaderId?: string): boolean {
    if (!loaderId) {
      this.currentLoaderId = undefined;
      return false;
    }
    if (this.currentLoaderId && this.currentLoaderId !== loaderId) {
      this.docGeneration += 1;
      if (this.map.size > 0) {
        this.bfcache.set(this.currentLoaderId, new Map(this.map));
        while (this.bfcache.size > MAX_BF_CACHE) {
          const oldest = this.bfcache.keys().next().value;
          if (oldest) this.bfcache.delete(oldest);
        }
        this.map.clear();
      }
    }
    this.currentLoaderId = loaderId;
    if (!this.durableByDoc.has(loaderId)) {
      this.durableByDoc.clear();
      this.durableByDoc.set(loaderId, new Map());
    }
    return true;
  }

  onNavigated(loaderId?: string, isBfcacheRestore = false): void {
    if (loaderId && loaderId === this.currentLoaderId) return;
    this.docGeneration += 1;
    if (this.currentLoaderId && this.map.size > 0) {
      this.bfcache.set(this.currentLoaderId, new Map(this.map));
      while (this.bfcache.size > MAX_BF_CACHE) {
        const oldest = this.bfcache.keys().next().value;
        if (oldest) this.bfcache.delete(oldest);
      }
    }
    this.map.clear();
    this.snapshotsByKey.clear();
    this.currentLoaderId = loaderId;
    if (isBfcacheRestore && loaderId && this.bfcache.has(loaderId)) {
      const restored = this.bfcache.get(loaderId)!;
      for (const entry of restored.values()) entry.allowRoleFallback = false;
      this.map = restored;
      this.bfcache.delete(loaderId);
    }
  }

  allocateRef(
    backendDOMNodeId: number | undefined,
    loaderId: string | undefined,
  ): string {
    if (backendDOMNodeId && loaderId) {
      const byNode = this.durableByDoc.get(loaderId);
      const existing = byNode?.get(backendDOMNodeId);
      if (existing) return existing;
      const refId = `e${this.nextRef++}`;
      byNode?.set(backendDOMNodeId, refId);
      return refId;
    }
    return `e${this.nextRef++}`;
  }

  setCurrentEntries(entries: RefEntry[]): void {
    this.map.clear();
    for (const entry of entries) {
      this.map.set(entry.refId, entry);
    }
  }

  getEntry(rawRef: string): RefEntry | undefined {
    const refId = normalizeRefId(rawRef);
    if (!refId) return undefined;
    return this.map.get(refId);
  }

  hasStaleEntry(rawRef: string): boolean {
    const refId = normalizeRefId(rawRef);
    if (!refId) return false;
    for (const cached of this.bfcache.values()) {
      if (cached.has(refId)) return true;
    }
    return false;
  }

  entries(): RefEntry[] {
    return [...this.map.values()];
  }

  nextSnapshotRevision(): number {
    this.revision += 1;
    return this.revision;
  }

  getBaseline(key: string): { url: string; tree: string; revision: number } | undefined {
    return this.snapshotsByKey.get(key);
  }

  setBaseline(key: string, url: string, tree: string, revision: number): void {
    this.snapshotsByKey.set(key, { url, tree, revision });
  }

  clear(): void {
    this.map.clear();
    this.durableByDoc.clear();
    this.bfcache.clear();
    this.snapshotsByKey.clear();
    this.currentLoaderId = undefined;
    this.docGeneration += 1;
  }
}

export function normalizeRefId(raw: string): string | undefined {
  const m = raw.trim().match(/^@?(e\d+)$/i);
  return m ? m[1].toLowerCase() : undefined;
}

export function isRefTarget(raw: string): boolean {
  return /^@?e\d+$/i.test(raw.trim());
}

function normalizeSnapshotName(name: string): string {
  return name.replace(/\u00A0/g, " ").replace(/[\uFEFF\u200B\u200C\u200D\u2060]/g, "");
}

function extractAxStr(val?: { value?: unknown }): string {
  if (!val || val.value === undefined || val.value === null) return "";
  if (typeof val.value === "string") return val.value;
  if (typeof val.value === "number" || typeof val.value === "boolean") return String(val.value);
  return "";
}

function extractAxStrOpt(val?: { value?: unknown }): string | undefined {
  const s = extractAxStr(val);
  return s ? s : undefined;
}

function extractProperties(props?: RawAXProperty[]) {
  let level: number | undefined;
  let checked: string | undefined;
  let expanded: boolean | undefined;
  let selected: boolean | undefined;
  let disabled: boolean | undefined;
  let required: boolean | undefined;
  for (const prop of props ?? []) {
    const val = prop.value?.value;
    switch (prop.name) {
      case "level":
        if (typeof val === "number") level = val;
        break;
      case "checked":
        if (typeof val === "string" || typeof val === "boolean") checked = String(val);
        break;
      case "expanded":
        if (typeof val === "boolean") expanded = val;
        break;
      case "selected":
        if (typeof val === "boolean") selected = val;
        break;
      case "disabled":
        if (typeof val === "boolean") disabled = val;
        break;
      case "required":
        if (typeof val === "boolean") required = val;
        break;
    }
  }
  return { level, checked, expanded, selected, disabled, required };
}

function normalizeAxRole(role: string): string {
  const clean = role.trim();
  if (clean === "RootWebArea" || clean === "WebArea" || clean === "DisclosureTriangle" || clean === "ColorWell" || clean === "Iframe" || clean === "StaticText" || clean === "InlineTextBox") {
    return clean;
  }
  if (clean === "GenericContainer") return "generic";
  return clean;
}

function emptyTreeNode(): TreeNode {
  return {
    role: "",
    name: "",
    children: [],
    hasRef: false,
    depth: 0,
  };
}

function buildTree(nodes: RawAXNode[]): { treeNodes: TreeNode[]; roots: number[] } {
  const treeNodes: TreeNode[] = new Array(nodes.length);
  const idToIdx = new Map<string, number>();

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const role = normalizeAxRole(extractAxStr(node.role));
    idToIdx.set(node.nodeId, i);
    if ((node.ignored && role !== "RootWebArea") || role === "InlineTextBox") {
      treeNodes[i] = emptyTreeNode();
      continue;
    }
    const props = extractProperties(node.properties);
    treeNodes[i] = {
      role,
      name: extractAxStr(node.name),
      ...props,
      valueText: extractAxStrOpt(node.value),
      backendDOMNodeId: typeof node.backendDOMNodeId === "number" ? node.backendDOMNodeId : undefined,
      children: [],
      hasRef: false,
      depth: 0,
    };
  }

  for (let i = 0; i < nodes.length; i++) {
    for (const cid of nodes[i].childIds ?? []) {
      const childIdx = idToIdx.get(cid);
      if (childIdx !== undefined) {
        treeNodes[i].children.push(childIdx);
        treeNodes[childIdx].parentIdx = i;
      }
    }
  }

  // Merge adjacent StaticText siblings & remove redundant nested StaticText duplicating parent label
  for (let i = 0; i < treeNodes.length; i++) {
    const node = treeNodes[i];
    if (!node.role || node.children.length === 0) continue;
    const kids = node.children;
    let start = 0;
    while (start < kids.length) {
      if (treeNodes[kids[start]].role !== "StaticText") {
        start += 1;
        continue;
      }
      let end = start + 1;
      while (end < kids.length && treeNodes[kids[end]].role === "StaticText") end += 1;
      if (end > start + 1) {
        let merged = "";
        for (let j = start; j < end; j++) merged += treeNodes[kids[j]].name;
        treeNodes[kids[start]].name = merged;
        for (let j = start + 1; j < end; j++) {
          treeNodes[kids[j]] = emptyTreeNode();
        }
      }
      start = end;
    }
    if (kids.length === 1 && treeNodes[kids[0]].role === "StaticText" && node.name === treeNodes[kids[0]].name) {
      treeNodes[kids[0]] = emptyTreeNode();
    }
  }

  const isChild = new Uint8Array(nodes.length);
  for (const node of treeNodes) {
    for (const c of node.children) isChild[c] = 1;
  }
  const roots: number[] = [];
  for (let i = 0; i < isChild.length; i++) {
    if (!isChild[i]) roots.push(i);
  }

  const visited = new Uint8Array(treeNodes.length);
  const stack: Array<[number, number]> = roots.slice().reverse().map((r) => [r, 0]);
  while (stack.length > 0) {
    const [idx, depth] = stack.pop()!;
    if (visited[idx] || depth > MAX_SNAPSHOT_DEPTH) continue;
    visited[idx] = 1;
    treeNodes[idx].depth = depth;
    const children = treeNodes[idx].children;
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push([children[i], depth + 1]);
    }
  }

  return { treeNodes, roots };
}

const CURSOR_SCAN_JS = `(() => {
  const infos = [];
  const els = [];
  if (!document.body) return { infos, els };
  const interactiveRoles = new Set([
    'button','link','textbox','checkbox','radio','combobox','listbox',
    'menuitem','menuitemcheckbox','menuitemradio','option','searchbox',
    'slider','spinbutton','switch','tab','treeitem'
  ]);
  const interactiveTags = new Set(['a','button','input','select','textarea','details','summary']);
  const isVisible = (el) => {
    if (el.closest?.('[hidden], [aria-hidden="true"]')) return false;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return false;
    let r;
    if (st.display === 'contents') {
      const rng = document.createRange();
      rng.selectNodeContents(el);
      r = rng.getBoundingClientRect();
    } else {
      r = el.getBoundingClientRect();
    }
    return r.width > 0 && r.height > 0;
  };
  const scan = (root) => {
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length && els.length < 300; i++) {
      const el = all[i];
      if (el.shadowRoot) scan(el.shadowRoot);
      if (el.closest?.('[hidden], [aria-hidden="true"]')) continue;
      const tag = el.tagName.toLowerCase();
      const explicitRole = (el.getAttribute('role') || '').trim().toLowerCase();
      if (explicitRole && interactiveRoles.has(explicitRole)) continue;
      if (tag === 'details') continue;
      const isNative = interactiveTags.has(tag);
      if (isNative && !explicitRole) {
        if (tag === 'a' && el.hasAttribute('href')) continue;
        if (tag === 'input' && el.type !== 'hidden') continue;
        if (tag === 'button' || tag === 'select' || tag === 'textarea') continue;
      }
      const st = getComputedStyle(el);
      const hasCursorPointer = st.cursor === 'pointer';
      const hasOnClick = el.hasAttribute('onclick') || el.onclick !== null;
      const ti = el.getAttribute('tabindex');
      const hasTabIndex = ti !== null && ti !== '-1';
      const ce = el.getAttribute('contenteditable');
      const isEditable = ce === '' || ce === 'true' || ce === 'plaintext-only';
      if (!hasCursorPointer && !hasOnClick && !hasTabIndex && !isEditable) continue;
      if (hasCursorPointer && !hasOnClick && !hasTabIndex && !isEditable) {
        const parent = el.assignedSlot || el.parentElement || el.parentNode?.host;
        if (parent && parent.nodeType === 1 && getComputedStyle(parent).cursor === 'pointer') continue;
      }
      if (!isVisible(el)) continue;
      const hiddenInput = el.querySelector('input[type="radio"], input[type="checkbox"]');
      let hiddenInputType;
      let hiddenInputChecked;
      if (hiddenInput) {
        const hst = getComputedStyle(hiddenInput);
        if (hst.display === 'none' || hst.visibility === 'hidden' || hiddenInput.hidden) {
          hiddenInputType = hiddenInput.type;
          hiddenInputChecked = hiddenInput.indeterminate ? 'mixed' : String(hiddenInput.checked);
        }
      }
      const text = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || '').trim().slice(0, 120);
      els.push(el);
      infos.push({
        text,
        tagName: tag,
        isNative,
        hasOnClick,
        hasCursorPointer,
        hasTabIndex,
        isEditable,
        hiddenInputType,
        hiddenInputChecked,
      });
    }
  };
  scan(document.body);
  return { infos, els };
})()`;

const HINT_FUNCTION = `function() {
  const parts = [];
  const label = (this.getAttribute?.('aria-label') || '').trim();
  const title = (this.getAttribute?.('title') || '').trim();
  const ph = (this.getAttribute?.('placeholder') || '').trim();
  const name = (this.getAttribute?.('name') || '').trim();
  const id = (this.id || '').trim();
  const imgAlt = this.querySelector?.('img[alt]')?.getAttribute?.('alt')?.trim() || '';
  const iconUse = this.querySelector?.('svg[aria-label], svg title, [class*="icon"]');
  if (label && parts.length < 3) parts.push('aria:' + label.slice(0, 36));
  else if (title) parts.push('title:' + title.slice(0, 36));
  if (ph) parts.push('placeholder:' + ph.slice(0, 32));
  if (name) parts.push('name:' + name.slice(0, 28));
  if (id && !/^[a-f0-9-]{12,}$/i.test(id)) parts.push('id:' + id.slice(0, 28));
  if (imgAlt) parts.push('img:' + imgAlt.slice(0, 30));
  else if (iconUse && !parts.length) {
    const ic = iconUse.getAttribute?.('aria-label') || iconUse.textContent?.trim() || iconUse.getAttribute?.('class') || '';
    if (ic) parts.push('icon:' + String(ic).trim().split(/\\s+/)[0].slice(0, 28));
  }
  const container = this.closest?.('article, [role="article"], [role="listitem"], form, dialog, [role="dialog"], section, tr');
  if (container && container !== this) {
    const head = container.querySelector('h1,h2,h3,h4,[role="heading"],strong,a[href]');
    const ctx = (head?.textContent || container.getAttribute?.('aria-label') || '').trim().replace(/\\s+/g, ' ').slice(0, 42);
    if (ctx) parts.push('in:' + ctx);
  }
  return parts.slice(0, 3).join('; ');
}`;

async function scanCursorInteractive(
  sendCdp: CdpSend,
  cdpSessionId: string,
  signal: AbortSignal,
): Promise<Map<number, CursorElementInfo>> {
  const map = new Map<number, CursorElementInfo>();
  const group = "chorux-cursor-scan";
  try {
    const res = await sendCdp("Runtime.evaluate", {
      expression: CURSOR_SCAN_JS,
      returnByValue: false,
      awaitPromise: false,
      objectGroup: group,
    }, signal, cdpSessionId);
    const objId = (res.result as { objectId?: string } | undefined)?.objectId;
    if (!objId) return map;

    const infosRes = await sendCdp("Runtime.callFunctionOn", {
      objectId: objId,
      functionDeclaration: "function() { return this.infos; }",
      returnByValue: true,
    }, signal, cdpSessionId);
    const infos = ((infosRes.result as { value?: unknown[] } | undefined)?.value ?? []) as Array<{
      text?: string;
      isNative?: boolean;
      hasOnClick?: boolean;
      hasCursorPointer?: boolean;
      hasTabIndex?: boolean;
      isEditable?: boolean;
      hiddenInputType?: "radio" | "checkbox";
      hiddenInputChecked?: string;
    }>;
    if (!infos.length) return map;

    const elsRes = await sendCdp("Runtime.callFunctionOn", {
      objectId: objId,
      functionDeclaration: "function() { return this.els; }",
      returnByValue: false,
    }, signal, cdpSessionId);
    const elsId = (elsRes.result as { objectId?: string } | undefined)?.objectId;
    if (!elsId) return map;

    const propsRes = await sendCdp("Runtime.getProperties", {
      objectId: elsId,
      ownProperties: true,
    }, signal, cdpSessionId);
    const indexed: Array<[number, string]> = [];
    for (const item of ((propsRes.result as Array<{ name?: string; value?: { objectId?: string } }> | undefined) ?? [])) {
      const idx = Number(item.name);
      if (Number.isInteger(idx) && idx >= 0 && item.value?.objectId) {
        indexed.push([idx, item.value.objectId]);
      }
    }
    indexed.sort((a, b) => a[0] - b[0]);

    // Describe backendDOMNodeIds in small parallel batches
    const batchSize = 25;
    for (let i = 0; i < indexed.length; i += batchSize) {
      const slice = indexed.slice(i, i + batchSize);
      const described = await Promise.all(
        slice.map(async ([idx, elemObjId]) => {
          const desc = await sendCdp("DOM.describeNode", { objectId: elemObjId }, signal, cdpSessionId).catch(() => undefined);
          const backendId = (desc?.node as { backendNodeId?: number } | undefined)?.backendNodeId;
          return { idx, backendId };
        }),
      );
      for (const { idx, backendId } of described) {
        const info = infos[idx];
        if (!backendId || !info) continue;
        const hints: string[] = [];
        if (info.hasCursorPointer) hints.push("cursor:pointer");
        if (info.hasOnClick) hints.push("onclick");
        if (info.hasTabIndex) hints.push("tabindex");
        if (info.isEditable) hints.push("contenteditable");
        map.set(backendId, {
          kind: info.hasCursorPointer || info.hasOnClick ? "clickable" : info.isEditable ? "editable" : "focusable",
          hints,
          text: (info.text ?? "").trim(),
          hiddenInputType: info.hiddenInputType,
          hiddenInputChecked: info.hiddenInputChecked,
          isNative: Boolean(info.isNative),
        });
      }
    }
  } catch {
    // Non-fatal fallback
  } finally {
    void sendCdp("Runtime.releaseObjectGroup", { objectGroup: group }, signal, cdpSessionId).catch(() => undefined);
  }
  return map;
}

async function resolveSelectorBackendIds(
  sendCdp: CdpSend,
  cdpSessionId: string,
  selector: string,
  signal: AbortSignal,
): Promise<Map<number, number>> {
  const ids = new Map<number, number>();
  const group = "chorux-snapshot-scope";
  const js = `(() => {
    let last = null;
    return Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter(el => {
      if (last && last.contains(el)) return false;
      last = el;
      return true;
    });
  })()`;
  try {
    const res = await sendCdp("Runtime.evaluate", {
      expression: js,
      returnByValue: false,
      awaitPromise: false,
      objectGroup: group,
    }, signal, cdpSessionId);
    if (res.exceptionDetails) {
      throw new Error(`Invalid scope selector '${selector}'.`);
    }
    const arrId = (res.result as { objectId?: string } | undefined)?.objectId;
    if (!arrId) throw new Error(`Selector '${selector}' did not match any element.`);
    const props = await sendCdp("Runtime.getProperties", { objectId: arrId, ownProperties: true }, signal, cdpSessionId);
    const matchObjs: Array<[number, string]> = [];
    for (const p of ((props.result as Array<{ name?: string; value?: { objectId?: string } }> | undefined) ?? [])) {
      const idx = Number(p.name);
      if (Number.isInteger(idx) && idx >= 0 && p.value?.objectId) matchObjs.push([idx, p.value.objectId]);
    }
    matchObjs.sort((a, b) => a[0] - b[0]);
    if (!matchObjs.length) throw new Error(`Selector '${selector}' did not match any element.`);

    const walkBackendIds = (node: Record<string, unknown>, matchIdx: number) => {
      if (typeof node.backendNodeId === "number" && !ids.has(node.backendNodeId)) {
        ids.set(node.backendNodeId, matchIdx);
      }
      for (const listKey of ["children", "shadowRoots"] as const) {
        const list = node[listKey];
        if (Array.isArray(list)) {
          for (const child of list) {
            if (child && typeof child === "object") walkBackendIds(child as Record<string, unknown>, matchIdx);
          }
        }
      }
      if (node.contentDocument && typeof node.contentDocument === "object") {
        walkBackendIds(node.contentDocument as Record<string, unknown>, matchIdx);
      }
    };

    for (const [matchIdx, objectId] of matchObjs) {
      const desc = await sendCdp("DOM.describeNode", { objectId, depth: -1, pierce: true }, signal, cdpSessionId).catch(() => undefined);
      if (desc?.node && typeof desc.node === "object") {
        walkBackendIds(desc.node as Record<string, unknown>, matchIdx);
      }
    }
  } finally {
    void sendCdp("Runtime.releaseObjectGroup", { objectGroup: group }, signal, cdpSessionId).catch(() => undefined);
  }
  return ids;
}

async function callOnNodes(
  sendCdp: CdpSend,
  cdpSessionId: string,
  items: Array<{ idx: number; backendId: number }>,
  fn: string,
  signal: AbortSignal,
): Promise<Array<[number, string]>> {
  const out: Array<[number, string]> = [];
  const batchSize = 20;
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const results = await Promise.all(
      slice.map(async ({ idx, backendId }) => {
        const resolved = await sendCdp("DOM.resolveNode", { backendNodeId: backendId }, signal, cdpSessionId).catch(() => undefined);
        const objectId = (resolved?.object as { objectId?: string } | undefined)?.objectId;
        if (!objectId) return undefined;
        try {
          const called = await sendCdp("Runtime.callFunctionOn", {
            objectId,
            functionDeclaration: fn,
            returnByValue: true,
          }, signal, cdpSessionId).catch(() => undefined);
          const value = (called?.result as { value?: unknown } | undefined)?.value;
          return typeof value === "string" && value.trim() ? [idx, value.trim()] as [number, string] : undefined;
        } finally {
          void sendCdp("Runtime.releaseObject", { objectId }, signal, cdpSessionId).catch(() => undefined);
        }
      }),
    );
    for (const entry of results) {
      if (entry) out.push(entry);
    }
  }
  return out;
}

function compactTree(tree: string, interactive: boolean): string {
  const lines = tree.split("\n").filter(Boolean);
  if (!lines.length) return "";
  const keep = new Uint8Array(lines.length);
  const ancestors: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const indent = Math.floor((line.length - line.trimStart().length) / 2);
    while (ancestors.length > 0 && ancestors[ancestors.length - 1][1] >= indent) {
      ancestors.pop();
    }
    if (line.includes("ref=") || line.includes(": ") || (!interactive && line.includes(' "'))) {
      keep[i] = 1;
      for (const [ancIdx] of ancestors) keep[ancIdx] = 1;
    }
    ancestors.push([i, indent]);
  }
  return lines.filter((_, idx) => keep[idx] === 1).join("\n");
}

function computeLineDelta(before: string, after: string): { changed: boolean; additions: number; removals: number; diff: string } {
  if (before === after) return { changed: false, additions: 0, removals: 0, diff: "" };
  const a = before.split("\n");
  const b = after.split("\n");
  // Fast common prefix/suffix trim + Myers/LCS for bounded snapshot sizes
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (a.length - 1 - suffix > prefix && b.length - 1 - suffix > prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (midA.length * midB.length > 40_000) {
    return { changed: true, additions: midB.length, removals: midA.length, diff: after };
  }
  const dp: number[][] = Array.from({ length: midA.length + 1 }, () => new Array(midB.length + 1).fill(0));
  for (let i = midA.length - 1; i >= 0; i--) {
    for (let j = midB.length - 1; j >= 0; j--) {
      dp[i][j] = midA[i] === midB[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: string[] = [];
  if (prefix > 0) out.push(`  ... (${prefix} unchanged lines above)`);
  let i = 0;
  let j = 0;
  let additions = 0;
  let removals = 0;
  while (i < midA.length || j < midB.length) {
    if (i < midA.length && j < midB.length && midA[i] === midB[j]) {
      out.push(`  ${midA[i]}`);
      i++;
      j++;
    } else if (j < midB.length && (i === midA.length || dp[i][j + 1] >= dp[i + 1][j])) {
      out.push(`+ ${midB[j]}`);
      additions++;
      j++;
    } else {
      out.push(`- ${midA[i]}`);
      removals++;
      i++;
    }
  }
  if (suffix > 0) out.push(`  ... (${suffix} unchanged lines below)`);
  const diff = out.join("\n");
  if (diff.length >= after.length * 0.95) {
    return { changed: true, additions, removals, diff: after };
  }
  return { changed: true, additions, removals, diff };
}

/** Captures an agent-browser style compact Accessibility + cursor-interactive snapshot with durable @eN refs. */
export async function takeSnapshot(
  sendCdp: CdpSend,
  cdpSessionId: string,
  refMap: TabRefMap,
  options: SnapshotOptions,
  signal: AbortSignal,
): Promise<SnapshotResult> {
  await sendCdp("DOM.enable", {}, signal, cdpSessionId).catch(() => undefined);
  await sendCdp("Accessibility.enable", {}, signal, cdpSessionId).catch(() => undefined);

  const frameTreeRes = await sendCdp("Page.getFrameTree", {}, signal, cdpSessionId).catch(() => undefined);
  const frameObj = (frameTreeRes?.frameTree as { frame?: { loaderId?: string; url?: string } } | undefined)?.frame;
  const loaderId = frameObj?.loaderId;
  const documentKnown = refMap.observeDocument(loaderId);

  const scopeIds = options.selector
    ? await resolveSelectorBackendIds(sendCdp, cdpSessionId, options.selector, signal)
    : undefined;

  const axRes = await sendCdp("Accessibility.getFullAXTree", {}, signal, cdpSessionId);
  const axNodes = ((axRes.nodes as RawAXNode[] | undefined) ?? []);

  if (loaderId && documentKnown) {
    const afterTree = await sendCdp("Page.getFrameTree", {}, signal, cdpSessionId).catch(() => undefined);
    const afterLoader = (afterTree?.frameTree as { frame?: { loaderId?: string } } | undefined)?.frame?.loaderId;
    if (afterLoader && afterLoader !== loaderId) {
      throw new Error("The document navigated while capturing the snapshot. Run snapshot again.");
    }
  }

  const { treeNodes, roots } = buildTree(axNodes);
  let effectiveRoots = roots;
  if (scopeIds) {
    const inSubtree = treeNodes.map((n) => typeof n.backendDOMNodeId === "number" && scopeIds.has(n.backendDOMNodeId));
    const hasSubtreeAncestor = (idx: number): boolean => {
      let cur = treeNodes[idx].parentIdx;
      let steps = 0;
      while (cur !== undefined && steps < treeNodes.length) {
        if (inSubtree[cur]) return true;
        cur = treeNodes[cur].parentIdx;
        steps++;
      }
      return false;
    };
    effectiveRoots = treeNodes
      .map((_, i) => i)
      .filter((i) => inSubtree[i] && !hasSubtreeAncestor(i))
      .sort((a, b) => (scopeIds.get(treeNodes[a].backendDOMNodeId ?? -1) ?? 0) - (scopeIds.get(treeNodes[b].backendDOMNodeId ?? -1) ?? 0));
    if (!effectiveRoots.length) {
      throw new Error(`No accessibility elements matched scope selector '${options.selector}'.`);
    }
  }

  const cursorElements = await scanCursorInteractive(sendCdp, cdpSessionId, signal);
  const nativeAxInteractiveIds = new Set(
    treeNodes
      .filter((n) => INTERACTIVE_ROLES.has(n.role) && n.role !== "Iframe" && typeof n.backendDOMNodeId === "number")
      .map((n) => n.backendDOMNodeId!),
  );
  for (const [bid, cInfo] of cursorElements) {
    if (cInfo.isNative && nativeAxInteractiveIds.has(bid)) cursorElements.delete(bid);
  }

  // Promote hidden radio/checkbox inside custom label wrappers
  for (const node of treeNodes) {
    if ((node.role === "LabelText" || node.role === "generic") && typeof node.backendDOMNodeId === "number") {
      const cInfo = cursorElements.get(node.backendDOMNodeId);
      if (cInfo?.hiddenInputType) {
        node.role = cInfo.hiddenInputType;
        if (!node.name && cInfo.text) node.name = cInfo.text;
        if (cInfo.hiddenInputChecked !== undefined) node.checked = cInfo.hiddenInputChecked;
      }
    }
  }

  // Track duplicates per role+name and assign refs
  const counts = new Map<string, number>();
  const refNodes: Array<{ idx: number; nth: number; key: string }> = [];
  for (let i = 0; i < treeNodes.length; i++) {
    const node = treeNodes[i];
    const hasCursor = typeof node.backendDOMNodeId === "number" && cursorElements.has(node.backendDOMNodeId);
    const shouldRef = INTERACTIVE_ROLES.has(node.role)
      || TABLE_CELL_ROLES.has(node.role)
      || (CONTENT_ROLES.has(node.role) && Boolean(node.name))
      || hasCursor;
    if (!shouldRef) continue;
    if (hasCursor) node.cursorInfo = cursorElements.get(node.backendDOMNodeId!);
    const label = node.name || node.cursorInfo?.text || "";
    const key = `${node.role}:${label}`;
    const nth = counts.get(key) ?? 0;
    counts.set(key, nth + 1);
    refNodes.push({ idx: i, nth, key });
  }

  const refEntries: RefEntry[] = [];
  for (const item of refNodes) {
    const node = treeNodes[item.idx];
    const refId = refMap.allocateRef(node.backendDOMNodeId, documentKnown ? loaderId : undefined);
    const label = node.name || node.cursorInfo?.text || "";
    const dupCount = counts.get(item.key) ?? 1;
    node.hasRef = true;
    node.refId = refId;
    refEntries.push({
      refId,
      backendDOMNodeId: node.backendDOMNodeId,
      role: node.role,
      name: label,
      value: node.valueText,
      nth: dupCount > 1 ? item.nth : undefined,
      allowRoleFallback: true,
      loaderId: documentKnown ? loaderId : undefined,
      generation: refMap.generation,
      disabled: node.disabled,
    });
  }

  // Disambiguation hints for unlabeled or duplicate controls
  const labelCounts = new Map<string, number>();
  for (const node of treeNodes) {
    if (!node.hasRef) continue;
    const label = node.name || node.cursorInfo?.text || "";
    const k = `${node.role}:${label}`;
    labelCounts.set(k, (labelCounts.get(k) ?? 0) + 1);
  }
  const hintItems: Array<{ idx: number; backendId: number }> = [];
  for (const item of refNodes) {
    const node = treeNodes[item.idx];
    if (!node.backendDOMNodeId) continue;
    const isControl = Boolean(node.cursorInfo) || (INTERACTIVE_ROLES.has(node.role) && node.role !== "Iframe");
    if (!isControl) continue;
    const label = node.name || node.cursorInfo?.text || "";
    if (!label || (labelCounts.get(`${node.role}:${label}`) ?? 0) > 1) {
      hintItems.push({ idx: item.idx, backendId: node.backendDOMNodeId });
    }
  }
  for (const [idx, hint] of await callOnNodes(sendCdp, cdpSessionId, hintItems.slice(0, 80), HINT_FUNCTION, signal)) {
    treeNodes[idx].hint = hint;
    const ref = treeNodes[idx].refId;
    const entry = refEntries.find((e) => e.refId === ref);
    if (entry) entry.hint = hint;
  }

  if (options.urls) {
    const linkItems = refNodes
      .filter(({ idx }) => treeNodes[idx].role === "link" && typeof treeNodes[idx].backendDOMNodeId === "number")
      .slice(0, 80)
      .map(({ idx }) => ({ idx, backendId: treeNodes[idx].backendDOMNodeId! }));
    for (const [idx, url] of await callOnNodes(sendCdp, cdpSessionId, linkItems, "function() { return this.href || ''; }", signal)) {
      treeNodes[idx].url = url;
      const ref = treeNodes[idx].refId;
      const entry = refEntries.find((e) => e.refId === ref);
      if (entry) entry.url = url;
    }
  }

  refMap.setCurrentEntries(refEntries);

  const interactiveOnly = Boolean(options.interactive);
  const compact = options.compact !== false;
  const maxDepth = typeof options.depth === "number" ? options.depth : Infinity;
  const lines: string[] = [];

  for (const rootIdx of effectiveRoots) {
    const visited = new Uint8Array(treeNodes.length);
    const stack: Array<[number, number]> = [[rootIdx, 0]];
    while (stack.length > 0 && lines.length < 1500) {
      const [idx, indent] = stack.pop()!;
      if (visited[idx] || indent > MAX_SNAPSHOT_DEPTH) continue;
      visited[idx] = 1;
      const node = treeNodes[idx];
      const normName = normalizeSnapshotName(node.name).trim();
      if (!node.role || (node.role === "generic" && !node.hasRef && node.children.length <= 1) || (node.role === "StaticText" && !normName)) {
        for (let i = node.children.length - 1; i >= 0; i--) stack.push([node.children[i], indent]);
        continue;
      }
      if (indent > maxDepth) continue;
      if (node.role === "RootWebArea" || node.role === "WebArea") {
        for (let i = node.children.length - 1; i >= 0; i--) stack.push([node.children[i], indent]);
        continue;
      }
      if (interactiveOnly && !node.hasRef) {
        for (let i = node.children.length - 1; i >= 0; i--) stack.push([node.children[i], indent]);
        continue;
      }

      const prefix = "  ".repeat(indent);
      const displayRole = node.cursorInfo && node.role === "generic" ? node.cursorInfo.kind : node.role;
      let line = `${prefix}- ${displayRole}`;
      const label = node.name || (interactiveOnly ? node.cursorInfo?.text ?? "" : "");
      if (label) line += ` ${JSON.stringify(normalizeSnapshotName(label).slice(0, 140))}`;
      const attrs: string[] = [];
      if (node.level !== undefined) attrs.push(`level=${node.level}`);
      if (node.checked !== undefined) attrs.push(`checked=${node.checked}`);
      if (node.expanded !== undefined) attrs.push(`expanded=${node.expanded}`);
      if (node.selected) attrs.push("selected");
      if (node.disabled) attrs.push("disabled");
      if (node.required) attrs.push("required");
      if (node.refId) attrs.push(`ref=${node.refId}`);
      if (node.url) attrs.push(`url=${node.url}`);
      if (attrs.length > 0) line += ` [${attrs.join(", ")}]`;
      if (node.hint) line += ` hint=${JSON.stringify(node.hint)}`;
      if (node.valueText && node.valueText !== node.name) line += `: ${node.valueText.slice(0, 120)}`;
      lines.push(line);

      for (let i = node.children.length - 1; i >= 0; i--) stack.push([node.children[i], indent + 1]);
    }
  }

  let output = lines.join("\n");
  if (compact) output = compactTree(output, interactiveOnly);
  output = output.trim() || (interactiveOnly ? "(no interactive elements)" : "(empty page)");

  const rev = refMap.nextSnapshotRevision();
  const pageUrl = frameObj?.url ?? "";
  const optionKey = JSON.stringify({
    s: options.selector ?? "",
    i: interactiveOnly,
    c: compact,
    d: options.depth ?? null,
    u: Boolean(options.urls),
  });

  const maxChars = options.full ? 18_000 : 10_000;
  const capSnapshot = (text: string): string => (
    text.length <= maxChars
      ? text
      : `${text.slice(0, maxChars)}\n… [snapshot truncated; pass selector or interactive:true to narrow]`
  );

  if (options.delta && !options.full) {
    const prev = refMap.getBaseline(optionKey);
    if (prev && prev.url === pageUrl) {
      const delta = computeLineDelta(prev.tree, output);
      if (options.updateBaseline !== false) refMap.setBaseline(optionKey, pageUrl, output, rev);
      if (!delta.changed) {
        return {
          snapshot: "(unchanged since previous snapshot)",
          refCount: refEntries.length,
          mode: "unchanged",
          revision: rev,
          generation: refMap.generation,
          loaderId,
          refs: refEntries.slice(0, 60).map((e) => ({
            ref: e.refId, role: e.role, name: e.name, value: e.value, hint: e.hint, url: e.url, disabled: e.disabled,
          })),
        };
      }
      if (delta.diff !== output) {
        return {
          snapshot: capSnapshot(delta.diff),
          refCount: refEntries.length,
          mode: "delta",
          revision: rev,
          generation: refMap.generation,
          additions: delta.additions,
          removals: delta.removals,
          loaderId,
          refs: refEntries.slice(0, 60).map((e) => ({
            ref: e.refId, role: e.role, name: e.name, value: e.value, hint: e.hint, url: e.url, disabled: e.disabled,
          })),
        };
      }
    }
  }

  if (options.updateBaseline !== false) refMap.setBaseline(optionKey, pageUrl, output, rev);
  return {
    snapshot: capSnapshot(output),
    refCount: refEntries.length,
    mode: "full",
    revision: rev,
    generation: refMap.generation,
    loaderId,
    refs: refEntries.slice(0, 60).map((e) => ({
      ref: e.refId, role: e.role, name: e.name, value: e.value, hint: e.hint, url: e.url, disabled: e.disabled,
    })),
  };
}

export interface ResolvedElement {
  objectId: string;
  refEntry?: RefEntry;
  label: string;
}

/** Resolves either an @eN snapshot ref (with staleness protection) or a CSS selector into a CDP remote objectId. */
export async function resolveElementTarget(
  sendCdp: CdpSend,
  cdpSessionId: string,
  refMap: TabRefMap,
  target: string,
  signal: AbortSignal,
): Promise<ResolvedElement> {
  const clean = target.trim();
  const refId = normalizeRefId(clean);
  if (refId) {
    const entry = refMap.getEntry(refId);
    if (!entry) {
      if (refMap.hasStaleEntry(refId)) {
        throw new Error(`Ref @${refId} is from a document that is no longer loaded. Run snapshot to inspect the new page.`);
      }
      throw new Error(`Unknown ref @${refId}. Run Browser({ action: "snapshot" }) first to get current page refs.`);
    }
    if (entry.loaderId && refMap.currentLoaderId && entry.loaderId !== refMap.currentLoaderId) {
      throw new Error(`Ref @${refId} is from a document that is no longer loaded. Run snapshot to get fresh refs.`);
    }
    if (entry.generation !== undefined && entry.generation !== refMap.generation) {
      throw new Error(`Ref @${refId} belongs to stale document generation ${entry.generation} (current ${refMap.generation}). Run snapshot again.`);
    }
    if (!entry.backendDOMNodeId) {
      throw new Error(`Ref @${refId} (${entry.role} ${JSON.stringify(entry.name)}) has no DOM node binding.`);
    }
    const resolved = await sendCdp("DOM.resolveNode", { backendNodeId: entry.backendDOMNodeId }, signal, cdpSessionId).catch(() => undefined);
    const objectId = (resolved?.object as { objectId?: string } | undefined)?.objectId;
    if (!objectId) {
      throw new Error(`Element @${refId} (${entry.role} ${JSON.stringify(entry.name)}) is no longer in the DOM. Run snapshot again.`);
    }
    return {
      objectId,
      refEntry: entry,
      label: entry.name ? `@${refId} "${entry.name}"` : `@${refId}`,
    };
  }

  // CSS selector path
  const evalRes = await sendCdp("Runtime.evaluate", {
    expression: `document.querySelector(${JSON.stringify(clean)})`,
    returnByValue: false,
    awaitPromise: false,
  }, signal, cdpSessionId);
  if (evalRes.exceptionDetails) {
    throw new Error(`Invalid CSS selector '${clean}'.`);
  }
  const objectId = (evalRes.result as { objectId?: string } | undefined)?.objectId;
  if (!objectId) {
    throw new Error(`No element matched selector '${clean}'. Run snapshot and use an @eN ref.`);
  }
  return { objectId, label: clean };
}

export async function releaseObject(sendCdp: CdpSend, cdpSessionId: string, objectId: string, signal: AbortSignal): Promise<void> {
  await sendCdp("Runtime.releaseObject", { objectId }, signal, cdpSessionId).catch(() => undefined);
}

export interface ElementBoxCheck {
  visible: boolean;
  disabled: boolean;
  readOnly: boolean;
  editable: boolean;
  isContentEditable: boolean;
  tagName: string;
  inputType: string;
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  occludedBy?: string;
}

/** Scrolls an element into view and inspects viewport bounds, disabled state, editability, and pointer occlusion. */
export async function inspectElementGeometry(
  sendCdp: CdpSend,
  cdpSessionId: string,
  objectId: string,
  signal: AbortSignal,
  opts: { checkOcclusion?: boolean } = {},
): Promise<ElementBoxCheck> {
  await sendCdp("DOM.scrollIntoViewIfNeeded", { objectId }, signal, cdpSessionId).catch(() => undefined);
  const res = await sendCdp("Runtime.callFunctionOn", {
    objectId,
    functionDeclaration: `function(checkOccluded) {
      const el = this;
      if (!el || el.nodeType !== 1) return { visible: false };
      if (el.scrollIntoViewIfNeeded) el.scrollIntoViewIfNeeded(true);
      else el.scrollIntoView({ block: 'center', inline: 'center' });
      const st = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible = el.getClientRects().length > 0 && st.visibility !== 'hidden' && st.display !== 'none' && rect.width > 0 && rect.height > 0;
      const cx = Math.max(1, Math.min(window.innerWidth - 1, rect.left + rect.width / 2));
      const cy = Math.max(1, Math.min(window.innerHeight - 1, rect.top + rect.height / 2));
      let occludedBy;
      if (visible && checkOccluded) {
        const hit = document.elementFromPoint(cx, cy);
        if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
          const desc = hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + (typeof hit.className === 'string' && hit.className.trim() ? '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
          occludedBy = desc;
        }
      }
      const tag = el.tagName.toLowerCase();
      const inputType = tag === 'input' ? (el.type || 'text').toLowerCase() : '';
      const ce = el.getAttribute('contenteditable');
      const isContentEditable = ce === '' || ce === 'true' || ce === 'plaintext-only' || el.isContentEditable === true;
      const editable = isContentEditable || ((tag === 'input' || tag === 'textarea') && !['file','password','hidden','checkbox','radio','submit','button'].includes(inputType));
      return {
        visible,
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
        readOnly: Boolean(el.readOnly || el.getAttribute('aria-readonly') === 'true'),
        editable,
        isContentEditable,
        tagName: tag,
        inputType,
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        cx: Math.round(cx),
        cy: Math.round(cy),
        occludedBy,
      };
    }`,
    arguments: [{ value: Boolean(opts.checkOcclusion) }],
    returnByValue: true,
  }, signal, cdpSessionId);
  return (res.result as { value: ElementBoxCheck }).value;
}

const ANNOTATION_OVERLAY_ID = "__chorux_agent_annotations__";

export interface AnnotationLegendEntry {
  ref: string;
  role: string;
  name: string;
  box: { x: number; y: number; width: number; height: number };
}

/** Temporarily paints clean [eN] Set-of-Mark bounding badges onto visible elements during a vision screenshot. */
export async function withRefAnnotations<T>(
  sendCdp: CdpSend,
  cdpSessionId: string,
  refMap: TabRefMap,
  signal: AbortSignal,
  capture: () => Promise<T>,
): Promise<{ result: T; annotations: AnnotationLegendEntry[] }> {
  const candidates = refMap.entries().filter((e) => typeof e.backendDOMNodeId === "number").slice(0, 60);
  const items: Array<{ ref: string; role: string; name: string; x: number; y: number; width: number; height: number }> = [];

  for (const entry of candidates) {
    const resolved = await sendCdp("DOM.resolveNode", { backendNodeId: entry.backendDOMNodeId }, signal, cdpSessionId).catch(() => undefined);
    const oid = (resolved?.object as { objectId?: string } | undefined)?.objectId;
    if (!oid) continue;
    try {
      const boxRes = await sendCdp("Runtime.callFunctionOn", {
        objectId: oid,
        functionDeclaration: `function() {
          if (!this.getClientRects?.().length) return null;
          const r = this.getBoundingClientRect();
          if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0 || r.top > window.innerHeight || r.left > window.innerWidth) return null;
          return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
        }`,
        returnByValue: true,
      }, signal, cdpSessionId).catch(() => undefined);
      const box = (boxRes?.result as { value?: { x: number; y: number; width: number; height: number } | null } | undefined)?.value;
      if (box) items.push({ ref: entry.refId, role: entry.role, name: entry.name, ...box });
    } finally {
      await releaseObject(sendCdp, cdpSessionId, oid, signal);
    }
  }

  if (items.length > 0) {
    await sendCdp("Runtime.evaluate", {
      expression: `(() => {
        document.getElementById(${JSON.stringify(ANNOTATION_OVERLAY_ID)})?.remove();
        const root = document.createElement('div');
        root.id = ${JSON.stringify(ANNOTATION_OVERLAY_ID)};
        root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
        for (const it of ${JSON.stringify(items)}) {
          const box = document.createElement('div');
          box.style.cssText = 'position:fixed;left:' + it.x + 'px;top:' + it.y + 'px;width:' + it.width + 'px;height:' + it.height + 'px;border:1.5px solid #ef4444;border-radius:3px;box-sizing:border-box;';
          const tag = document.createElement('span');
          tag.textContent = '@' + it.ref;
          tag.style.cssText = 'position:absolute;top:-15px;left:-1px;background:#ef4444;color:#fff;font:700 10px/14px ui-monospace,monospace;padding:0 4px;border-radius:3px;white-space:nowrap;';
          if (it.y < 16) tag.style.top = '0px';
          box.appendChild(tag);
          root.appendChild(box);
        }
        document.documentElement.appendChild(root);
      })()`,
      returnByValue: true,
    }, signal, cdpSessionId).catch(() => undefined);
  }

  try {
    const result = await capture();
    return {
      result,
      annotations: items.map((it) => ({
        ref: it.ref,
        role: it.role,
        name: it.name,
        box: { x: it.x, y: it.y, width: it.width, height: it.height },
      })),
    };
  } finally {
    await sendCdp("Runtime.evaluate", {
      expression: `document.getElementById(${JSON.stringify(ANNOTATION_OVERLAY_ID)})?.remove()`,
      returnByValue: true,
    }, AbortSignal.timeout(1500), cdpSessionId).catch(() => undefined);
  }
}
