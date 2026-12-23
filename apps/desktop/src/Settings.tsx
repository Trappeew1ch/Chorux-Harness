import { isBotSession } from "./util";
import { ProjectPolicySettings } from "./ProjectPolicySettings";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import {
  ArrowLeft, Archive, BatteryCharging, Bell, Bot, Check, ChevronDown, Clock3, Cpu, Download,
  Eye, EyeOff, FileText, Flame, FolderOpen, GitBranch, KeyRound, Loader2, MessageCircle, Monitor, PackageOpen, Palette, Plug, Plus, Puzzle, RefreshCw,
  Route, Search, Settings2, ShieldCheck, ShieldQuestion, SlidersHorizontal, Trash2, Zap,
} from "lucide-react";
import type {
  Automation, AutomationScheduleKind, AvailableSkill, BotModelTier, BotProfile, BotRoutingConfig, BotRoutingMode, BotTierBinding, Effort, Extensions, InstalledPlugin, InstalledSkillPack, PermissionMode, PluginReview, ProviderPreset, PublicProvider, PublicSettings, Session, SessionDetail, SettingsResponse, SkillPackCatalogEntry, SkillPackReview, SkillPackShare, UiPrefs,
} from "./types";
import type { RouteSlot } from "@chorux/core";
import { api, type UpdateStatus } from "./api";
import { open as openFolderDialog } from "@tauri-apps/plugin-dialog";
import { PixelMark } from "./PixelMark";
import { CustomSelect } from "./CustomSelect";
import { IntegrationsPanel } from "./Integrations";
import { ConnectorsPanel } from "./ConnectorsPanel";
import { ChatGptConnection } from "./ChatGptConnection";
import { McpSettingsPanel, HooksSettingsPanel } from "./McpHooksSettings";
import { VaultSettings } from "./VaultSettings";
import { PowerSettings } from "./PowerSettings";
import { ComputerUseSettings } from "./ComputerUseSettings";
import { WatchersSettings } from "./WatchersSettings";
import { desktopNotificationStatus, sendSampleChoruxNotification, type NotificationStatus } from "./notifications";
import { baseName, classNames, formatDateTime } from "./util";

interface Props {
  workspaceMode: "harness" | "bots";
  initialSection?: SettingsSection;
  onClose: () => void;
  onSaved: (patch: { provider: string; providerLabel: string; model: string; mock: boolean }, settings: PublicSettings) => void;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
  prefs: UiPrefs;
  onPrefs: (patch: Partial<UiPrefs>) => void;
  onSessionsChanged: () => void;
  defaultCwd?: string;
  activeId?: string;
  extensions?: Extensions;
  onConfigChanged?: () => void;
  onOpenSkillStudio?: () => void;
  onOpenWelcome?: () => void;
  onOpenInAppBrowserLogin?: (connector: { id: string; label: string; loginUrl?: string }) => Promise<boolean>;
  bots?: BotProfile[];
  onOpenSession?: (sessionId: string) => void;
}

interface Draft extends PublicProvider {
  isNew?: boolean;
  changedFallbacks?: boolean;
}

export type SettingsSection = "general" | "providers" | "permissions" | "vault" | "routing" | "computer" | "mcp" | "hooks" | "persona" | "skillpacks" | "plugins" | "integrations" | "worktrees" | "interface" | "power" | "automations" | "watchers" | "archive";

export const NAV_ITEMS: Array<{ id: SettingsSection; label: string; Icon: typeof Settings2 }> = [
  { id: "general", label: "General", Icon: SlidersHorizontal },
  { id: "providers", label: "Providers", Icon: Plug },
  { id: "permissions", label: "Safety", Icon: ShieldCheck },
  { id: "vault", label: "Credential Vault", Icon: KeyRound },
  { id: "routing", label: "Model roles", Icon: Route },
  { id: "computer", label: "Chorux Glide", Icon: Monitor },
  { id: "mcp", label: "MCP servers", Icon: Cpu },
  { id: "hooks", label: "Hooks", Icon: Zap },
  { id: "persona", label: "Persona", Icon: Bot },
  { id: "skillpacks", label: "Skills", Icon: PackageOpen },
  { id: "integrations", label: "Integrations", Icon: Plug },
  { id: "plugins", label: "Plugins", Icon: Puzzle },
  { id: "worktrees", label: "Worktrees", Icon: GitBranch },
  { id: "interface", label: "Appearance", Icon: Palette },
  { id: "power", label: "Power & Daemon", Icon: BatteryCharging },
  { id: "automations", label: "Automations", Icon: Clock3 },
  { id: "watchers", label: "Watchers & Inbox", Icon: Bell },
  { id: "archive", label: "History", Icon: Archive },
];

const NAV_GROUPS: SettingsSection[][] = [
  ["general", "interface", "power"],
  ["providers", "routing", "computer", "permissions", "vault"],
  ["mcp", "hooks", "persona", "skillpacks", "plugins", "integrations", "worktrees"],
  ["automations", "watchers", "archive"],
];
const THEMES: Array<{ id: UiPrefs["theme"]; label: string }> = [
  { id: "obsidian", label: "Obsidian (Linear)" },
  { id: "graphite", label: "Graphite" },
  { id: "midnight", label: "Midnight Blue" },
  { id: "light", label: "Paper Light" },
];
const ACCENTS = [
  { color: "#b9bec8", label: "Silver" },
  { color: "#7da9dc", label: "Blue" },
  { color: "#6fbf8f", label: "Green" },
  { color: "#e49b4f", label: "Amber" },
  { color: "#dd7c7c", label: "Rose" },
];

const FEATURED_PROVIDERS = ["chatgpt", "opencode", "anthropic", "openai", "openrouter", "google-native"];

function providerIdentity(provider: { presetId?: string; id: string; protocol: PublicProvider["protocol"]; requiresKey: boolean; local?: boolean }) {
  if (provider.protocol === "chatgpt") return { Icon: MessageCircle, method: "Subscription" };
  if (provider.protocol === "mock") return { Icon: Monitor, method: "Local test" };
  const id = provider.presetId ?? provider.id;
  if (provider.local || id === "ollama" || id === "lmstudio") return { Icon: Monitor, method: "Local" };
  const Icon = id === "openrouter" || id === "opencode" ? Route : id === "openai" ? Cpu : Plug;
  return { Icon, method: provider.requiresKey ? "API key" : "Custom endpoint" };
}

const EFFORTS: Array<{ value: Effort; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "standard", label: "Balanced" },
  { value: "high", label: "Deep" },
  { value: "xhigh", label: "Maximum" },
  { value: "ultracode", label: "Ultracode" },
];

const ROUTE_HINTS: Record<string, string> = {
  architect: "Plans larger Ultracode tasks and assigns the work.",
  worker: "Executes swarm workers and Task subagents.",
  verifier: "Runs the adversarial diff review.",
  evaluator: "Judges /goal completion.",
  advisor: "Answers /advisor and the Advisor tool.",
};

const ROUTE_LABELS: Record<string, string> = {
  architect: "Planner",
  worker: "Builder",
  verifier: "Reviewer",
  evaluator: "Goal judge",
  advisor: "Advisor",
};

const PERMISSION_LEVELS: Array<{
  value: PermissionMode;
  label: string;
  hint: string;
  Icon: typeof Eye;
  danger?: boolean;
}> = [
  { value: "readonly", label: "Explore only", hint: "The agent can look around and explain, but won't change files or run commands.", Icon: Eye },
  { value: "ask", label: "Ask first", hint: "You approve each file change, command and web request before it happens.", Icon: ShieldQuestion },
  { value: "auto", label: "Balanced", hint: "Everyday work runs freely. Risky commands and changes outside the project still ask first.", Icon: ShieldCheck },
  { value: "yolo", label: "Full access", hint: "Runs commands without Chorux prompts. macOS permissions still apply.", Icon: Flame, danger: true },
];

export function Settings(props: Props) {
  const [data, setData] = useState<SettingsResponse | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [selected, setSelected] = useState("");
  const [defaultId, setDefaultId] = useState("");
  const [effort, setEffort] = useState<Effort>("auto");
  const [concurrency, setConcurrency] = useState(16);
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [showKey, setShowKey] = useState(false);
  const [showAllProviders, setShowAllProviders] = useState(false);
  const [testing, setTesting] = useState(false);
  const [probing, setProbing] = useState(false);
  const [testResult, setTestResult] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [busy, setBusy] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [section, setSection] = useState<SettingsSection>(props.initialSection ?? "general");
  const [settingsSearch, setSettingsSearch] = useState("");
  const [automations, setAutomations] = useState<Automation[]>([]);
  const [automationBusy, setAutomationBusy] = useState(false);
  const [defaultPermissions, setDefaultPermissions] = useState<PermissionMode>("auto");
  const [macPermissions, setMacPermissions] = useState<Awaited<ReturnType<typeof api.macPermissions>>>();
  const [notifStatus, setNotifStatus] = useState<NotificationStatus>("prompt");
  const [notifBusy, setNotifBusy] = useState(false);
  const [allowRules, setAllowRules] = useState<import("./types").PermissionAllowRule[]>([]);
  const [trustedPaths, setTrustedPaths] = useState<string[]>([]);
  const [newRulePattern, setNewRulePattern] = useState("");
  const [newTrustedInput, setNewTrustedInput] = useState("");
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [routes, setRoutes] = useState<Record<string, Partial<RouteSlot>>>({});
  const [recentModels, setRecentModels] = useState<string[]>([]);
  const [routePicker, setRoutePicker] = useState<string | null>(null);
  const [routeQuery, setRouteQuery] = useState("");
  const [planLimits, setPlanLimits] = useState<import("./types").PlanConfig>({});
  const [usageWindow, setUsageWindow] = useState<import("./types").UsageWindow | null>(null);
  const [botRouting, setBotRouting] = useState<BotRoutingConfig>({ mode: "balanced" });
  const [botAutoDefaults, setBotAutoDefaults] = useState<Partial<Record<BotModelTier, BotTierBinding>>>({});
  const [archived, setArchived] = useState<Session[]>([]);
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [ecoScan, setEcoScan] = useState<Awaited<ReturnType<typeof api.ecosystemScan>> | null>(null);
  const [ecoImporting, setEcoImporting] = useState(false);
  const autoFetched = useRef<Set<string>>(new Set());
  const revealProvider = useRef(false);
  const editorRow = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void (async () => {
      try { apply(await api.settings()); }
      catch (err) { props.onToast(err instanceof Error ? err.message : String(err), "error"); }
    })();
    void api.permissions().then((p) => setDefaultPermissions(p.default)).catch(() => undefined);
    void api.routes().then(setRoutes).catch(() => undefined);
    void api.updateStatus().then(setUpdateStatus).catch(() => undefined);
    if (props.activeId) {
      void api.ecosystemScan(props.activeId).then(setEcoScan).catch(() => undefined);
    }
    void api.recentModels().then(setRecentModels).catch(() => undefined);
    void api.plan().then(setPlanLimits).catch(() => undefined);
    void api.usageWindow().then(setUsageWindow).catch(() => undefined);
    void api.fetchBotRouting().then((res) => {
      if (res.routing) setBotRouting(res.routing);
      if (res.autoDefaults) setBotAutoDefaults(res.autoDefaults);
    }).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (section !== "permissions") return;
    let mounted = true;
    const refresh = () => {
      void api.macPermissions().then((result) => { if (mounted) setMacPermissions(result); }).catch(() => undefined);
      void desktopNotificationStatus().then((status) => { if (mounted) setNotifStatus(status); }).catch(() => undefined);
      void api.permissionRules().then((res) => {
        if (mounted) {
          setAllowRules(res.rules ?? []);
          setTrustedPaths(res.trustedPaths ?? []);
        }
      }).catch(() => undefined);
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      mounted = false;
      window.removeEventListener("focus", refresh);
    };
  }, [section]);

  function apply(res: SettingsResponse) {
    setData(res);
    setDrafts(res.settings.providers.map((p) => ({ ...p, isNew: false })));
    setDefaultId(res.settings.defaultProviderId ?? res.settings.providers[0]?.id ?? "");
    setEffort(res.settings.defaultEffort);
    setConcurrency(res.settings.maxConcurrent);
    setSelected((id) => res.settings.providers.some((provider) => provider.id === id) ? id : "");
    setKeys({});
  }

  async function loadArchived() {
    setArchiveLoading(true);
    try { setArchived((await api.archivedSessions()).filter((s) => isBotSession(s) === (props.workspaceMode === "bots"))); }
    catch { /* archive is optional until the server answers */ }
    finally { setArchiveLoading(false); }
  }

  async function loadAutomations() {
    try { setAutomations(await api.automations()); }
    catch { /* automations are optional until the server answers */ }
  }

  function goTo(id: SettingsSection) {
    setShowKey(false);
    setSection(id);
    if (id === "automations") void loadAutomations();
    if (id === "archive") void loadArchived();
  }

  const current = drafts.find((p) => p.id === selected);
  const presetById = useMemo(() => new Map(data?.presets.map((p) => [p.id, p]) ?? []), [data]);
  const preset = current ? presetById.get(current.presetId) : undefined;
  const custom = current?.presetId === "custom";

  function update(patch: Partial<Draft>, id = selected) {
    setDrafts((prev) => prev.map((provider) => provider.id === id ? { ...provider, ...patch } : provider));
  }

  function selectProvider(id: string) {
    setShowKey(false);
    setSelected(id);
  }

  useEffect(() => {
    if (!selected || !revealProvider.current) return;
    revealProvider.current = false;
    editorRow.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  function addFromPreset(p: ProviderPreset) {
    const existingDraft = drafts.find((provider) => provider.presetId === p.id && provider.isNew);
    if (existingDraft) {
      if (selected === existingDraft.id) editorRow.current?.scrollIntoView({ block: "nearest" });
      else {
        revealProvider.current = true;
        selectProvider(existingDraft.id);
      }
      return;
    }
    const suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const localId = p.protocol === "chatgpt" ? `chatgpt_${suffix}` : `new_${suffix}`;
    const draft: Draft = {
      id: localId,
      presetId: p.id,
      label: p.label,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      model: p.defaultModel,
      modelLabel: p.defaultModel,
      models: [...p.models],
      enabled: p.protocol !== "chatgpt",
      hasKey: false,
      requiresKey: p.requiresKey,
      isNew: true,
    };
    setDrafts((prev) => [...prev, draft]);
    revealProvider.current = true;
    selectProvider(localId);
    if (!defaultId && draft.enabled) setDefaultId(localId);
  }

  // Supported providers load their model catalogue automatically once a key exists.
  useEffect(() => {
    if (!current || !preset || custom || current.protocol === "chatgpt" || current.presetId === "mock" || autoFetched.current.has(current.id)) return;
    if (!current.hasKey && !keys[current.id]) return;
    const provider = current;
    const timer = setTimeout(async () => {
      autoFetched.current.add(provider.id);
      try {
        const res = await api.providerModels({ ...provider, apiKey: keys[provider.id] || undefined } as unknown as PublicProvider);
        if (!res.models.length) return;
        setDrafts((prev) => prev.map((p) => p.id === provider.id ? {
          ...p,
          models: res.models,
          model: p.model || preset.defaultModel || res.models[0],
          modelLabel: p.modelLabel || p.model || res.models[0],
        } : p));
      } catch { /* fall back to curated models */ }
    }, 450);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, current?.hasKey, keys[selected]]);

  function payload() {
    return {
      providers: drafts.map((p) => ({
        id: p.id,
        presetId: p.presetId,
        label: p.label,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        apiKey: keys[p.id] !== undefined ? keys[p.id] : undefined,
        model: p.model,
        modelLabel: p.modelLabel,
        models: p.models,
        enabled: p.enabled,
        contextWindow: p.contextWindow,
        apiMode: p.apiMode,
        wireOverride: p.wireOverride ?? null,
        fallbackProviderIds: p.changedFallbacks ? p.fallbackProviderIds : undefined,
      })),
      defaultProviderId: defaultId,
      defaultEffort: effort,
      maxConcurrent: concurrency,
    };
  }

  async function save() {
    setBusy(true);
    try {
      const res = await api.saveSettings(payload());
      apply({ settings: res.settings, presets: data?.presets ?? [] });
      props.onSaved({ provider: res.provider, providerLabel: res.providerLabel, model: res.model, mock: res.mock }, res.settings);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    } finally { setBusy(false); }
  }

  async function test() {
    if (!current) return;
    setTesting(true);
    try {
      const res = await api.testProvider({ ...current, apiKey: keys[current.id] || undefined } as unknown as PublicProvider);
      setTestResult((prev) => ({
        ...prev,
        [current.id]: {
          ok: res.ok,
          text: res.ok
            ? `Connected in ${res.latencyMs}ms${res.models?.length ? ` · ${res.models.length} models` : ""}`
            : `Failed: ${res.error ?? "unknown error"}`,
        },
      }));
    } catch (err) {
      setTestResult((prev) => ({ ...prev, [current.id]: { ok: false, text: err instanceof Error ? err.message : String(err) } }));
    } finally { setTesting(false); }
  }

  async function verifyTools() {
    if (!current || probing) return;
    const { id, model, baseUrl, apiMode, wireOverride } = current;
    setProbing(true);
    try {
      const { profile } = await api.probeModel({ ...current, apiKey: keys[id] || undefined });
      setDrafts((items) => items.map((item) => item.id === id && item.model === model && item.baseUrl === baseUrl
        && item.apiMode === apiMode && item.wireOverride === wireOverride ? { ...item, profile } : item));
    } catch (error) { props.onToast(error instanceof Error ? error.message : String(error), "error"); }
    finally { setProbing(false); }
  }

  async function fetchModels() {
    if (!current) return;
    setFetchingModels(true);
    try {
      const res = await api.providerModels({ ...current, apiKey: keys[current.id] || undefined } as unknown as PublicProvider);
      update({
        models: res.models,
        model: current.model || res.models[0] || "",
        modelLabel: current.modelLabel || current.model || res.models[0] || "",
      }, current.id);
      props.onToast(`Loaded ${res.models.length} models`, "success");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    } finally { setFetchingModels(false); }
  }

  async function importOpenCode() {
    setBusy(true);
    try {
      const res = await api.importOpenCode();
      apply({ settings: res.settings, presets: data?.presets ?? [] });
      if (res.provider && res.providerLabel && res.model) {
        props.onSaved({ provider: res.provider, providerLabel: res.providerLabel, model: res.model, mock: Boolean(res.mock) }, res.settings);
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    } finally { setBusy(false); }
  }

  async function pickSlot(slot: string, model: string, providerId?: string): Promise<void> {
    const selection = { model, providerId, effort: routes[slot]?.effort };
    setRoutes((prev) => {
      const next = { ...prev };
      if (!model) delete next[slot];
      else next[slot] = selection;
      return next;
    });
    setRoutePicker(null);
    setRouteQuery("");
    try {
      await api.saveRoutes({ [slot]: selection });
      if (model) {
        setRecentModels((prev) => [model, ...prev.filter((m) => m !== model)].slice(0, 6));
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function restore(session: Session) {
    try {
      await api.patchSession(session.id, { archived: false, unread: false });
      setArchived((prev) => prev.filter((s) => s.id !== session.id));
      props.onSessionsChanged();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function removeArchived(session: Session) {
    try {
      await api.deleteSession(session.id);
      setArchived((prev) => prev.filter((s) => s.id !== session.id));
      setConfirmArchiveId(null);
      props.onSessionsChanged();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    }
  }

  const installPhase = updateStatus?.install.phase;
  useEffect(() => {
    if (!installPhase || installPhase === "idle" || installPhase === "error") return;
    const id = setInterval(() => {
      void api.updateStatus().then(setUpdateStatus).catch(() => undefined);
    }, 700);
    return () => clearInterval(id);
  }, [installPhase]);

  if (!data) {
    return <div className="settings-page"><div className="settings-loading"><Loader2 size={16} className="spin" /> Loading settings…</div></div>;
  }

  const currentSection = NAV_ITEMS.find((item) => item.id === section)!;

  async function handleCheckUpdates() {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const next = await api.checkForUpdates();
      setUpdateStatus(next);
      if (next.updateAvailable && next.latestVersion) {
        props.onToast(`Update v${next.latestVersion} is available`, "info");
      } else {
        props.onToast(`Chorux v${next.currentVersion} is up to date`, "success");
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "Could not check for updates", "error");
    } finally {
      setCheckingUpdate(false);
    }
  }

  async function handleEcosystemImport() {
    if (!props.activeId || ecoImporting) return;
    setEcoImporting(true);
    try {
      const res = await api.ecosystemImport(props.activeId, { rules: true, skills: true, mcp: true });
      const total = res.importedRules.length + res.importedSkills.length + res.importedMcp.length;
      props.onToast(
        total > 0
          ? `Imported ${res.importedRules.length} rules, ${res.importedSkills.length} skills, ${res.importedMcp.length} MCP servers`
          : "Everything detected is already imported",
        total > 0 ? "success" : "info",
      );
      setEcoScan(await api.ecosystemScan(props.activeId));
      props.onConfigChanged?.();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "Ecosystem import failed", "error");
    } finally {
      setEcoImporting(false);
    }
  }

  function applyRoutingPreset(kind: "balanced" | "economy" | "quality") {
    const enabled = data?.settings.providers.filter((p) => p.enabled) ?? [];
    if (!enabled.length) {
      props.onToast("Enable at least one provider first.", "error");
      return;
    }
    const candidates: Array<{ providerId: string; model: string }> = [];
    for (const p of enabled) {
      const list = [...new Set([p.model, ...(p.models ?? [])].filter(Boolean))];
      for (const m of list) candidates.push({ providerId: p.id, model: m });
    }
    const def = enabled.find((p) => p.id === defaultId) ?? enabled[0];
    const findMatch = (re: RegExp) => candidates.find((c) => re.test(c.model)) ?? candidates.find((c) => c.providerId === def.id);
    const fast = findMatch(/flash|hydrogen|haiku|mini|nano/i) ?? { providerId: def.id, model: def.model };
    const strong = findMatch(/opus|sonnet-5|pro|gpt-5\.4|hydrogen|3\.8-flash/i) ?? { providerId: def.id, model: def.model };

    const next: Record<string, Partial<RouteSlot>> = kind === "economy"
      ? {
          architect: { ...fast, effort: "high" },
          worker: { ...fast, effort: "standard" },
          verifier: { ...fast, effort: "standard" },
          evaluator: { ...fast, effort: "standard" },
          advisor: { ...strong, effort: "high" },
        }
      : kind === "quality"
        ? {
            architect: { ...strong, effort: "xhigh" },
            worker: { ...strong, effort: "high" },
            verifier: { ...strong, effort: "high" },
            evaluator: { ...strong, effort: "high" },
            advisor: { ...strong, effort: "xhigh" },
          }
        : {
            architect: { ...strong, effort: "high" },
            worker: { ...fast, effort: "auto" },
            verifier: { ...fast, effort: "standard" },
            evaluator: { ...strong, effort: "standard" },
            advisor: { ...strong, effort: "high" },
          };

    setRoutes(next);
    void api.saveRoutes(next).then((saved) => {
      setRoutes(saved);
      props.onToast(`Applied ${kind === "economy" ? "Speed / Economy" : kind === "quality" ? "Max Quality" : "Balanced"} preset`, "success");
    }).catch((err) => props.onToast(err instanceof Error ? err.message : String(err), "error"));
  }

  async function handleInstallUpdate() {
    try {
      const next = await api.installUpdate();
      setUpdateStatus(next);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "Failed to start update", "error");
    }
  }

  const providerEditor = section === "providers" && current ? (
    <>
      {current.protocol === "chatgpt" ? (
        <ChatGptConnection
          key={current.id}
          provider={current}
          isDefault={defaultId === current.id}
          onDefault={() => setDefaultId(current.id)}
          onUpdate={(patch) => {
            update(patch);
            if (patch.enabled === false && defaultId === current.id) {
              setDefaultId(drafts.find((item) => item.id !== current.id && item.enabled)?.id ?? "");
            }
          }}
          onCatalog={(provider) => {
            setDrafts((prev) => prev.map((item) => {
              if (item.id !== provider.id) return item;
              const model = provider.catalog?.find((entry) => entry.id === item.model);
              return {
                ...provider, isNew: false,
                enabled: item.model ? item.enabled : provider.enabled,
                model: model?.id ?? provider.model, modelLabel: model?.label ?? provider.modelLabel,
              };
            }));
            props.onConfigChanged?.();
          }}
          onRemove={drafts.length > 1 ? () => {
            const next = drafts.filter((item) => item.id !== current.id);
            setDrafts(next);
            selectProvider("");
            if (defaultId === current.id) setDefaultId(next.find((item) => item.enabled)?.id ?? "");
          } : undefined}
        />
      ) : (
        <div className="provider-form">
          {current.protocol !== "mock" && <label className="mini-field key-field">
            <span><KeyRound size={11} /> {current.requiresKey ? "Secret key" : "Secret key (optional)"}</span>
            <div className="input-with-action">
              <input
                type={showKey ? "text" : "password"}
                value={keys[current.id] ?? ""}
                onChange={(e) => setKeys((prev) => ({ ...prev, [current.id]: e.target.value }))}
                placeholder={current.hasKey ? "Saved — leave blank to keep" : "Paste key"}
                autoComplete="off"
              />
              <button className="icon-btn" onClick={() => setShowKey((v) => !v)} title={showKey ? "Hide" : "Show"}>
                {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
              {current.hasKey && (
                <button className="ghost-mini danger" onClick={() => { setKeys((prev) => ({ ...prev, [current.id]: "" })); update({ hasKey: false }); }}>
                  Remove
                </button>
              )}
            </div>
          </label>}

          <div className="provider-test-row">
            <button className="ghost-mini" onClick={() => void test()} disabled={testing}>
              {testing ? <Loader2 size={11} className="spin" /> : <Zap size={11} />} Test connection
            </button>
          </div>

          {testResult[current.id] && (
            <div className={classNames("test-result", testResult[current.id].ok ? "ok" : "bad")}>
              {testResult[current.id].ok && <Check size={12} />}
              {testResult[current.id].text}
            </div>
          )}

          {current.protocol !== "mock" && <div className="archive-row">
            <div className="archive-main">
              <b>Model capabilities</b>
              <span>{current.profile ? [
                current.profile.wire, current.profile.toolProfile === "compact" && "Compact tools",
                current.profile.verifiedAt ? "Tool calling checked" : "Tool calling unverified",
                current.profile.reasoning.length ? `Reasoning ${current.profile.reasoning.join(" / ")}` : "Provider controls reasoning",
                `${current.profile.contextWindow.toLocaleString()} context tokens`,
              ].join(" · ") : "Check the selected model with two small requests."}</span>
            </div>
            <button className="ghost-mini" disabled={probing || !current.model.trim()} onClick={() => void verifyTools()}>
              {probing ? "Checking tools…" : "Check tools"}
            </button>
          </div>}
          {current.protocol !== "mock" && drafts.some((item) => item.id !== current.id && item.enabled
            && item.protocol !== "mock" && item.protocol !== "chatgpt") && <details className="provider-advanced">
            <summary><ChevronDown size={12} /> Allowed fallback connections</summary>
            <p className="test-result">Only checked connections may receive this conversation after a temporary provider failure.</p>
            {drafts.filter((item) => item.id !== current.id && item.enabled && item.protocol !== "mock" && item.protocol !== "chatgpt").map((item) => {
              const ids = current.fallbackProviderIds ?? [];
              return <label className="archive-row" key={item.id}>
                <input type="checkbox" checked={ids.includes(item.id)} onChange={(event) => update({
                  changedFallbacks: true,
                  fallbackProviderIds: event.target.checked ? [...ids, item.id] : ids.filter((id) => id !== item.id),
                })} />
                <span>{item.label} · {item.model}</span>
              </label>;
            })}
          </details>}
          <details className="provider-advanced" open={custom || undefined}>
            <summary><ChevronDown size={12} /> Connection details</summary>
            <div className="form-grid">
              <label className="mini-field">
                <span>Display name</span>
                <input value={current.label} onChange={(e) => update({ label: e.target.value })} />
              </label>
              <label className="mini-field">
                <span>Model ID</span>
                <div className="input-with-action">
                  <input
                    value={current.model}
                    list={`models-${current.id}`}
                    onChange={(e) => update({ model: e.target.value, modelLabel: e.target.value, profile: undefined })}
                    placeholder={preset?.defaultModel || "model-id"}
                  />
                  <datalist id={`models-${current.id}`}>
                    {[...new Set([...current.models, ...(preset?.models ?? [])])].map((m) => <option key={m} value={m} />)}
                  </datalist>
                  <button className="ghost-mini" onClick={() => void fetchModels()} disabled={fetchingModels} title="Fetch models">
                    <RefreshCw size={11} className={classNames(fetchingModels && "spin")} />
                  </button>
                </div>
              </label>
              {custom && (
                <label className="mini-field">
                  <span>Model display name</span>
                  <input value={current.modelLabel ?? ""} onChange={(e) => update({ modelLabel: e.target.value })} placeholder="DeepSeek V4" />
                </label>
              )}
              {current.protocol === "openai" && (
                <div className="mini-field span-2">
                  <span>Compatibility mode</span>
                  <CustomSelect
                    size="sm"
                    ariaLabel="Compatibility mode"
                    value={current.apiMode ?? "chat_completions"}
                    options={[
                      { value: "chat_completions", label: "Chat Completions — most services" },
                      { value: "responses", label: "Responses API — newer OpenAI models" },
                    ]}
                    onChange={(val) => update({ apiMode: val as "chat_completions" | "responses" })}
                  />
                </div>
              )}
              {current.protocol === "openai" && (
                <div className="mini-field span-2">
                  <span>Wire profile</span>
                  <CustomSelect
                    size="sm"
                    ariaLabel="Wire profile"
                    value={current.wireOverride ?? ""}
                    options={[
                      { value: "", label: "Automatic by endpoint" },
                      { value: "compatible", label: "OpenAI-compatible" },
                      { value: "deepseek", label: "DeepSeek-compatible reasoning" },
                    ]}
                    onChange={(val) => update({ wireOverride: (val || undefined) as PublicProvider["wireOverride"], profile: undefined })}
                  />
                </div>
              )}
              <label className={classNames("mini-field", !custom && "span-2")}>
                <span>API address</span>
                <input
                  value={current.baseUrl ?? ""}
                  onChange={(e) => update({ baseUrl: e.target.value, profile: undefined })}
                  placeholder={preset?.baseUrl ?? "https://api.example.com/v1"}
                  spellCheck={false}
                />
              </label>
              <label className="mini-field span-2">
                <span>Context limit</span>
                <input
                  value={current.contextWindow ?? ""}
                  inputMode="numeric"
                  onChange={(e) => update({ contextWindow: Number(e.target.value.replace(/\D/g, "")) || undefined })}
                  placeholder="Automatic from the model catalogue"
                />
              </label>
            </div>
          </details>

          <div className="provider-toggles">
            <label className="toggle">
              <input type="checkbox" checked={current.enabled} onChange={(e) => {
                const enabled = e.target.checked;
                update({ enabled });
                if (!enabled && defaultId === current.id) {
                  const next = drafts.find((p) => p.id !== current.id && p.enabled);
                  if (next) setDefaultId(next.id);
                }
              }} />
              <span>Enabled</span>
            </label>
            <label className="toggle">
              <input type="checkbox" checked={defaultId === current.id} disabled={!current.enabled} onChange={(e) => { if (e.target.checked) setDefaultId(current.id); }} />
              <span>Use as default</span>
            </label>
            {drafts.length > 1 && (
              <button className="ghost-mini danger" onClick={() => {
                const next = drafts.filter((p) => p.id !== current.id);
                setDrafts(next);
                selectProvider("");
                if (defaultId === current.id) setDefaultId(next.find((item) => item.enabled)?.id ?? "");
              }}>
                <Trash2 size={12} /> Remove connection
              </button>
            )}
          </div>

        </div>
      )}
    </>
  ) : null;

  return (
    <div className="settings-page">
      <div className="settings-body">
        <aside className="settings-nav">
          <div className="settings-navigation-head">
            <button className="settings-back" aria-label="Back to workspace" title="Back to workspace" onClick={props.onClose}><ArrowLeft size={17} /></button>
            <strong>Settings</strong>
          </div>
          <label className="settings-search">
            <Search size={14} aria-hidden="true" />
            <input placeholder="Find a section" aria-label="Find a settings section" value={settingsSearch}
              onChange={(event) => setSettingsSearch(event.target.value)} />
          </label>
          <nav className="settings-sections" aria-label="Settings sections">
            {NAV_GROUPS.map((group) => {
              const matches = group.flatMap((id) => {
                const item = NAV_ITEMS.find((entry) => entry.id === id)!;
                return item.label.toLowerCase().includes(settingsSearch.trim().toLowerCase()) ? [item] : [];
              });
              return matches.length > 0 && (
                <div className="settings-nav-group" key={group[0]}>
                  {matches.map(({ id, label, Icon }) => (
                    <button key={id} className={classNames("settings-section", section === id && "active")}
                      aria-current={section === id ? "page" : undefined} onClick={() => goTo(id)}
                      title={label} aria-label={label}>
                      <Icon size={15} aria-hidden="true" /><span>{label}</span>
                    </button>
                  ))}
                </div>
              );
            })}
          </nav>
        </aside>

        <main className="settings-content">
          <div key={section} className="settings-section-stage morph-enter">
          <header className="settings-pane-head">
            <h1 className="settings-title">{currentSection.label}</h1>
            <div className="settings-actions">
              {section === "providers" && props.onOpenWelcome && (
                <button className="ghost-mini" onClick={props.onOpenWelcome} disabled={busy}><SlidersHorizontal size={13} /> Quick setup</button>
              )}
              {section === "providers" && (
                <button className="ghost-mini" onClick={() => void importOpenCode()} disabled={busy}><Download size={13} /> Import OpenCode</button>
              )}
              {(section === "general" || section === "providers") && (
                <button className="primary-mini" onClick={() => void save()} disabled={busy || !drafts.length}>{busy ? "Saving…" : "Save changes"}</button>
              )}
              {section === "routing" && (
                <button className="primary-mini" onClick={() => {
                  void api.saveRoutes(routes)
                    .then(setRoutes)
                    .then(() => api.savePlan(planLimits))
                    .then(() => api.saveBotRouting(botRouting))
                    .then((res) => {
                      if (res.routing) setBotRouting(res.routing);
                      if (res.autoDefaults) setBotAutoDefaults(res.autoDefaults);
                    })
                    .then(() => api.usageWindow().then(setUsageWindow).catch(() => undefined))
                    .then(() => props.onToast("Routing & guardrails saved", "success"))
                    .catch((err) => props.onToast(err instanceof Error ? err.message : String(err), "error"));
                }}>Save routing</button>
              )}
            </div>
          </header>
          {section === "general" && (
            <section className="settings-panel">
              <h2 className="settings-group-title">Execution defaults</h2>
              <div className="settings-group settings-defaults">
                <div className="settings-choice">
                  <div className="settings-choice-copy">
                    <span>Default connection</span>
                    <small>Primary provider and model used when starting a new session.</small>
                  </div>
                  <div style={{ minWidth: 200 }}>
                    <CustomSelect
                      size="sm"
                      ariaLabel="Default connection"
                      value={defaultId}
                      options={drafts.filter((p) => p.enabled).map((p) => ({ value: p.id, label: p.label }))}
                      onChange={(val) => setDefaultId(val)}
                    />
                  </div>
                </div>
                <div className="settings-choice">
                  <div className="settings-choice-copy">
                    <span>Thinking depth</span>
                    <small>Default reasoning budget before per-prompt overrides.</small>
                  </div>
                  <div style={{ minWidth: 160 }}>
                    <CustomSelect
                      size="sm"
                      ariaLabel="Thinking depth"
                      value={effort}
                      options={EFFORTS.map((e) => ({ value: e.value, label: e.label }))}
                      onChange={(val) => setEffort(val as Effort)}
                    />
                  </div>
                </div>
                <label className="settings-choice">
                  <div className="settings-choice-copy">
                    <span>Parallel workers</span>
                    <small>Maximum concurrent subagents allowed during Ultracode runs (1–64).</small>
                  </div>
                  <input type="number" min={1} max={64} value={concurrency} onChange={(e) => setConcurrency(Number(e.target.value))} />
                </label>
              </div>

              <h2 className="settings-group-title" style={{ marginTop: 26 }}>App updates</h2>
              <div className="settings-group settings-updates">
                <div className="settings-row">
                  <div>
                    <b>
                      Chorux v{updateStatus?.currentVersion ?? "0.3.0"}{" "}
                      <span className={classNames("provider-list-status", updateStatus?.updateAvailable ? "is-default" : "")}>
                        {updateStatus?.updateAvailable && updateStatus.latestVersion
                          ? `v${updateStatus.latestVersion} available`
                          : updateStatus?.checkedAt ? "Up to date" : "Auto-checks hourly"}
                      </span>
                    </b>
                    <span>
                      {updateStatus?.updateAvailable && updateStatus.assetName
                        ? `Installer ready (${updateStatus.assetName}${updateStatus.assetSize ? ` · ${(updateStatus.assetSize / (1024 * 1024)).toFixed(1)} MB` : ""}).`
                        : "Automatically checks GitHub Releases every hour for new desktop builds."}
                      {updateStatus?.checkedAt ? ` Last checked ${formatDateTime(updateStatus.checkedAt)}.` : ""}
                    </span>
                  </div>
                  <div className="settings-update-actions">
                    <button
                      type="button"
                      className="ghost-mini"
                      disabled={checkingUpdate || (Boolean(installPhase) && installPhase !== "idle" && installPhase !== "error")}
                      onClick={() => void handleCheckUpdates()}
                    >
                      {checkingUpdate ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
                      {checkingUpdate ? "Checking…" : "Check for updates now"}
                    </button>
                    {updateStatus?.updateAvailable && (
                      <button
                        type="button"
                        className="primary-mini"
                        disabled={Boolean(installPhase) && installPhase !== "idle" && installPhase !== "error"}
                        onClick={() => void handleInstallUpdate()}
                      >
                        {installPhase === "downloading" || installPhase === "verifying" || installPhase === "installing" || installPhase === "restarting"
                          ? <Loader2 size={12} className="spin" />
                          : <Download size={12} />}
                        {installPhase === "downloading"
                          ? `Downloading ${updateStatus.install.percent ?? 0}%`
                          : installPhase === "verifying" ? "Verifying…"
                          : installPhase === "installing" ? "Installing…"
                          : installPhase === "restarting" ? "Restarting…"
                          : `Install v${updateStatus.latestVersion}`}
                      </button>
                    )}
                  </div>
                </div>
                {(updateStatus?.install.message || updateStatus?.install.error) && updateStatus.install.phase !== "idle" && (
                  <div className={classNames("settings-update-progress", updateStatus.install.phase === "error" && "error")}>
                    <span>{updateStatus.install.error || updateStatus.install.message}</span>
                    {updateStatus.install.phase === "downloading" && typeof updateStatus.install.percent === "number" && (
                      <div className="settings-update-bar">
                        <div style={{ width: `${updateStatus.install.percent}%` }} />
                      </div>
                    )}
                  </div>
                )}
              </div>

              {props.activeId && (
                <>
                  <h2 className="settings-group-title" style={{ marginTop: 26 }}>Migration &amp; Skill Studio</h2>
                  <div className="settings-group">
                    <div className="settings-row">
                      <div>
                        <b>Import from Claude Code / Cursor</b>
                        <span>Bring over project instructions (<code>CLAUDE.md</code>, <code>.cursorrules</code>), local skills, and MCP configs cleanly.</span>
                        {ecoScan && (
                          <div className="ecosystem-import-chips">
                            <span>Rules: {ecoScan.rules.length} ({ecoScan.rules.filter((r) => !r.imported).length} new)</span>
                            <span>Skills: {ecoScan.skills.length} ({ecoScan.skills.filter((s) => !s.alreadyInstalled).length} new)</span>
                            <span>MCP: {ecoScan.mcp.length} ({ecoScan.mcp.filter((m) => m.status === "new").length} new)</span>
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        className="ghost-mini"
                        disabled={ecoImporting}
                        onClick={() => void handleEcosystemImport()}
                      >
                        {ecoImporting ? <Loader2 size={12} className="spin" /> : <PackageOpen size={12} />}
                        {ecoImporting ? "Importing…" : "Import detected"}
                      </button>
                    </div>
                    {props.onOpenSkillStudio && (
                      <div className="settings-row">
                        <div>
                          <b>Save active session as a Skill</b>
                          <span>Turn recent prompts, shell commands, and verification steps into a reusable <code>SKILL.md</code>.</span>
                        </div>
                        <button
                          type="button"
                          className="ghost-mini"
                          onClick={() => { props.onClose(); props.onOpenSkillStudio?.(); }}
                        >
                          <Zap size={12} /> Open Skill Studio
                        </button>
                      </div>
                    )}
                  </div>
                </>
              )}
            </section>
          )}

          {section === "providers" && (
            <ProviderDirectory
              providers={drafts}
              presets={data.presets}
              selected={selected}
              defaultId={defaultId}
              editorRow={editorRow}
              editor={providerEditor}
              showAll={showAllProviders}
              onShowAll={() => setShowAllProviders((value) => !value)}
              onSelect={selectProvider}
              onConnect={addFromPreset}
            />
          )}

          {section === "permissions" && (
            <section className="settings-panel">
              <h2 className="settings-group-title">Default execution policy</h2>
              <div className="permission-list settings-permissions">
                {PERMISSION_LEVELS.map(({ value, label, hint, Icon, danger }) => (
                  <button
                    key={value}
                    className={classNames("permission-card", defaultPermissions === value && "active", danger && "danger")}
                    title={hint} aria-description={hint} aria-pressed={defaultPermissions === value}
                    onClick={() => {
                      void api.savePermissions(value).then(() => setDefaultPermissions(value))
                        .catch((err) => props.onToast(err instanceof Error ? err.message : String(err), "error"));
                    }}
                  >
                    <span className={classNames("permission-icon-well", danger && "danger")}>
                      <Icon size={16} className={classNames("permission-bare", danger && "danger")} />
                    </span>
                    <span className="permission-text">
                      <span className="permission-title-row">
                        <b>{label}</b>
                        {danger && <em className="permission-danger-pill">No confirmations</em>}
                      </span>
                      <span className="permission-hint">{hint}</span>
                    </span>
                    {defaultPermissions === value && <span className="permission-check-badge"><Check size={12} /></span>}
                  </button>
                ))}
              </div>
              {props.activeId && <ProjectPolicySettings key={props.activeId} sessionId={props.activeId}
                providers={data?.settings.providers ?? []} />}
              <h2 className="settings-group-title" style={{ marginTop: 26 }}>Desktop notifications</h2>
              <div className="settings-group">
                <div className="settings-row">
                  <div>
                    <b>
                      Chorux notifications
                      {" "}
                      <span className={classNames("provider-list-status", notifStatus === "granted" ? "is-default" : notifStatus === "denied" ? "is-warn" : "")}>
                        {notifStatus === "granted" ? "Allowed" : notifStatus === "denied" ? "Denied" : notifStatus === "unsupported" ? "Unavailable" : "Ready"}
                      </span>
                    </b>
                    <span>Turn completion, approvals, Bot Watch alerts, and Notify tool messages use native OS notifications with Chorux's icon.</span>
                  </div>
                  <button
                    className="ghost-mini"
                    disabled={notifBusy || notifStatus === "unsupported"}
                    onClick={() => {
                      setNotifBusy(true);
                      void sendSampleChoruxNotification().then(async (ok) => {
                        setNotifStatus(await desktopNotificationStatus());
                        props.onToast(
                          ok ? "Chorux notification sent." : "Notifications are blocked in OS or browser settings.",
                          ok ? "success" : "error",
                        );
                      }).finally(() => setNotifBusy(false));
                    }}
                  >
                    {notifBusy ? "Sending…" : "Send Chorux notification"}
                  </button>
                </div>
              </div>
              {macPermissions?.macOS && (
                <>
                  <h2 className="settings-group-title" style={{ marginTop: 26 }}>macOS system permissions</h2>
                  <div className="settings-group">
                    <div className="settings-row">
                      <div><b>Browser runtime</b><span>{macPermissions.browser ? "Chrome, Chromium or Edge available" : "Chrome, Chromium or Edge required"}</span></div>
                    </div>
                    {macPermissions.items?.length ? macPermissions.items.map((item) => {
                      const effectiveStatus = item.id === "notifications" && notifStatus === "granted"
                        ? "granted"
                        : item.id === "notifications" && notifStatus === "denied"
                          ? "denied"
                          : item.status;
                      return (
                        <div className="settings-row" key={item.id}>
                          <div>
                            <b>
                              {item.label}
                              {" "}
                              <span className={classNames("provider-list-status", effectiveStatus === "granted" ? "is-default" : effectiveStatus === "denied" ? "is-warn" : "")}>
                                {effectiveStatus === "granted" ? "Allowed" : effectiveStatus === "denied" ? "Action needed" : "On demand"}
                              </span>
                            </b>
                            <span>{item.detail}</span>
                          </div>
                          <button
                            className="ghost-mini"
                            onClick={() => void api.openMacPermissions(item.settingsPane).catch((error) => props.onToast(error.message, "error"))}
                          >
                            Open System Settings
                          </button>
                        </div>
                      );
                    }) : (
                      <>
                        <div className="settings-row">
                          <div><b>Screen Recording</b><span>{macPermissions.screenRecording ? "Allowed" : "Grant in macOS to capture the desktop"}</span></div>
                          <button className="ghost-mini" onClick={() => void api.openMacPermissions("screen").catch((error) => props.onToast(error.message, "error"))}>Open System Settings</button>
                        </div>
                        <div className="settings-row">
                          <div><b>Full Disk Access</b><span>Access to protected files and folders</span></div>
                          <button className="ghost-mini" onClick={() => void api.openMacPermissions("files").catch((error) => props.onToast(error.message, "error"))}>Open System Settings</button>
                        </div>
                      </>
                    )}
                  </div>
                </>
              )}

              <h2 className="settings-group-title" style={{ marginTop: 26 }}>Trusted folders outside workspace</h2>
              <div className="settings-group">
                <div className="settings-row">
                  <div style={{ flex: 1 }}>
                    <b>Grant extra directory read/write access</b>
                    <span>Commands and edits inside these folders bypass outside-workspace blockers (still respects Seatbelt).</span>
                    <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                      <input
                        value={newTrustedInput}
                        onChange={(e) => setNewTrustedInput(e.target.value)}
                        placeholder="~/Projects/shared or /Users/..."
                        style={{ flex: 1 }}
                      />
                      <button
                        type="button"
                        className="ghost-mini"
                        onClick={async () => {
                          const picked = await pickExtensionFolder("plugin").catch(() => undefined);
                          if (!picked) return;
                          const res = await api.addTrustedPath(picked);
                          setTrustedPaths(res.trustedPaths ?? []);
                          props.onToast(`Trusted folder added: ${picked}`, "success");
                        }}
                      >
                        <FolderOpen size={12} /> Browse
                      </button>
                      <button
                        type="button"
                        className="primary-mini"
                        disabled={!newTrustedInput.trim()}
                        onClick={async () => {
                          try {
                            const res = await api.addTrustedPath(newTrustedInput.trim());
                            setTrustedPaths(res.trustedPaths ?? []);
                            setNewTrustedInput("");
                          } catch (err) {
                            props.onToast(err instanceof Error ? err.message : String(err), "error");
                          }
                        }}
                      >
                        Add
                      </button>
                    </div>
                  </div>
                </div>
                {trustedPaths.map((dirPath) => (
                  <div className="settings-row" key={dirPath}>
                    <div><code>{dirPath}</code></div>
                    <button
                      type="button"
                      className="ghost-mini danger"
                      onClick={() => void api.removeTrustedPath(dirPath).then((res) => setTrustedPaths(res.trustedPaths ?? []))}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>

              <h2 className="settings-group-title" style={{ marginTop: 26 }}>Always-allow tool rules</h2>
              <div className="settings-group">
                <div className="settings-row">
                  <div style={{ flex: 1 }}>
                    <b>Saved auto-approval rules</b>
                    <span>Patterns like <code>Bash(bun test:*)</code>, <code>WebFetch(github.com)</code>, or <code>MacAutomation</code>.</span>
                    <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                      <input
                        value={newRulePattern}
                        onChange={(e) => setNewRulePattern(e.target.value)}
                        placeholder="Bash(git status:*)"
                        style={{ flex: 1 }}
                      />
                      <button
                        type="button"
                        className="primary-mini"
                        disabled={!newRulePattern.trim()}
                        onClick={async () => {
                          try {
                            const res = await api.addPermissionRule(newRulePattern.trim(), "global", props.defaultCwd);
                            setAllowRules(res.rules ?? []);
                            setNewRulePattern("");
                          } catch (err) {
                            props.onToast(err instanceof Error ? err.message : String(err), "error");
                          }
                        }}
                      >
                        Add rule
                      </button>
                    </div>
                  </div>
                </div>
                {allowRules.map((rule) => (
                  <div className="settings-row" key={rule.id}>
                    <div>
                      <b><code>{rule.pattern}</code></b>
                      <span>{rule.scope}{rule.note ? ` · ${rule.note}` : ""}</span>
                    </div>
                    <button
                      type="button"
                      className="ghost-mini danger"
                      onClick={() => void api.removePermissionRule(rule.id).then((res) => setAllowRules(res.rules ?? []))}
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {section === "mcp" && <McpSettingsPanel cwd={props.defaultCwd ?? "."} onToast={props.onToast} />}

          {section === "hooks" && <HooksSettingsPanel cwd={props.defaultCwd ?? "."} onToast={props.onToast} />}

          {section === "routing" && (
            <section className="settings-panel">
              <h2 className="settings-group-title">Mixer presets</h2>
              <div className="route-presets">
                <button type="button" className="route-preset-card" onClick={() => applyRoutingPreset("balanced")}>
                  <b>Balanced</b>
                  <span>Flagship model plans &amp; reviews; fast flash model executes &amp; verifies.</span>
                </button>
                <button type="button" className="route-preset-card" onClick={() => applyRoutingPreset("economy")}>
                  <b>Speed / Economy</b>
                  <span>Flash models handle coding &amp; checks; stronger model steps in as Advisor only.</span>
                </button>
                <button type="button" className="route-preset-card" onClick={() => applyRoutingPreset("quality")}>
                  <b>Max Quality</b>
                  <span>Highest-reasoning flagship model across planning, editing, checks, and review.</span>
                </button>
              </div>

              <h2 className="settings-group-title" style={{ marginTop: 22 }}>Role routing</h2>
              <div className="settings-group settings-route-list">
                {Object.keys(ROUTE_HINTS).map((slot) => {
                  const current = routes[slot]?.model ?? "";
                  const open = routePicker === slot;
                  const q = routeQuery.trim().toLowerCase();
                  const groups: Array<{ label: string; models: string[]; providerId?: string }> = [];
                  if (recentModels.length) groups.push({ label: "Recent", models: recentModels });
                  for (const p of data.settings.providers.filter((x) => x.enabled)) {
                    groups.push({ label: p.label, models: p.models ?? [], providerId: p.id });
                  }
                  return (
                    <div className="route-row" key={slot}>
                      <div className="route-text">
                        <b>{ROUTE_LABELS[slot] ?? slot}</b>
                        <span>{ROUTE_HINTS[slot]}</span>
                      </div>
                      <div className="route-controls">
                        {current && (
                          <div style={{ minWidth: 138 }}>
                            <CustomSelect
                              size="sm"
                              ariaLabel={`${ROUTE_LABELS[slot] ?? slot} reasoning`}
                              value={routes[slot].effort ?? ""}
                              options={[
                                { value: "", label: "Default reasoning" },
                                ...EFFORTS.filter((e) => e.value !== "ultracode").map((e) => ({ value: e.value, label: e.label })),
                              ]}
                              onChange={(val) => {
                                const nextEffort = val as Effort | "";
                                setRoutes((previous) => ({ ...previous, [slot]: { ...previous[slot], effort: nextEffort || undefined } }));
                              }}
                            />
                          </div>
                        )}
                        <div className="route-picker">
                          <button className={classNames("route-current", open && "active")} onClick={() => { setRoutePicker(open ? null : slot); setRouteQuery(""); }}>
                            <span>{current || "session default"}</span>
                            <ChevronDown size={13} className={classNames("chev", open && "chev-open")} />
                          </button>
                          {open && (
                            <div className="route-menu">
                              <input
                                autoFocus value={routeQuery}
                                placeholder="Search models…"
                                onChange={(e) => setRouteQuery(e.target.value)}
                                onKeyDown={(e) => { if (e.key === "Escape") setRoutePicker(null); }}
                              />
                              {current && (
                                <button className="route-option muted" onClick={() => { void pickSlot(slot, "", undefined); }}>
                                  <span>session default</span>
                                </button>
                              )}
                              {groups.map((g) => {
                                const models = g.models.filter((m) => !q || m.toLowerCase().includes(q));
                                if (!models.length) return null;
                                return (
                                  <div key={`${slot}-${g.label}`}>
                                    <div className="route-group">{g.label}</div>
                                    {models.slice(0, q ? 60 : 12).map((m) => (
                                      <button key={`${g.label}-${m}`} className={classNames("route-option", m === current && "active")} onClick={() => { void pickSlot(slot, m, g.providerId); }}>
                                        <span>{m}</span>
                                      </button>
                                    ))}
                                  </div>
                                );
                              })}
                              {!q && groups.every((g) => !g.models.length) && (
                                <div className="route-empty">No models yet — add a provider key first.</div>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              <h2 className="settings-group-title" style={{ marginTop: 26 }}>Bot multi-model orchestration</h2>
              <div className="settings-group">
                <div className="settings-row">
                  <div>
                    <b>Default tier strategy</b>
                    <span>Route mechanical clicks to free/flash models while keeping writing &amp; planning strong. Can also be changed in bot chat.</span>
                  </div>
                  <div className="spend-presets">
                    {([
                      { id: "balanced", label: "Balanced (Auto)" },
                      { id: "economy", label: "Economy" },
                      { id: "quality", label: "Quality" },
                      { id: "single", label: "Single model" },
                      { id: "custom", label: "Custom" },
                    ] as Array<{ id: BotRoutingMode; label: string }>).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        className={classNames("ghost-mini", botRouting.mode === m.id && "active")}
                        onClick={() => setBotRouting((prev) => ({ ...prev, mode: m.id }))}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                </div>

                {([
                  { tier: "mechanical", label: "Browser, clicks & routines", hint: "Browser actions, checks, status scans, background pulses" },
                  { tier: "creative", label: "Writing, posts & analysis", hint: "Threads, news digests, drafts, research synthesis" },
                  { tier: "orchestrator", label: "Chief strategy & delegation", hint: "Team planning, complex audits, multi-bot orchestration" },
                ] as Array<{ tier: BotModelTier; label: string; hint: string }>).map(({ tier, label, hint }) => {
                  const enabledProviders = data.settings.providers.filter((p) => p.enabled);
                  const modelOptions: Array<{ value: string; label: string }> = [
                    {
                      value: "",
                      label: `Auto${botAutoDefaults[tier]?.model ? ` (${botAutoDefaults[tier]!.model})` : ""}`,
                    },
                  ];
                  for (const p of enabledProviders) {
                    for (const m of (p.models?.length ? p.models : p.model ? [p.model] : [])) {
                      modelOptions.push({ value: `${p.id}::${m}`, label: `${p.label} · ${m}` });
                    }
                  }
                  const bound = botRouting[tier];
                  const selectedVal = bound?.model
                    ? (modelOptions.find((o) => o.value === `${bound.providerId ?? ""}::${bound.model}` || o.value.endsWith(`::${bound.model}`))?.value ?? "")
                    : "";
                  return (
                    <div className="settings-row" key={tier}>
                      <div>
                        <b>{label}</b>
                        <span>{hint}</span>
                      </div>
                      <div style={{ minWidth: 230 }}>
                        <CustomSelect
                          size="sm"
                          ariaLabel={label}
                          value={selectedVal}
                          options={modelOptions}
                          onChange={(val) => {
                            if (!val) {
                              setBotRouting((prev) => ({ ...prev, [tier]: undefined }));
                              return;
                            }
                            const sepIdx = val.indexOf("::");
                            const providerId = sepIdx > 0 ? val.slice(0, sepIdx) : undefined;
                            const model = sepIdx >= 0 ? val.slice(sepIdx + 2) : val;
                            setBotRouting((prev) => ({
                              ...prev,
                              mode: prev.mode === "single" ? "custom" : prev.mode,
                              [tier]: { providerId, model },
                            }));
                          }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              <h2 className="settings-group-title" style={{ marginTop: 26 }}>Background bot guardrails</h2>
              <div className="settings-group">
                {usageWindow?.today && (
                  <div className="spend-summary-grid">
                    <div className="spend-stat">
                      <span>Today</span>
                      <strong>{(usageWindow.today.tokens / 1_000_000).toFixed(2)}M tok</strong>
                      <small>${usageWindow.today.costUsd.toFixed(2)} est · {usageWindow.today.requests} req</small>
                    </div>
                    <div className="spend-stat">
                      <span>Last 5h</span>
                      <strong>{(usageWindow.fiveHour.tokens / 1_000_000).toFixed(2)}M tok</strong>
                      <small>${usageWindow.fiveHour.costUsd.toFixed(2)} est{usageWindow.fiveHour.limit ? ` · cap ${(usageWindow.fiveHour.limit / 1_000_000).toFixed(1)}M` : ""}</small>
                    </div>
                    <div className="spend-stat">
                      <span>Last 7 days</span>
                      <strong>{(usageWindow.week.tokens / 1_000_000).toFixed(2)}M tok</strong>
                      <small>${usageWindow.week.costUsd.toFixed(2)} est{usageWindow.week.limit ? ` · cap ${(usageWindow.week.limit / 1_000_000).toFixed(1)}M` : ""}</small>
                    </div>
                  </div>
                )}

                <div className="settings-row">
                  <div>
                    <b>Scope &amp; when limit reached</b>
                    <span>Interactive Chorux chats stay unblocked by default. Auto-downgrade keeps bots finishing on your cheapest/free model.</span>
                  </div>
                  <div className="spend-presets" style={{ flexDirection: "column", alignItems: "flex-end", gap: 6 }}>
                    <div className="spend-presets">
                      {([
                        { id: "bots_only", label: "Bots only (Recommended)" },
                        { id: "all", label: "All sessions" },
                      ] as const).map((sc) => (
                        <button
                          key={sc.id}
                          type="button"
                          className={classNames("ghost-mini", (planLimits.limitScope ?? "bots_only") === sc.id && "active")}
                          onClick={() => setPlanLimits((prev) => ({ ...prev, limitScope: sc.id }))}
                        >
                          {sc.label}
                        </button>
                      ))}
                    </div>
                    <div className="spend-presets">
                      {([
                        { id: "downgrade", label: "Auto-downgrade to economy" },
                        { id: "warn", label: "Warn only" },
                        { id: "pause", label: "Pause bots" },
                      ] as const).map((act) => (
                        <button
                          key={act.id}
                          type="button"
                          className={classNames("ghost-mini", (planLimits.limitAction ?? "downgrade") === act.id && "active")}
                          onClick={() => setPlanLimits((prev) => ({
                            ...prev,
                            limitAction: act.id,
                            pauseBotsOnLimit: act.id === "pause",
                          }))}
                        >
                          {act.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="settings-row">
                  <div>
                    <b>Daily bot token budget</b>
                    <span>Soft token threshold per day for background bots (e.g. switch to free model after 30M tokens).</span>
                  </div>
                  <div className="spend-presets">
                    <button
                      type="button"
                      className={classNames("ghost-mini", !planLimits.dailyBotTokenLimit && "active")}
                      onClick={() => setPlanLimits((prev) => ({ ...prev, dailyBotTokenLimit: null }))}
                    >
                      Off
                    </button>
                    {[15_000_000, 30_000_000, 60_000_000].map((v) => (
                      <button
                        key={v}
                        type="button"
                        className={classNames("ghost-mini", planLimits.dailyBotTokenLimit === v && "active")}
                        onClick={() => setPlanLimits((prev) => ({ ...prev, dailyBotTokenLimit: prev.dailyBotTokenLimit === v ? null : v }))}
                      >
                        {v / 1_000_000}M tok
                      </button>
                    ))}
                  </div>
                </div>

                <div className="settings-row">
                  <div>
                    <b>Optional USD ceiling</b>
                    <span>Optional estimated USD limit (mostly for pay-per-token keys; leave Off on subscriptions).</span>
                  </div>
                  <div className="spend-presets">
                    <button
                      type="button"
                      className={classNames("ghost-mini", !planLimits.dailyUsdLimit && "active")}
                      onClick={() => setPlanLimits((prev) => ({ ...prev, dailyUsdLimit: null }))}
                    >
                      Off
                    </button>
                    {[10, 25, 50].map((v) => (
                      <button
                        key={v}
                        type="button"
                        className={classNames("ghost-mini", planLimits.dailyUsdLimit === v && "active")}
                        onClick={() => setPlanLimits((prev) => ({ ...prev, dailyUsdLimit: prev.dailyUsdLimit === v ? null : v }))}
                      >
                        ${v}
                      </button>
                    ))}
                    <div className="plan-inputs">
                      <input
                        value={planLimits.dailyUsdLimit ?? ""}
                        placeholder="Off"
                        inputMode="decimal"
                        onChange={(e) => {
                          const raw = e.target.value.replace(/[^0-9.]/g, "");
                          const num = Number(raw);
                          setPlanLimits((prev) => ({ ...prev, dailyUsdLimit: raw && Number.isFinite(num) && num > 0 ? num : null }));
                        }}
                      />
                    </div>
                  </div>
                </div>

                <div className="settings-row">
                  <div>
                    <b>Per-routine caps</b>
                    <span>Limits for each scheduled bot routine: max USD, max tokens, and max steps.</span>
                  </div>
                  <div className="plan-inputs">
                    <input
                      value={planLimits.botRunUsdLimit ?? ""}
                      placeholder="USD/run (2)"
                      title="Max USD per scheduled bot run"
                      inputMode="decimal"
                      onChange={(e) => {
                        const raw = e.target.value.replace(/[^0-9.]/g, "");
                        const num = Number(raw);
                        setPlanLimits((prev) => ({ ...prev, botRunUsdLimit: raw && Number.isFinite(num) && num > 0 ? num : undefined }));
                      }}
                    />
                    <input
                      value={planLimits.botRunTokenLimit ?? ""}
                      placeholder="tok/run (2M)"
                      title="Max tokens per scheduled bot run"
                      inputMode="numeric"
                      onChange={(e) => setPlanLimits((prev) => ({ ...prev, botRunTokenLimit: Number(e.target.value.replace(/\D/g, "")) || undefined }))}
                    />
                    <input
                      value={planLimits.botMaxTurns ?? ""}
                      placeholder="steps (35)"
                      title="Max steps per scheduled bot run"
                      inputMode="numeric"
                      onChange={(e) => setPlanLimits((prev) => ({ ...prev, botMaxTurns: Number(e.target.value.replace(/\D/g, "")) || undefined }))}
                    />
                  </div>
                </div>

                <div className="settings-row">
                  <div>
                    <b>Guardrail options</b>
                    <span>Control threshold enforcement and standard-effort defaults for scheduled routines.</span>
                  </div>
                  <div className="spend-toggles">
                    <label className="spend-check">
                      <input
                        type="checkbox"
                        checked={planLimits.enforceLimits !== false}
                        onChange={(e) => setPlanLimits((prev) => ({ ...prev, enforceLimits: e.target.checked }))}
                      />
                      <span>Enable guardrails</span>
                    </label>
                    <label className="spend-check" title="Use standard effort and verified SubQ Savant Free for routine OpenCode DeepSeek Flash work when available">
                      <input
                        type="checkbox"
                        checked={planLimits.botEconomyMode !== false}
                        onChange={(e) => setPlanLimits((prev) => ({ ...prev, botEconomyMode: e.target.checked }))}
                      />
                      <span>Routine economy defaults</span>
                    </label>
                  </div>
                </div>

                <div className="settings-row">
                  <div><b>Token windows (5h / week)</b><span>Token thresholds for 5-hour and weekly usage rings</span></div>
                  <div className="plan-inputs">
                    <input value={planLimits.tokens5h ?? ""} placeholder="5h" inputMode="numeric"
                      onChange={(e) => setPlanLimits((prev) => ({ ...prev, tokens5h: Number(e.target.value.replace(/\D/g, "")) || undefined }))} />
                    <input value={planLimits.tokensWeek ?? ""} placeholder="week" inputMode="numeric"
                      onChange={(e) => setPlanLimits((prev) => ({ ...prev, tokensWeek: Number(e.target.value.replace(/\D/g, "")) || undefined }))} />
                  </div>
                </div>

                {(usageWindow?.topSpenders?.length ?? 0) > 0 && (
                  <div className="spend-top-list">
                    <div className="spend-top-head">Top consumers · last 7 days</div>
                    {usageWindow!.topSpenders!.map((item) => (
                      <div key={item.sessionId} className="spend-top-row">
                        <span className="spend-top-title" title={item.title}>{item.title}</span>
                        <span className="spend-top-meta">
                          {(item.tokens / 1_000_000).toFixed(1)}M tok · {item.requests} req · <b>${item.costUsd.toFixed(2)}</b>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>


            </section>
          )}

          {section === "persona" && (props.activeId ? (
            <PersonaSection sessionId={props.activeId} onToast={props.onToast} />
          ) : (
            <div className="settings-panel-empty">Open a session to edit its project persona.</div>
          ))}

          {section === "skillpacks" && (props.activeId ? (
            <SkillPacksSection key={props.activeId} sessionId={props.activeId} skills={props.extensions?.skills ?? []} onToast={props.onToast} onChanged={props.onConfigChanged} />
          ) : (
            <div className="settings-panel-empty">Open a chat to manage its workspace skills.</div>
          ))}

          {section === "integrations" && (
            <div className="settings-section-stack">
              <div className="settings-panel-header">
                <h3>Bot Accounts & Local Connectors</h3>
              </div>
              <ConnectorsPanel onOpenInAppBrowserLogin={props.onOpenInAppBrowserLogin} />
              <div className="settings-panel-divider" />
              <div className="settings-panel-header">
                <h3>Workspace Tool Integrations</h3>
              </div>
              {props.activeId
                ? <IntegrationsPanel key={props.activeId} sessionId={props.activeId} />
                : <div className="settings-panel-empty">Open a chat to manage workspace MCP integrations (fal, Supabase, CLI-Anything).</div>}
            </div>
          )}

          {section === "plugins" && (props.activeId ? (
            <PluginsSection key={props.activeId} sessionId={props.activeId} onToast={props.onToast} onChanged={props.onConfigChanged} />
          ) : (
            <div className="settings-panel-empty">Open a session to manage its project plugins.</div>
          ))}

          {section === "worktrees" && (props.activeId ? (
            <WorktreesSection sessionId={props.activeId} onToast={props.onToast} />
          ) : (
            <div className="settings-panel-empty">Open a session to manage its project worktrees.</div>
          ))}

          {section === "interface" && (
            <section className="settings-panel">
              <h2 className="settings-group-title" id="color-theme-heading">Color theme</h2>
              <div className="theme-options" role="radiogroup" aria-labelledby="color-theme-heading">
                {THEMES.map(({ id, label }) => (
                  <label className="theme-option" key={id}>
                    <input className="theme-input" type="radio" name="color-theme" value={id}
                      checked={props.prefs.theme === id} onChange={() => props.onPrefs({ theme: id })} />
                    <span className="theme-preview" data-theme={id} aria-hidden="true">
                      <span className="theme-preview-sidebar"><i /><i /><i /></span>
                      <span className="theme-preview-chat">
                        <span className="theme-preview-message"><i /><i /></span>
                        <span className="theme-preview-composer"><i /></span>
                      </span>
                    </span>
                    <span className="theme-option-label">{label}{props.prefs.theme === id && <Check size={14} aria-hidden="true" />}</span>
                  </label>
                ))}
              </div>
              <div className="appearance-preview" aria-label="Appearance preview">
                <div className={classNames("appearance-avatar", props.prefs.agentAvatar)}>
                  {props.prefs.agentAvatar === "pixel" ? <PixelMark size={26} />
                    : props.prefs.agentAvatar === "initial" ? props.prefs.agentName.slice(0, 1).toUpperCase() : <span />}
                </div>
                <div><b>{props.prefs.agentName}</b><span><i /> Ready for instructions</span></div>
              </div>
              <h2 className="settings-group-title" style={{ marginTop: 22 }}>Agent identity</h2>
              <div className="settings-group">
                <div className="settings-row">
                  <div><b>Agent name</b><span>Displayed on the welcome screen and status bar</span></div>
                  <input className="settings-inline-input" value={props.prefs.agentName} maxLength={32} onChange={(e) => props.onPrefs({ agentName: e.target.value || "Chorux" })} />
                </div>
                <div className="settings-row">
                  <div><b>Avatar</b><span>Visual mark shown on new chats and agent status</span></div>
                  <div className="segmented">
                    {(["pixel", "orb", "initial"] as const).map((avatar) => (
                      <button key={avatar} className={classNames(props.prefs.agentAvatar === avatar && "active")} onClick={() => props.onPrefs({ agentAvatar: avatar })}>{avatar === "pixel" ? "Pixel" : avatar === "orb" ? "Orb" : "Initial"}</button>
                    ))}
                  </div>
                </div>
                <div className="settings-row">
                  <div><b>Accent</b><span>Highlights active sessions, rings, and focus states</span></div>
                  <div className="accent-swatches">
                    {ACCENTS.map(({ color, label }) => (
                      <button key={color} title={label} aria-label={`Accent ${label}`}
                        aria-pressed={props.prefs.agentAccent === color}
                        className={classNames(props.prefs.agentAccent === color && "active")}
                        style={{ background: color }} onClick={() => props.onPrefs({ agentAccent: color })}>
                        {props.prefs.agentAccent === color && <Check size={13} />}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <h2 className="settings-group-title" style={{ marginTop: 26 }}>Workspace & transcript</h2>
              <div className="settings-group">
                <div className="settings-row">
                  <div><b>Density</b><span>Adjust padding and spacing across messages and sidebars</span></div>
                  <div className="segmented">
                    <button className={classNames(props.prefs.density === "comfortable" && "active")} onClick={() => props.onPrefs({ density: "comfortable" })}>Comfortable</button>
                    <button className={classNames(props.prefs.density === "compact" && "active")} onClick={() => props.onPrefs({ density: "compact" })}>Compact</button>
                  </div>
                </div>

                <div className="settings-row">
                  <div><b>Motion</b><span>Smooth transitions and pulse indicators</span></div>
                  <div className="segmented">
                    <button className={classNames(props.prefs.motion === "full" && "active")} onClick={() => props.onPrefs({ motion: "full" })}>Full</button>
                    <button className={classNames(props.prefs.motion === "reduced" && "active")} onClick={() => props.onPrefs({ motion: "reduced" })}>Reduced</button>
                  </div>
                </div>

                <div className="settings-row">
                  <div><b>Sidebar on launch</b><span>Initial state of the session list when opening Chorux</span></div>
                  <div className="segmented">
                    <button className={classNames(props.prefs.sidebar === "open" && "active")} onClick={() => props.onPrefs({ sidebar: "open" })}>Open</button>
                    <button className={classNames(props.prefs.sidebar === "closed" && "active")} onClick={() => props.onPrefs({ sidebar: "closed" })}>Closed</button>
                  </div>
                </div>

                <div className="settings-row">
                  <div><b>Tool transcript</b><span>Choose full inline tool cards or compact single-line steps</span></div>
                  <div className="segmented">
                    <button className={classNames(props.prefs.transcript !== "casual" && "active")} onClick={() => props.onPrefs({ transcript: "detailed" })}>Detailed</button>
                    <button className={classNames(props.prefs.transcript === "casual" && "active")} onClick={() => props.onPrefs({ transcript: "casual" })}>Casual</button>
                  </div>
                </div>
              </div>
            </section>
          )}

          {section === "automations" && (
            <section className="settings-panel">
              <AutomationsSection
                rows={automations}
                busy={automationBusy}
                defaultCwd={props.defaultCwd}
                providers={data.settings.providers.filter((p) => p.enabled)}
                onReload={() => void loadAutomations()}
                onBusy={setAutomationBusy}
                onToast={props.onToast}
                onSessionsChanged={props.onSessionsChanged}
              />
            </section>
          )}

          {section === "vault" && (
            <section className="settings-panel">
              <VaultSettings onToast={props.onToast} />
            </section>
          )}

          {section === "computer" && (
            <section className="settings-panel">
              <ComputerUseSettings providers={data?.settings.providers ?? []} onToast={props.onToast} />
            </section>
          )}

          {section === "power" && (
            <section className="settings-panel">
              <PowerSettings onToast={props.onToast} />
            </section>
          )}

          {section === "watchers" && (
            <section className="settings-panel">
              <WatchersSettings
                bots={props.bots ?? []}
                onToast={props.onToast}
                onOpenSession={props.onOpenSession}
              />
            </section>
          )}

          {section === "archive" && (
            <section className="settings-panel">
              {archiveLoading ? (
                <div className="settings-panel-empty"><Loader2 size={14} className="spin" /> Loading archive…</div>
              ) : archived.length === 0 ? (
                <div className="settings-panel-empty">Nothing archived yet.</div>
              ) : (
                <div className="archive-list">
                  {archived.map((session) => (
                    <div className="archive-row" key={session.id}>
                      <div className="archive-main">
                        <b>{session.title}</b>
                        <span>
                          {baseName(session.cwd)} · archived {formatDateTime(Number(session.meta?.archivedAt ?? session.updatedAt))}
                        </span>
                      </div>
                      <button className="ghost-mini" onClick={() => void restore(session)}>Restore</button>
                      {confirmArchiveId === session.id ? (
                        <>
                          <button className="ghost-mini danger" onClick={() => void removeArchived(session)}>Confirm</button>
                          <button className="ghost-mini" onClick={() => setConfirmArchiveId(null)}>Cancel</button>
                        </>
                      ) : (
                        <button className="ghost-mini danger" onClick={() => setConfirmArchiveId(session.id)}>Delete</button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}
          </div>
        </main>
      </div>
    </div>
  );
}

interface ProviderDirectoryProps {
  providers: Draft[];
  presets: ProviderPreset[];
  selected: string;
  defaultId: string;
  editorRow: RefObject<HTMLDivElement | null>;
  editor: ReactNode;
  showAll: boolean;
  onShowAll: () => void;
  onSelect: (id: string) => void;
  onConnect: (preset: ProviderPreset) => void;
}

function ProviderDirectory(props: ProviderDirectoryProps) {
  const featured = FEATURED_PROVIDERS.flatMap((id) => props.presets.filter((preset) => preset.id === id));
  const other = props.presets.filter((preset) => !FEATURED_PROVIDERS.includes(preset.id));
  const visiblePresets = props.showAll ? [...featured, ...other] : featured;

  return (
    <div className="provider-directory">
      <section aria-labelledby="your-providers-title">
        <h2 id="your-providers-title">Your providers</h2>
        <div className="provider-list">
          {!props.providers.length && <p className="provider-list-empty">No providers configured.</p>}
          {props.providers.map((provider) => {
            const open = provider.id === props.selected;
            const { Icon, method } = providerIdentity(provider);
            const status = provider.isNew ? "Unsaved" : !provider.enabled ? "Disabled"
              : provider.requiresKey && !provider.hasKey ? "Key required"
              : provider.id === props.defaultId ? "Default" : undefined;
            return (
              <div className="provider-list-entry" key={provider.id} ref={open ? props.editorRow : undefined}>
                <button
                  className="provider-list-row provider-list-edit"
                  aria-label={`Edit ${provider.label}`}
                  aria-expanded={open}
                  aria-controls={open ? "provider-editor" : undefined}
                  onClick={() => props.onSelect(open ? "" : provider.id)}
                >
                  <span className="provider-icon-badge"><Icon className="provider-list-icon" size={16} aria-hidden="true" /></span>
                  <span className="provider-list-name">
                    <strong>{provider.label}</strong>
                    <small>{method}</small>
                  </span>
                  {provider.model && <span className="provider-list-model" title={provider.model}>{provider.modelLabel || provider.model}</span>}
                  {status && (
                    <span className={classNames(
                      "provider-list-status",
                      status === "Default" ? "is-default" : status === "Key required" || status === "Unsaved" ? "is-warn" : "is-muted",
                    )}>{status}</span>
                  )}
                  <ChevronDown className="provider-list-chevron" size={15} aria-hidden="true" />
                </button>
                {open && <div id="provider-editor" className="provider-list-editor">{props.editor}</div>}
              </div>
            );
          })}
        </div>
      </section>

      <section aria-labelledby="available-providers-title">
        <h2 id="available-providers-title">Available providers</h2>
        <div className="provider-list" id="available-providers">
          {visiblePresets.map((preset) => {
            const { Icon, method } = providerIdentity(preset);
            const exists = props.providers.some((provider) => provider.presetId === preset.id && !provider.isNew);
            return (
              <div className="provider-list-entry provider-list-row" key={preset.id}>
                <span className="provider-icon-badge"><Icon className="provider-list-icon" size={16} aria-hidden="true" /></span>
                <span className="provider-list-name">
                  <strong>{preset.label}</strong>
                  <small>{method}</small>
                </span>
                <button className="provider-list-connect" aria-label={`Connect ${preset.label}`} onClick={() => props.onConnect(preset)}>
                  <Plus size={14} /> {exists ? "Add another" : "Connect"}
                </button>
              </div>
            );
          })}
        </div>
        {other.length > 0 && (
          <button className="provider-list-more" aria-controls="available-providers" aria-expanded={props.showAll} onClick={props.onShowAll}>
            {props.showAll ? "Show fewer providers" : "Show all providers"} <ChevronDown size={14} />
          </button>
        )}
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Worktrees: base refs, progress and conflict resolution               */
/* ------------------------------------------------------------------ */

function WorktreesSection(props: { sessionId: string; onToast: (text: string, kind?: "info" | "error" | "success") => void }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.worktrees>> | null>(null);
  const [worktreeId, setWorktreeId] = useState("");
  const [startFrom, setStartFrom] = useState("");
  const [resolutions, setResolutions] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  async function load() {
    try { setData(await api.worktrees(props.sessionId)); }
    catch (err) { props.onToast(err instanceof Error ? err.message : String(err), "error"); }
  }

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => { if (data?.jobs.some((job) => job.state === "running")) void load(); }, 1000);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sessionId, data?.jobs.some((job) => job.state === "running")]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try { await fn(); await load(); }
    catch (err) { props.onToast(err instanceof Error ? err.message : String(err), "error"); }
    finally { setBusy(false); }
  }

  if (!data) return <section className="settings-panel"><div className="settings-loading"><Loader2 size={15} className="spin" /> Loading worktrees…</div></section>;

  return (
    <section className="settings-panel">
      {data.refs.length === 0 ? (
        <div className="settings-panel-empty">This project is not a git repository yet. Worktree isolation becomes available after the first commit.</div>
      ) : (
        <>
          <div className="settings-card">
            <div className="settings-card-head"><h2>Base branch</h2><GitBranch size={17} /></div>
            <div className="skillpack-share-row">
              <div style={{ flex: 1, minWidth: 160 }}>
                <CustomSelect
                  size="sm"
                  ariaLabel="Base branch"
                  value={startFrom || data.baseRef || data.config?.baseRef || "origin/main"}
                  options={data.refs.map((ref) => ({ value: ref, label: ref }))}
                  onChange={(val) => setStartFrom(val)}
                />
              </div>
              <button className="primary-mini" disabled={busy} onClick={() => void act(() => api.saveWorktreeBaseRef(props.sessionId, startFrom || data.baseRef || "origin/main"))}>Save base</button>
            </div>
          </div>

          <div className="settings-card">
            <div className="settings-card-head"><h2>Create in the background</h2><Plus size={17} /></div>
            <div className="skillpack-share-row">
              <input value={worktreeId} onChange={(e) => setWorktreeId(e.target.value)} placeholder="worktree-id" />
              <div style={{ minWidth: 160 }}>
                <CustomSelect
                  size="sm"
                  ariaLabel="Start worktree from ref"
                  value={startFrom}
                  options={[
                    { value: "", label: "Project default" },
                    ...data.refs.map((ref) => ({ value: ref, label: ref })),
                  ]}
                  onChange={(val) => setStartFrom(val)}
                />
              </div>
              <button className="primary-mini" disabled={busy || !worktreeId.trim()} onClick={() => void act(async () => { await api.createWorktree(props.sessionId, worktreeId.trim(), startFrom || undefined); setWorktreeId(""); })}>Create</button>
            </div>
            {data.jobs.map((job) => (
              <div className="worktree-job" key={job.id}>
                <span className={classNames("status-dot", job.state === "done" ? "ok" : job.state === "failed" ? "bad" : "warn")} />
                <div><b>{job.id}</b><span>{job.progress ?? job.error ?? job.result?.path ?? job.state}</span></div>
              </div>
            ))}
          </div>

          {data.config && (
            <div className="settings-note">
              Shared: {data.config.sharedDirectories.map((entry) => `${entry.path} (${entry.mode})`).join(", ") || "none"}.
              Private includes: {data.config.includePaths.join(", ") || "none"}.
              {data.config.setupHook ? ` Setup: ${data.config.setupHook.command}` : ""}
            </div>
          )}

          {data.conflicts?.inMerge && (
            <div className="settings-card">
              <div className="settings-card-head"><h2>Merge conflicts</h2><GitBranch size={17} /></div>
              {data.conflicts.conflicts.map((conflict) => (
                <div className="worktree-conflict" key={conflict.path}>
                  <b>{conflict.path}</b><span>{conflict.kind}{conflict.binary ? " · binary" : ""}</span>
                  <div className="skillpack-share-row">
                    <button className="ghost-mini" disabled={busy || !conflict.stages.ours} onClick={() => void act(() => api.resolveWorktreeConflict(props.sessionId, conflict.path, "ours"))}>Keep ours</button>
                    <button className="ghost-mini" disabled={busy || !conflict.stages.theirs} onClick={() => void act(() => api.resolveWorktreeConflict(props.sessionId, conflict.path, "theirs"))}>Keep theirs</button>
                    <textarea value={resolutions[conflict.path] ?? ""} onChange={(e) => setResolutions((prev) => ({ ...prev, [conflict.path]: e.target.value }))} placeholder="Or write the resolved text" />
                    <button className="ghost-mini" disabled={busy || conflict.binary} onClick={() => void act(() => api.resolveWorktreeConflict(props.sessionId, conflict.path, { content: resolutions[conflict.path] ?? "" }))}>Use text</button>
                  </div>
                </div>
              ))}
              <button className="primary-mini" disabled={busy || data.conflicts.conflicts.length > 0} onClick={() => void act(() => api.continueWorktreeMerge(props.sessionId))}>Continue merge</button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Plugins: data-only themes, commands and skills                      */
/* ------------------------------------------------------------------ */

async function pickExtensionFolder(purpose: "skill" | "plugin"): Promise<string | undefined> {
  try {
    const selected = await openFolderDialog({ directory: true, multiple: false, title: `Choose a ${purpose} folder` });
    if (selected === null) return;
    if (typeof selected === "string") return selected;
  } catch { /* Use the sidecar dialog when Tauri IPC is unavailable. */ }
  return (await api.chooseFolder(purpose)).cwd;
}

function PluginsSection(props: { sessionId: string; onToast: (text: string, kind?: "info" | "error" | "success") => void; onChanged?: () => void }) {
  const [installed, setInstalled] = useState<InstalledPlugin[]>([]);
  const [catalog, setCatalog] = useState<Array<{ id: string; version: string; source: { url: string; commit: string }; contentHash: string }>>([]);
  const [source, setSource] = useState("");
  const [review, setReview] = useState<PluginReview | null>(null);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);
  const [pendingSource, setPendingSource] = useState<unknown>();
  const [pendingCatalog, setPendingCatalog] = useState<unknown>();
  const [pendingUpdateId, setPendingUpdateId] = useState<string>();
  const [updateReasons, setUpdateReasons] = useState<string[]>([]);
  const [catalogError, setCatalogError] = useState<string>();
  const [catalogSignature, setCatalogSignature] = useState<{ keyId: string; revision: number }>();
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const res = await api.plugins(props.sessionId);
      setInstalled(res.installed);
      setCatalog(res.catalog);
      setCatalogError(res.catalogError);
      setCatalogSignature(res.catalogSignature);
    } catch (err) { props.onToast(err instanceof Error ? err.message : String(err), "error"); }
  }

  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [props.sessionId]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try { await fn(); await load(); props.onChanged?.(); }
    catch (err) { props.onToast(err instanceof Error ? err.message : String(err), "error"); }
    finally { setBusy(false); }
  }

  async function reviewSource(value: string) {
    setReview(null);
    const candidate = await api.preparePlugin(props.sessionId, value);
    setPendingSource(value);
    setPendingCatalog(undefined);
    setPendingUpdateId(undefined);
    setUpdateReasons([]);
    setReview(candidate);
  }

  return (
    <section className="settings-panel">
      <div className="extension-toolbar">
        <button className="primary-mini" disabled={busy} onClick={() => void act(async () => {
          const folder = await pickExtensionFolder("plugin");
          if (folder) await reviewSource(folder);
        })}><FolderOpen size={15} /> Choose plugin folder</button>
      </div>
      <form className="skillpack-share-row" onSubmit={(event) => {
        event.preventDefault();
        if (source.trim() && !busy) void act(() => reviewSource(source.trim()));
      }}>
        <input aria-label="Plugin source" value={source} onChange={(e) => setSource(e.target.value)} placeholder="Paste a Git URL with a commit or a folder path" />
        <button className="ghost-mini" disabled={busy || !source.trim()}>Review plugin</button>
      </form>

      {review && (
        <div className="skillpack-review settings-card">
          <div className="settings-card-head"><div><h2>{review.id}@{review.version}</h2><p>{review.publisher} · {review.trustTier}</p></div><Puzzle size={17} /></div>
          <div className="plugin-capabilities">{review.capabilities.map((capability) => <code key={capability}>{capability}</code>)}</div>
          <ul className="extension-review-list">
            {review.contributions.theme && <li>Theme <code>{review.contributions.theme.file}</code></li>}
            {review.contributions.commands.map((command) => (
              <li key={command.id}><code>/{command.id}</code> {command.title}{command.tools.length > 0 && <small>{command.tools.join(", ")}</small>}</li>
            ))}
            {review.contributions.skills.map((skill) => <li key={skill.path}>Skill <code>{skill.path}</code></li>)}
          </ul>
          {updateReasons.length > 0 && <ul className="extension-review-list">{updateReasons.map((reason) => <li key={reason}>{reason}</li>)}</ul>}
          {review.warnings.length > 0 && <div className="test-result bad">{review.warnings.join(" · ")}</div>}
          <div className="persona-editor-foot">
            <button className="ghost-mini" disabled={busy} onClick={() => setReview(null)}>Cancel</button>
            <button className="primary-mini" disabled={busy} onClick={() => void act(async () => {
              if (pendingUpdateId) {
                if (!review.reviewHash) throw new Error("Review has expired. Open the target version again.");
                await api.updatePlugin(props.sessionId, pendingUpdateId, pendingSource, {
                  catalogEntry: pendingCatalog, reviewedHash: review.reviewHash,
                });
              } else {
                await api.installPlugin(props.sessionId, pendingSource, pendingCatalog, review.contentHash, review.reviewHash);
              }
              setReview(null);
              setPendingSource(undefined);
              setPendingCatalog(undefined);
              setPendingUpdateId(undefined);
              setSource("");
            })}>{pendingUpdateId ? "Apply update" : "Install & enable"}</button>
          </div>
        </div>
      )}

      {catalogError && <div className="test-result bad" role="alert">{catalogError}</div>}
      {catalog.length > 0 && (
        <>
          <div className="settings-card-head"><h2>Pinned catalog</h2>
            {catalogSignature && <small>Signed by {catalogSignature.keyId} · Rev {catalogSignature.revision}</small>}
          </div>
          <div className="skillpack-grid">
            {catalog.map((entry) => (
              <div className="skillpack-card" key={`${entry.id}:${entry.version}`}>
                <div><h3>{entry.id}</h3><p>{entry.version} · {entry.source.url}</p></div>
                <div className="skillpack-card-foot"><code>{entry.contentHash.slice(0, 18)}…</code><button className="ghost-mini"
                  disabled={busy || installed.some((plugin) => plugin.id === entry.id && plugin.version === entry.version)}
                  onClick={() => void act(async () => {
                    const prior = installed.find((plugin) => plugin.id === entry.id);
                    setPendingSource(undefined);
                    setPendingCatalog(entry);
                    setPendingUpdateId(prior?.id);
                    if (prior) {
                      const result = await api.updatePlugin(props.sessionId, prior.id, undefined, { catalogEntry: entry });
                      setUpdateReasons(result.reasons);
                      setReview(result.reprompt ? result.review : null);
                    } else {
                      setUpdateReasons([]);
                      setReview(await api.preparePlugin(props.sessionId, undefined, entry));
                    }
                  })}>{installed.some((plugin) => plugin.id === entry.id) ? "Review version" : "Review"}</button></div>
              </div>
            ))}
          </div>
        </>
      )}

      <div className="settings-card-head" style={{ marginTop: 24 }}><h2>Installed plugins</h2></div>
      {installed.length === 0 ? <div className="settings-panel-empty">No plugins installed.</div> : installed.map((plugin) => (
        <div className="archive-row" key={plugin.id}>
          <div className="archive-main"><b>{plugin.id}@{plugin.version}</b><span>{plugin.publisher} · {plugin.enabled ? "enabled" : "disabled"} · {plugin.review.capabilities.join(", ")}</span></div>
          <button className="ghost-mini" disabled={busy} onClick={() => void act(() => plugin.enabled ? api.disablePlugin(props.sessionId, plugin.id) : api.enablePlugin(props.sessionId, plugin.id, plugin.contentHash))}>{plugin.enabled ? "Disable" : "Enable"}</button>
          <button className="ghost-mini" disabled={busy} onClick={() => void act(async () => {
            const result = await api.updatePlugin(props.sessionId, plugin.id, plugin.source);
            if (result.reprompt) {
              setPendingSource(plugin.source);
              setPendingCatalog(undefined);
              setPendingUpdateId(plugin.id);
              setUpdateReasons(result.reasons);
              setReview(result.review);
            }
          })}>Update</button>
          {confirmRemoveId === plugin.id ? (
            <>
              <button className="ghost-mini danger" disabled={busy} onClick={() => { setConfirmRemoveId(null); void act(() => api.uninstallPlugin(props.sessionId, plugin.id)); }}>Confirm</button>
              <button className="ghost-mini" onClick={() => setConfirmRemoveId(null)}>Cancel</button>
            </>
          ) : (
            <button className="ghost-mini danger" disabled={busy} onClick={() => setConfirmRemoveId(plugin.id)}>Remove</button>
          )}
        </div>
      ))}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Skill packs: reviewed, exact-version, opt-in                        */
/* ------------------------------------------------------------------ */

function SkillPacksSection(props: { sessionId: string; skills: AvailableSkill[]; onChanged?: () => void; onToast: (text: string, kind?: "info" | "error" | "success") => void }) {
  const [catalog, setCatalog] = useState<SkillPackCatalogEntry[]>([]);
  const [catalogSignature, setCatalogSignature] = useState<{ keyId: string; revision: number }>();
  const [catalogError, setCatalogError] = useState<string>();
  const [installed, setInstalled] = useState<InstalledSkillPack[]>([]);
  const [guides, setGuides] = useState<Array<{ topic: string; version: string; title?: string }>>([]);
  const [review, setReview] = useState<SkillPackReview | null>(null);
  const [share, setShare] = useState<SkillPackShare | null>(null);
  const [sharedToken, setSharedToken] = useState("");
  const [reviewToken, setReviewToken] = useState<string>();
  const fileInput = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const res = await api.skillPacks(props.sessionId);
      setCatalog(res.catalog);
      setCatalogSignature(res.catalogSignature);
      setCatalogError(res.catalogError);
      setInstalled(res.installed);
      setGuides(res.guides);
    } catch (err) { props.onToast(err instanceof Error ? err.message : String(err), "error"); }
  }

  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [props.sessionId]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try { await fn(); props.onChanged?.(); await load(); }
    catch (err) { props.onToast(err instanceof Error ? err.message : String(err), "error"); }
    finally { setBusy(false); }
  }

  return (
    <section className="settings-panel">
      <div className="extension-toolbar">
        <button className="primary-mini" disabled={busy} onClick={() => fileInput.current?.click()}><FileText size={15} /> Add Markdown file</button>
        <button className="ghost-mini" disabled={busy} onClick={() => void act(async () => {
          const folder = await pickExtensionFolder("skill");
          if (folder) await api.importSkill(props.sessionId, { folder });
        })}><FolderOpen size={15} /> Add skill folder</button>
        <input ref={fileInput} type="file" accept=".md,text/markdown" aria-label="Skill Markdown file" hidden onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (!file) return;
          void act(async () => {
            if (file.size > 256 * 1024) throw new Error("Choose a Markdown file up to 256 KB.");
            await api.importSkill(props.sessionId, { content: await file.text(), filename: file.name });
          });
        }} />
      </div>
      <div className="settings-card-head"><h2>Available skills</h2></div>
      {props.skills.length === 0 && <div className="settings-panel-empty">No skills available in this workspace.</div>}
      {props.skills.map((skill) => (
        <div className="archive-row" key={skill.name}>
          <div className="archive-main"><b>{skill.name}</b><span>{skill.description || skill.pluginId}</span></div>
          <button className="ghost-mini" title="Copy command" onClick={() => void navigator.clipboard.writeText(`/skill ${skill.name}`).catch(() => props.onToast("Could not copy the skill command.", "error"))}><code>/skill {skill.name}</code></button>
        </div>
      ))}
      <div className="settings-card-head extension-catalog-heading"><h2>Skill packs</h2>
        {catalogSignature && <small>Signed by {catalogSignature.keyId} · Rev {catalogSignature.revision}</small>}
      </div>
      {catalogError && <div className="test-result bad" role="alert">{catalogError}</div>}
      <div className="skillpack-share-row">
        <input value={sharedToken} onChange={(e) => setSharedToken(e.target.value)} placeholder="Paste an unlisted skill-pack link or token" />
        <button className="ghost-mini" disabled={busy || !sharedToken.trim()} onClick={() => void act(async () => {
          const token = sharedToken.trim().split("/").at(-1) ?? sharedToken.trim();
          const res = await api.reviewSharedSkillPack(props.sessionId, token);
          setReview(res.review);
          setReviewToken(token);
        })}>Review exact version</button>
      </div>

      {review && (
        <div className="skillpack-review settings-card">
          <div className="settings-card-head"><div><h2>{review.name}</h2><p>{review.publisher} · {review.target.id}@{review.target.version}</p></div><PackageOpen size={17} /></div>
          <pre>{review.text}</pre>
          {!review.installable && <div className="test-result bad">{review.blockers.join("; ")}</div>}
          <div className="persona-editor-foot">
            <span>Nothing is installed until you approve this exact digest.</span>
            <button className="primary-mini" disabled={busy || !review.installable} onClick={() => void act(async () => {
              if (reviewToken) await api.installSharedSkillPack(props.sessionId, reviewToken, review.reviewDigest);
              else await api.installSkillPack(props.sessionId, review.target, review.reviewDigest);
              setReview(null);
            })}>Install reviewed pack</button>
          </div>
        </div>
      )}

      {share && (
        <div className="automation-webhook-info">
          <div><b>Unlisted share link ready</b><span>Revocable and pinned to {share.target.id}@{share.target.version}. Expires {formatDateTime(Date.parse(share.expiresAt))}.</span></div>
          <code>{share.url}</code>
          <button className="ghost-mini" onClick={() => void navigator.clipboard.writeText(share.url).catch(() => undefined)}>Copy link</button>
          <button className="ghost-mini" disabled={busy} onClick={() => void act(async () => { await api.revokeSharedSkillPack(props.sessionId, share.token); setShare(null); })}>Revoke</button>
        </div>
      )}

      <div className="settings-card-head"><h2>Reviewed catalog</h2></div>
      <div className="skillpack-grid">
        {catalog.map((entry) => {
          const isInstalled = installed.some((item) => item.target.kind === entry.target.kind && item.target.id === entry.target.id && item.target.version === entry.target.version);
          return (
            <div className="skillpack-card" key={`${entry.target.kind}:${entry.target.id}:${entry.target.version}`}>
              <div><h3>{entry.name}</h3><p>{entry.publisher} · {entry.target.version}</p></div>
              <div className="skillpack-card-foot"><code>{entry.target.id}@{entry.target.version}</code><button className="ghost-mini" disabled={busy} onClick={() => void act(async () => { setReview(await api.previewSkillPack(props.sessionId, entry.target)); setReviewToken(undefined); })}>{isInstalled ? "Review update" : "Review"}</button></div>
            </div>
          );
        })}
      </div>

      <div className="settings-card-head" style={{ marginTop: 24 }}><h2>Installed packs</h2></div>
      {installed.length === 0 ? <div className="settings-panel-empty">No skill packs installed.</div> : installed.map((item) => (
        <div className="archive-row" key={`${item.target.kind}:${item.target.id}:${item.target.version}`}>
          <div className="archive-main"><b>{item.name}</b><span>{item.publisher} · {item.skills.map((skill) => skill.id).join(", ")}</span></div>
          <button className="ghost-mini" disabled={busy} onClick={() => void act(async () => setShare(await api.shareSkillPack(props.sessionId, item.target)))}>Share</button>
          <button className="ghost-mini danger" disabled={busy} onClick={() => void act(() => api.uninstallSkillPack(props.sessionId, item.target))}>Remove</button>
        </div>
      ))}

      <div className="settings-card-head" style={{ marginTop: 24 }}><h2>Built-in guides</h2></div>
      <div className="skillpack-guides">{guides.map((guide) => <code key={`${guide.topic}:${guide.version}`}>{guide.topic}@{guide.version}</code>)}</div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Persona: plain Markdown identity and memory                          */
/* ------------------------------------------------------------------ */

function PersonaSection(props: { sessionId: string; onToast: (text: string, kind?: "info" | "error" | "success") => void }) {
  const [files, setFiles] = useState<{ agent: string; memory: string }>({ agent: "", memory: "" });
  const [templates, setTemplates] = useState<Array<{ id: string; label: string; description: string; content: string }>>([]);
  const [templateId, setTemplateId] = useState("");
  const [tab, setTab] = useState<"agent" | "memory">("agent");
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    void api.persona(props.sessionId).then((res) => {
      setFiles(res.files);
      setTemplates(res.templates);
      setLoaded(true);
    }).catch((err) => props.onToast(err instanceof Error ? err.message : String(err), "error"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.sessionId]);

  async function save() {
    setBusy(true);
    try {
      const res = await api.savePersona(props.sessionId, { [tab]: files[tab] });
      setFiles(res.files);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    } finally { setBusy(false); }
  }

  if (!loaded) return <section className="settings-panel"><div className="settings-loading"><Loader2 size={15} className="spin" /> Loading persona…</div></section>;

  return (
    <section className="settings-panel">
      <div className="persona-layout">
        <aside className="persona-tabs">
          <button className={classNames(tab === "agent" && "active")} onClick={() => setTab("agent")}><Bot size={15} /><span><b>Agent persona</b></span></button>
          <button className={classNames(tab === "memory" && "active")} onClick={() => setTab("memory")}><Check size={15} /><span><b>Memory</b></span></button>
        </aside>
        <div className="persona-editor settings-card">
          <div className="settings-card-head">
            <div>
              <h2>{tab === "agent" ? "AGENT.md" : "MEMORY.md"}</h2>
            </div>
          </div>
          {tab === "agent" && (
            <div className="settings-choice persona-template">
              <span>Start from a template</span>
              <div style={{ minWidth: 230 }}>
                <CustomSelect
                  size="sm"
                  ariaLabel="Persona template"
                  value={templateId}
                  placeholder="Choose a starting point…"
                  options={templates.map((template) => ({
                    value: template.id,
                    label: `${template.label} — ${template.description}`,
                  }))}
                  onChange={(val) => {
                    setTemplateId(val);
                    const template = templates.find((item) => item.id === val);
                    if (template) setFiles((prev) => ({ ...prev, agent: template.content }));
                  }}
                />
              </div>
            </div>
          )}
          <textarea className="persona-textarea" value={files[tab]} onChange={(e) => setFiles((prev) => ({ ...prev, [tab]: e.target.value }))} spellCheck={false} placeholder={tab === "agent" ? "# Agent persona\n\n- Be concise and evidence-first." : "- Uses Bun\n- Prefers small, tested changes"} />
          <div className="persona-editor-foot">
            <span>{tab === "memory" ? "Facts only — no secrets or temporary task notes." : "Scheduled and read-only work defaults to report-first."}</span>
            <button className="primary-mini" disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save persona"}</button>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Automations: scheduled prompts                                      */
/* ------------------------------------------------------------------ */

const AUTOMATION_KINDS: Array<{ value: AutomationScheduleKind; label: string; needsTime: boolean }> = [
  { value: "hourly", label: "Hourly", needsTime: false },
  { value: "daily", label: "Daily", needsTime: true },
  { value: "weekdays", label: "Weekdays", needsTime: true },
  { value: "weekly", label: "Weekly (Mon)", needsTime: true },
  { value: "cron", label: "Cron", needsTime: false },
];

function automationScheduleLabel(a: Automation): string {
  if (a.scheduleKind === "hourly") return "hourly";
  if (a.scheduleKind === "cron") return `cron ${a.cron ?? ""}`;
  return `${a.scheduleKind} ${a.scheduleTime}`;
}

const AUTOMATION_OUTCOME: Record<string, string> = {
  succeeded: "ok", failed: "bad", skipped: "idle", running: "warn",
};

function AutomationsSection(props: {
  rows: Automation[];
  busy: boolean;
  defaultCwd?: string;
  providers: PublicProvider[];
  onReload: () => void;
  onBusy: (busy: boolean) => void;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
  onSessionsChanged: () => void;
}) {
  const [draft, setDraft] = useState<Partial<Automation> | null>(null);
  const [webhookInfo, setWebhookInfo] = useState<{ name: string; secret: string; path: string } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const isNew = Boolean(draft && !draft.id);
  const draftProvider = props.providers.find((p) => p.id === draft?.providerId) ?? props.providers[0];

  function startNew() {
    setDraft({
      name: "",
      prompt: "",
      cwd: props.defaultCwd ?? "",
      scheduleKind: "daily",
      scheduleTime: "09:00",
      cron: "",
      precheck: "",
      reuseSession: true,
      providerId: props.providers[0]?.id,
      model: props.providers[0]?.model,
      effort: "high",
    });
  }

  async function save() {
    if (!draft) return;
    props.onBusy(true);
    try {
      const payload: Partial<Automation> = {
        name: draft.name?.trim(),
        prompt: draft.prompt?.trim(),
        cwd: draft.cwd?.trim(),
        scheduleKind: draft.scheduleKind,
        scheduleTime: draft.scheduleKind === "hourly" || draft.scheduleKind === "cron" ? "09:00" : draft.scheduleTime,
        cron: draft.scheduleKind === "cron" ? draft.cron : null,
        precheck: draft.precheck?.trim() || null,
        reuseSession: draft.reuseSession ?? true,
        providerId: draft.providerId || null,
        model: draft.model || null,
        effort: draft.effort || null,
      };
      if (!payload.name || !payload.prompt || !payload.cwd) {
        props.onToast("Name, prompt and project folder are required.", "error");
        return;
      }
      if (isNew) await api.createAutomation(payload);
      else await api.patchAutomation(draft.id!, payload);
      setDraft(null);
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      props.onBusy(false);
    }
  }

  async function act(fn: () => Promise<unknown>) {
    props.onBusy(true);
    try { await fn(); props.onReload(); }
    catch (err) { props.onToast(err instanceof Error ? err.message : String(err), "error"); }
    finally { props.onBusy(false); }
  }

  async function configureWebhook(a: Automation, rotate = false) {
    props.onBusy(true);
    try {
      const res = await api.patchAutomation(a.id, { webhook: true, rotateWebhook: rotate });
      if (res.webhookSecret) setWebhookInfo({ name: a.name, secret: res.webhookSecret, path: res.webhookPath ?? `/api/automations/${a.id}/webhook` });
      props.onReload();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      props.onBusy(false);
    }
  }

  const kind = AUTOMATION_KINDS.find((k) => k.value === draft?.scheduleKind);

  return (
    <div className="automations-wrap">
      <div className="automations-actions">
        <span>{props.rows.length} automation{props.rows.length === 1 ? "" : "s"}</span>
        <button className={classNames("primary-mini", props.busy && "disabled")} onClick={startNew}>New automation</button>
      </div>

      {webhookInfo && (
        <div className="automation-webhook-info">
          <div><b>Webhook ready — {webhookInfo.name}</b><span>Sign each request with HMAC-SHA256. This secret is shown only once.</span></div>
          <code>{webhookInfo.path}</code>
          <code>{webhookInfo.secret}</code>
          <button className="ghost-mini" onClick={() => void navigator.clipboard.writeText(webhookInfo.secret).catch(() => undefined)}>Copy secret</button>
          <button className="ghost-mini" onClick={() => setWebhookInfo(null)}>Done</button>
        </div>
      )}

      {draft && (
        <div className="automation-form">
          <div className="field-row">
            <div className="field"><span>Name</span>
              <input value={draft.name ?? ""} autoFocus placeholder="Nightly flaky-test sweep" onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></div>
            <div className="field"><span>Project folder</span>
              <input value={draft.cwd ?? ""} placeholder={props.defaultCwd ?? "/path/to/project"} onChange={(e) => setDraft({ ...draft, cwd: e.target.value })} /></div>
          </div>
          <div className="field"><span>Prompt</span>
            <textarea value={draft.prompt ?? ""} placeholder="Rerun the flaky e2e specs and fix the worst one." onChange={(e) => setDraft({ ...draft, prompt: e.target.value })} /></div>
          <div className="field-row">
            <div className="field"><span>Schedule</span>
              <CustomSelect
                size="sm"
                ariaLabel="Automation schedule"
                value={draft.scheduleKind ?? "daily"}
                options={AUTOMATION_KINDS.map((k) => ({ value: k.value, label: k.label }))}
                onChange={(val) => setDraft({ ...draft, scheduleKind: val as AutomationScheduleKind })}
              /></div>
            {kind?.needsTime && (
              <div className="field"><span>Time (local)</span>
                <input value={draft.scheduleTime ?? "09:00"} placeholder="09:00" onChange={(e) => setDraft({ ...draft, scheduleTime: e.target.value })} /></div>
            )}
            {draft.scheduleKind === "cron" && (
              <div className="field"><span>Cron (minute hour * * dow)</span>
                <input value={draft.cron ?? ""} placeholder="*/30 8-20 * * 1-5" onChange={(e) => setDraft({ ...draft, cron: e.target.value })} /></div>
            )}
            <div className="field"><span>Connection</span>
              <CustomSelect
                size="sm"
                ariaLabel="Automation connection"
                value={draft.providerId ?? ""}
                options={props.providers.map((p) => ({ value: p.id, label: p.label }))}
                onChange={(val) => {
                  const provider = props.providers.find((p) => p.id === val);
                  setDraft({ ...draft, providerId: val, model: provider?.model ?? draft.model });
                }}
              /></div>
            <div className="field"><span>Model</span>
              <input list="automation-models" value={draft.model ?? ""} placeholder="Session default" onChange={(e) => setDraft({ ...draft, model: e.target.value })} />
              <datalist id="automation-models">
                {(draftProvider?.models ?? []).map((m) => <option key={m} value={m} />)}
              </datalist></div>
            <div className="field"><span>Effort</span>
              <CustomSelect
                size="sm"
                ariaLabel="Automation effort"
                value={draft.effort ?? ""}
                options={[
                  { value: "", label: "session default" },
                  ...EFFORTS.filter((e) => e.value !== "ultracode").map((e) => ({ value: e.value, label: e.label })),
                ]}
                onChange={(val) => setDraft({ ...draft, effort: val || null })}
              /></div>
          </div>
          <div className="field"><span>Precheck command</span>
            <input value={draft.precheck ?? ""} placeholder="git diff --quiet origin/main" onChange={(e) => setDraft({ ...draft, precheck: e.target.value })} /></div>
          <label className="automation-reuse">
            <input type="checkbox" checked={draft.reuseSession ?? true} onChange={(e) => setDraft({ ...draft, reuseSession: e.target.checked })} />
            <span>Reuse session</span>
          </label>
          <div className="automation-form-actions">
            <button className="ghost-mini" onClick={() => setDraft(null)}>Cancel</button>
            <button className="primary-mini" disabled={props.busy} onClick={() => void save()}>{isNew ? "Create" : "Save"}</button>
          </div>
        </div>
      )}

      {props.rows.length === 0 && !draft && (
        <p className="automations-empty">
          No automations yet. Create one to run a prompt on a schedule — nightly dependency
          bumps, weekly triage, flaky-test sweeps. Runs land in a normal session you can open.
        </p>
      )}

      {props.rows.map((a) => (
        <div className={classNames("automation-row", !a.enabled && "off")} key={a.id}>
          <span className={classNames("status-dot", AUTOMATION_OUTCOME[a.lastOutcome ?? ""] ?? "idle")} title={a.lastError ?? a.lastOutcome ?? "never run"} />
          <div className="automation-main">
            <b>{a.name}</b>
            <span>{automationScheduleLabel(a)} · {baseName(a.cwd)}{a.lastRunAt ? ` · last run ${formatDateTime(a.lastRunAt)}` : " · never run"}</span>
          </div>
          <div className="automation-actions-row">
            <button className="ghost-mini" disabled={props.busy} onClick={() => void act(() => api.runAutomation(a.id).then(() => props.onSessionsChanged()))}>Run now</button>
            <button className="ghost-mini" disabled={props.busy} onClick={() => void act(() => api.patchAutomation(a.id, { enabled: !a.enabled }))}>{a.enabled ? "Pause" : "Resume"}</button>
            <button className="ghost-mini" onClick={() => setDraft(a)}>Edit</button>
            <button className="ghost-mini" disabled={props.busy} onClick={() => void configureWebhook(a, a.webhookConfigured)}>{a.webhookConfigured ? "Rotate webhook" : "Enable webhook"}</button>
            {confirmDeleteId === a.id ? (
              <>
                <button className="ghost-mini danger" disabled={props.busy} onClick={() => { setConfirmDeleteId(null); void act(() => api.deleteAutomation(a.id)); }}>Confirm</button>
                <button className="ghost-mini" onClick={() => setConfirmDeleteId(null)}>Cancel</button>
              </>
            ) : (
              <button className="ghost-mini danger" disabled={props.busy} onClick={() => setConfirmDeleteId(a.id)}>Delete</button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
