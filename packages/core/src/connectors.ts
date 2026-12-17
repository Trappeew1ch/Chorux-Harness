export type BotConnectorCategory = "code" | "mail" | "social" | "messaging" | "web";

export type BotConnectorAuthType = "cli-or-token" | "os-native" | "browser-vault" | "bot-token";

export type BotConnectorAccess = "read" | "act";

export type BotConnectorStatus = "available" | "connecting" | "connected" | "error";

export type BotConnectorSessionState =
  | "none"
  | "profile_created"
  | "session_saved"
  | "verified"
  | "unverified";

export interface BotConnectorPublic {
  id: string;
  kind: string;
  label: string;
  description: string;
  category: BotConnectorCategory;
  authType: BotConnectorAuthType;
  status: BotConnectorStatus;
  sessionState?: BotConnectorSessionState;
  verified?: boolean;
  verificationNote?: string;
  accountLabel?: string;
  loginUrl?: string;
  domains?: string[];
  defaultAccess: BotConnectorAccess;
  botGrants: Record<string, BotConnectorAccess>;
  teamAccess?: BotConnectorAccess;
  autoDetected?: string;
  custom?: boolean;
  error?: string;
  updatedAt?: number;
}

export interface BrowserVaultProfile {
  id: string;
  label: string;
  dir: string;
  domains: string[];
  access: BotConnectorAccess;
}

export interface ConnectorToolCall {
  action: "status" | "github" | "mail" | "telegram";
  op?: string;
  connectorId?: string;
  repo?: string;
  number?: number;
  query?: string;
  messageId?: string;
  to?: string;
  subject?: string;
  title?: string;
  body?: string;
  text?: string;
  chatId?: string;
  mailbox?: string;
  limit?: number;
}

export interface ConnectorBridge {
  status(): Promise<BotConnectorPublic[]>;
  run(call: ConnectorToolCall, signal?: AbortSignal): Promise<{ content: string; isError?: boolean }>;
}
