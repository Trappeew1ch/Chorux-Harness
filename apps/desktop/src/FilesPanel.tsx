import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown, ChevronRight, Eye, File, FileCode, Folder, FolderOpen, RefreshCw, Search, X,
} from "lucide-react";
import { CanvasFile } from "./CanvasFile";
import { normalizeSyntaxLanguage } from "./syntax";
import { baseName, classNames } from "./util";

export interface FileTreeNode {
  name: string;
  path: string;
  kind: "dir" | "file";
  gitStatus?: string;
  size?: number;
  children?: FileTreeNode[];
}

export interface FilesPanelProps {
  sessionId?: string;
  cwd?: string;
  activePath?: string;
  onSelectFile?: (path: string) => void;
}

interface RawTreeEntry {
  name?: unknown;
  path?: unknown;
  relPath?: unknown;
  type?: unknown;
  kind?: unknown;
  isDir?: unknown;
  status?: unknown;
  gitStatus?: unknown;
  size?: unknown;
  children?: unknown;
}

function normalizeGitBadge(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (trimmed === "??" || trimmed === "?" || lower === "untracked") return "?";
  if (trimmed === "A" || lower === "added" || lower.startsWith("a")) return "A";
  if (trimmed === "D" || lower === "deleted" || lower.startsWith("d")) return "D";
  if (trimmed === "R" || lower === "renamed" || lower.startsWith("r")) return "R";
  if (trimmed === "U" || lower === "conflicted" || lower === "unmerged") return "U";
  if (trimmed.includes("M") || lower === "modified") return "M";
  return trimmed.slice(0, 1).toUpperCase();
}

function gitBadgeClass(badge: string): string {
  if (badge === "M") return "git-badge-m";
  if (badge === "A") return "git-badge-a";
  if (badge === "?") return "git-badge-q";
  if (badge === "D") return "git-badge-d";
  if (badge === "R") return "git-badge-r";
  return "git-badge-u";
}

function sortNodes(nodes: FileTreeNode[]): FileTreeNode[] {
  return [...nodes]
    .sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
    })
    .map((node) => (node.children ? { ...node, children: sortNodes(node.children) } : node));
}

function normalizeNested(rawList: unknown[], statusMap: Record<string, string>): FileTreeNode[] {
  const out: FileTreeNode[] = [];
  for (const item of rawList) {
    if (typeof item === "string") {
      const path = item.replace(/^\/+/, "");
      if (!path) continue;
      out.push({
        name: baseName(path),
        path,
        kind: "file",
        gitStatus: normalizeGitBadge(statusMap[path]),
      });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const entry = item as RawTreeEntry;
    const entryPath = typeof entry.relPath === "string" ? entry.relPath : entry.path;
    const path = typeof entryPath === "string" ? entryPath.replace(/^\/+/, "") : "";
    const name = typeof entry.name === "string" && entry.name ? entry.name : (path ? baseName(path) : "");
    if (!name && !path) continue;
    const nodePath = path || name;
    const rawChildren = Array.isArray(entry.children) ? entry.children : undefined;
    const isDir = entry.kind === "dir"
      || entry.kind === "directory"
      || entry.type === "dir"
      || entry.type === "directory"
      || entry.type === "tree"
      || entry.isDir === true
      || Boolean(rawChildren);
    const gitStatus = normalizeGitBadge(entry.gitStatus ?? entry.status ?? statusMap[nodePath]);
    out.push({
      name,
      path: nodePath,
      kind: isDir ? "dir" : "file",
      gitStatus,
      size: typeof entry.size === "number" ? entry.size : undefined,
      children: isDir ? normalizeNested(rawChildren ?? [], statusMap) : undefined,
    });
  }
  return out;
}

function buildTreeFromFlat(items: FileTreeNode[]): FileTreeNode[] {
  const root: FileTreeNode[] = [];
  const dirMap = new Map<string, FileTreeNode>();

  const ensureDir = (dirPath: string): FileTreeNode => {
    const existing = dirMap.get(dirPath);
    if (existing) return existing;
    const parts = dirPath.split("/").filter(Boolean);
    const name = parts.at(-1) ?? dirPath;
    const node: FileTreeNode = { name, path: dirPath, kind: "dir", children: [] };
    dirMap.set(dirPath, node);
    if (parts.length <= 1) {
      root.push(node);
    } else {
      const parent = ensureDir(parts.slice(0, -1).join("/"));
      parent.children ??= [];
      parent.children.push(node);
    }
    return node;
  };

  for (const item of items) {
    const parts = item.path.split("/").filter(Boolean);
    if (!parts.length) continue;
    if (item.kind === "dir") {
      const dir = ensureDir(parts.join("/"));
      if (item.gitStatus) dir.gitStatus = item.gitStatus;
      continue;
    }
    if (parts.length === 1) {
      root.push({ ...item, name: item.name || parts[0], path: parts[0] });
    } else {
      const parent = ensureDir(parts.slice(0, -1).join("/"));
      parent.children ??= [];
      parent.children.push({ ...item, name: item.name || parts.at(-1)! });
    }
  }
  return root;
}

function parseTreePayload(payload: unknown): FileTreeNode[] {
  const obj = payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : null;
  const rawStatus = (obj?.gitStatus ?? obj?.statusMap ?? obj?.statuses) as Record<string, string> | undefined;
  const statusMap: Record<string, string> = {};
  if (rawStatus && typeof rawStatus === "object") {
    for (const [k, v] of Object.entries(rawStatus)) {
      if (typeof v === "string") statusMap[k.replace(/^\/+/, "")] = v;
    }
  }
  const rawList = Array.isArray(payload)
    ? payload
    : Array.isArray(obj?.tree)
      ? obj.tree
      : Array.isArray(obj?.entries)
        ? obj.entries
        : Array.isArray(obj?.items)
          ? obj.items
          : Array.isArray(obj?.files)
            ? obj.files
            : [];

  const normalized = normalizeNested(rawList, statusMap);
  const hasNestedChildren = normalized.some((n) => n.kind === "dir" && (n.children?.length ?? 0) > 0);
  const hasFlatSlashes = normalized.some((n) => n.path.includes("/"));
  const tree = !hasNestedChildren && hasFlatSlashes ? buildTreeFromFlat(normalized) : normalized;
  return sortNodes(tree);
}

function filterTree(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  if (!query) return nodes;
  const q = query.toLowerCase();
  const out: FileTreeNode[] = [];
  for (const node of nodes) {
    if (node.kind === "dir") {
      const children = filterTree(node.children ?? [], query);
      if (children.length > 0 || node.path.toLowerCase().includes(q)) {
        out.push({ ...node, children });
      }
    } else if (node.path.toLowerCase().includes(q) || node.name.toLowerCase().includes(q)) {
      out.push(node);
    }
  }
  return out;
}

function countTreeStats(nodes: FileTreeNode[]): { files: number; changed: number } {
  let files = 0;
  let changed = 0;
  for (const node of nodes) {
    if (node.kind === "dir") {
      const sub = countTreeStats(node.children ?? []);
      files += sub.files;
      changed += sub.changed;
    } else {
      files++;
      if (node.gitStatus) changed++;
    }
  }
  return { files, changed };
}

export function FilesPanel({ sessionId, cwd, activePath, onSelectFile }: FilesPanelProps) {
  const [tree, setTree] = useState<FileTreeNode[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [localActive, setLocalActive] = useState<string | undefined>();
  const [previewPath, setPreviewPath] = useState<string | undefined>();
  const reqId = useRef(0);

  const loadTree = useCallback(async (signal?: AbortSignal) => {
    if (!sessionId) {
      setTree([]);
      setError("");
      setLoading(false);
      return;
    }
    const id = ++reqId.current;
    setLoading(true);
    setError("");
    try {
      const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/files/tree`, { signal });
      const text = await res.text();
      let body: unknown = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = null; }
      if (!res.ok) {
        const err = body as { error?: string; detail?: string } | null;
        throw new Error(err?.error ?? err?.detail ?? `Failed to load files (${res.status})`);
      }
      if (id !== reqId.current || signal?.aborted) return;
      const parsed = parseTreePayload(body);
      setTree(parsed);
      setExpanded((prev) => {
        if (prev.size > 0) return prev;
        // Expand top-level directories when there are few, so workspace structure is immediately visible.
        const topDirs = parsed.filter((n) => n.kind === "dir");
        if (topDirs.length > 0 && topDirs.length <= 6) {
          return new Set(topDirs.map((d) => d.path));
        }
        return prev;
      });
    } catch (reason) {
      if (signal?.aborted || id !== reqId.current) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (!signal?.aborted && id === reqId.current) setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    setExpanded(new Set());
    setPreviewPath(undefined);
    setLocalActive(undefined);
    const abort = new AbortController();
    void loadTree(abort.signal);
    return () => abort.abort();
  }, [loadTree]);

  const trimmedQuery = query.trim();
  const visibleTree = useMemo(() => filterTree(tree, trimmedQuery), [tree, trimmedQuery]);
  const stats = useMemo(() => countTreeStats(tree), [tree]);
  const effectiveActive = activePath ?? localActive;

  function toggleDir(dirPath: string) {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }

  function handleClickFile(path: string) {
    setLocalActive(path);
    if (onSelectFile) {
      onSelectFile(path);
    } else {
      setPreviewPath(path);
    }
  }

  function renderNodes(nodes: FileTreeNode[], depth = 0) {
    return nodes.map((node) => {
      if (node.kind === "dir") {
        const isOpen = Boolean(trimmedQuery) || expanded.has(node.path);
        return (
          <div key={node.path} className="files-dir-group" role="treeitem" aria-expanded={isOpen}>
            <button
              type="button"
              className="files-row files-dir-row"
              style={{ paddingLeft: `${8 + depth * 13}px` }}
              onClick={() => toggleDir(node.path)}
              title={node.path}
            >
              {isOpen ? <ChevronDown size={12} className="files-chevron" /> : <ChevronRight size={12} className="files-chevron" />}
              {isOpen ? <FolderOpen size={13} className="files-icon dir" /> : <Folder size={13} className="files-icon dir" />}
              <span className="files-name">{node.name}</span>
              {node.gitStatus && (
                <span className={classNames("git-badge", gitBadgeClass(node.gitStatus))} title={`Git status: ${node.gitStatus}`}>
                  {node.gitStatus}
                </span>
              )}
            </button>
            {isOpen && node.children && node.children.length > 0 && (
              <div className="files-dir-children" role="group">
                {renderNodes(node.children, depth + 1)}
              </div>
            )}
          </div>
        );
      }

      const isActive = effectiveActive === node.path || previewPath === node.path;
      const isCode = normalizeSyntaxLanguage(node.path) !== "text";
      return (
        <div
          key={node.path}
          className={classNames("files-file-wrap", isActive && "active")}
          role="treeitem"
          aria-selected={isActive}
        >
          <button
            type="button"
            className={classNames("files-row files-file-row", isActive && "active")}
            style={{ paddingLeft: `${22 + depth * 13}px` }}
            onClick={() => handleClickFile(node.path)}
            title={node.path}
          >
            {isCode ? <FileCode size={13} className="files-icon code" /> : <File size={13} className="files-icon" />}
            <span className="files-name">{node.name}</span>
            {node.gitStatus && (
              <span className={classNames("git-badge", gitBadgeClass(node.gitStatus))} title={`Git status: ${node.gitStatus}`}>
                {node.gitStatus}
              </span>
            )}
          </button>
          {onSelectFile && (
            <button
              type="button"
              className="icon-btn files-inline-preview-btn"
              title="Preview / edit inline"
              aria-label={`Preview ${node.name} inline`}
              onClick={(e) => {
                e.stopPropagation();
                setLocalActive(node.path);
                setPreviewPath((prev) => (prev === node.path ? undefined : node.path));
              }}
            >
              <Eye size={12} />
            </button>
          )}
        </div>
      );
    });
  }

  return (
    <div className={classNames("files-panel", previewPath && "has-preview")}>
      <div className="files-pane-tree">
        <div className="files-head">
          <div className="files-title" title={cwd ?? "Workspace files"}>
            <b>{cwd ? baseName(cwd) : "Files"}</b>
            {tree.length > 0 && (
              <span className="files-count">
                {stats.files} file{stats.files === 1 ? "" : "s"}
                {stats.changed > 0 ? ` · ${stats.changed} changed` : ""}
              </span>
            )}
          </div>
          <button
            type="button"
            className="icon-btn"
            title="Refresh file tree"
            aria-label="Refresh file tree"
            disabled={!sessionId || loading}
            onClick={() => void loadTree()}
          >
            <RefreshCw size={13} className={classNames(loading && "spin")} />
          </button>
        </div>

        <div className="files-search-wrap">
          <Search size={12} className="files-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="files-search"
            aria-label="Filter workspace files"
            placeholder="Filter files…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="icon-btn files-search-clear"
              aria-label="Clear filter"
              onClick={() => setQuery("")}
            >
              <X size={11} />
            </button>
          )}
        </div>

        <div className="files-tree-scroll" role="tree" aria-label="Workspace files">
          {!sessionId ? (
            <p className="canvas-empty">Select a session to browse workspace files.</p>
          ) : error ? (
            <div className="files-error" role="alert">
              <span>{error}</span>
              <button type="button" className="ghost-mini" onClick={() => void loadTree()}>Retry</button>
            </div>
          ) : loading && tree.length === 0 ? (
            <p className="canvas-empty" role="status">Loading workspace files…</p>
          ) : visibleTree.length === 0 ? (
            <p className="canvas-empty">
              {trimmedQuery ? `No files match "${trimmedQuery}".` : "Workspace has no tracked or visible files."}
            </p>
          ) : (
            renderNodes(visibleTree)
          )}
        </div>
      </div>

      {previewPath && (
        <div className="files-inline-preview">
          <div className="files-inline-preview-bar">
            <span>Inline preview</span>
            <button
              type="button"
              className="icon-btn"
              title="Close inline preview"
              aria-label="Close inline preview"
              onClick={() => setPreviewPath(undefined)}
            >
              <X size={13} />
            </button>
          </div>
          <CanvasFile
            path={previewPath}
            sessionId={sessionId}
            onOpenFile={(nextPath) => {
              setLocalActive(nextPath);
              setPreviewPath(nextPath);
            }}
            onSaved={() => void loadTree()}
          />
        </div>
      )}
    </div>
  );
}
