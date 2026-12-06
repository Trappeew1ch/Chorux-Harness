export interface BrowserTabInfo {
  targetId: string;
  url: string;
  title: string;
  active: boolean;
}

export interface BrowserLiveState {
  active: boolean;
  sessionId: string;
  profileId: string;
  url: string;
  title: string;
  tabs: BrowserTabInfo[];
  width: number;
  height: number;
  takeover: boolean;
  pausedReason?: string;
  updatedAt: number;
}

export interface BrowserFrameEvent {
  data: string;
  width: number;
  height: number;
  timestamp: number;
}

export type BrowserInputEvent =
  | {
      type: "mouse";
      kind: "move" | "down" | "up" | "wheel";
      x: number;
      y: number;
      button?: "left" | "middle" | "right";
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
      modifiers?: number;
    }
  | {
      type: "key";
      kind: "down" | "up";
      key: string;
      code?: string;
      keyCode?: number;
      text?: string;
      modifiers?: number;
    }
  | { type: "text"; text: string }
  | { type: "navigate"; url: string }
  | { type: "history"; direction: "back" | "forward" | "reload" }
  | { type: "tab"; action: "switch" | "close" | "new"; targetId?: string; url?: string };

export interface CredentialEntryPublic {
  id: string;
  label: string;
  domains: string[];
  username: string;
  hasPassword: boolean;
  hasTotp: boolean;
  notes: string;
  createdAt: number;
  updatedAt: number;
}

export type CredentialSecretField = "username" | "password" | "totp";

export interface CredentialVaultPort {
  list(): CredentialEntryPublic[];
  findForUrl(url: string): CredentialEntryPublic[];
  resolveField(
    credentialId: string,
    field: CredentialSecretField,
    pageUrl: string,
  ): Promise<{ ok: true; value: string; label: string } | { ok: false; error: string }>;
}

export interface BrowserHostPort {
  getState(sessionId: string): BrowserLiveState;
  setTakeover(sessionId: string, takeover: boolean): BrowserLiveState;
  handback(sessionId: string, note?: string): BrowserLiveState;
  dispatchInput(sessionId: string, event: BrowserInputEvent): Promise<void>;
  subscribeFrames(
    sessionId: string,
    onFrame: (frame: BrowserFrameEvent) => void,
    onState?: (state: BrowserLiveState) => void,
  ): () => void;
  close(sessionId?: string): void;
}
