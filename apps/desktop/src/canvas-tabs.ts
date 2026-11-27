export type CanvasPreviewTab =
  | { id: string; kind: "site"; url: string; live?: boolean }
  | { id: string; kind: "file"; path: string; remote?: boolean; mediaType?: string };

export interface PreviewTabs {
  tabs: CanvasPreviewTab[];
  activeId?: string;
}

export function websiteTab(url: string, live?: boolean): CanvasPreviewTab {
  const address = new URL(url).href;
  return { id: `site:${address}`, kind: "site", url: address, ...(live ? { live } : {}) };
}

export function remoteMediaType(pathname: string): string | undefined {
  if (/\.(png|jpe?g|webp|gif|bmp|avif|ico|svg)$/i.test(pathname)) return "image/*";
  if (/\.(mp4|webm|mov|m4v|ogv)$/i.test(pathname)) return "video/*";
  if (/\.(mp3|wav|ogg|m4a|flac)$/i.test(pathname)) return "audio/*";
  if (/\.pdf$/i.test(pathname)) return "application/pdf";
}

export function openPreviewTab(state: PreviewTabs, tab: CanvasPreviewTab, activate = true): PreviewTabs {
  const existing = state.tabs.find((item) => item.id === tab.id);
  const tabs = existing
    ? state.tabs.map((item) => item.id === tab.id ? { ...item, ...tab } : item)
    : [...state.tabs, tab];
  return { tabs, activeId: activate ? tab.id : state.activeId ?? tab.id };
}

export function closePreviewTab(state: PreviewTabs, id: string): PreviewTabs {
  const index = state.tabs.findIndex((item) => item.id === id);
  if (index < 0) return state;
  const tabs = state.tabs.filter((item) => item.id !== id);
  return { tabs, activeId: state.activeId === id ? (tabs[index] ?? tabs[index - 1])?.id : state.activeId };
}
