import { DEFAULT_COMPUTER_USE_CONFIG, type ComputerInputMode, type ComputerUseConfig, type Risk } from "@chorux/core";
import { z } from "zod";
import type { ComputerDecisionResult, ToolContext, ToolDefinition } from "../index";
import { checkToolPermission } from "../mac-automation";
import { getSharedNativeAXClient, resolveNativeAxHelperPath } from "./native-ax-client";

const SuperComputerSchema = z.object({
  action: z.enum([
    "status",
    "request_permissions",
    "list_windows",
    "observe",
    "command",
    "press_handle",
    "set_handle_value",
    "overlay",
    "stop",
  ]),
  app: z.string().min(1).max(200).optional(),
  pid: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(200).optional(),
  mode: z.enum(["dry-run", "background", "drive", "guide"]).optional(),
  command: z.string().min(1).max(4000).optional().describe(
    'Single Glide command line (NOT prose): open "Google Chrome", open "https://mail.google.com", click X Y [left|right], double X Y, move X Y, drag X1 Y1 X2 Y2, scroll X Y DX DY, type "text", press cmd+l, press return, say "text", point X Y ["label"], circle X Y R, highlight X Y W H, clear, done "summary"',
  ),
  instant: z.string().min(1).max(500).optional(),
  goal: z.string().min(1).max(500).optional(),
  handle: z.string().min(1).max(120).optional(),
  elementLabel: z.string().max(240).optional(),
  value: z.string().max(4000).optional(),
  expectedPid: z.number().int().positive().optional(),
  expectedStartSec: z.number().int().nonnegative().optional(),
  expectedStartUsec: z.number().int().nonnegative().optional(),
  accessibility: z.boolean().optional(),
  screenRecording: z.boolean().optional(),
  overlayAction: z.enum(["status", "say", "point", "highlight", "circle", "arrow", "clear", "done", "error", "hide"]).optional(),
  text: z.string().max(1000).optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional(),
  x2: z.number().optional(),
  y2: z.number().optional(),
  seconds: z.number().positive().max(30).optional(),
}).strict();

const MUTATING_ACTIONS = new Set(["command", "press_handle", "set_handle_value"]);

function resolveConfig(ctx: ToolContext): ComputerUseConfig {
  if (ctx.getComputerConfig) return ctx.getComputerConfig();
  return {
    ...DEFAULT_COMPUTER_USE_CONFIG,
    flags: ctx.computerFlags?.snapshot() ?? DEFAULT_COMPUTER_USE_CONFIG.flags,
  };
}

function resolveMode(requested: ComputerInputMode | undefined, config: ComputerUseConfig): {
  mode: ComputerInputMode;
  downgradedFromDrive: boolean;
} {
  const target = requested ?? config.inputMode;
  if (target === "drive" && !config.allowDrive) {
    return { mode: "background", downgradedFromDrive: true };
  }
  return { mode: target, downgradedFromDrive: false };
}

function formatPermissionGuidance(caps: { accessibilityTrusted: boolean; screenRecordingAllowed: boolean }): string {
  const missing: string[] = [];
  if (!caps.accessibilityTrusted) missing.push("Accessibility");
  if (!caps.screenRecordingAllowed) missing.push("Screen Recording");
  return `macOS permissions missing (${missing.join(", ")}). Ask the user to open Chorux Settings -> Super Computer Use, click Grant Accessibility / Grant Screen Recording, toggle Chorux ON in System Settings -> Privacy & Security, and then click Refresh.`;
}

export const SuperComputerTool: ToolDefinition<typeof SuperComputerSchema> = {
  name: "SuperComputer",
  description:
    'Chorux Glide desktop controller backed by macOS native AX (chorux-ax-helper), smooth ease-in-out on-screen cursor & HUD overlay, zero-LLM EN/RU instant commands, and the configured Decision Model. Always use observe(app) to get live UI elements & [x,y,w,h] frames, or command with ONE valid Glide line (e.g. open "Google Chrome", open "https://mail.google.com", press cmd+l, click 420 260, type "hello", press return).',
  schema: SuperComputerSchema,
  risk: "destructive-exec",
  riskFor(input) {
    const action = (input as { action?: string } | null)?.action;
    return action && MUTATING_ACTIONS.has(action) ? "destructive-exec" : "read-only";
  },
  concurrency: "serial",
  async execute(input, ctx) {
    const isMutating = MUTATING_ACTIONS.has(input.action);
    const risk: Risk = isMutating ? "destructive-exec" : "read-only";

    const denied = await checkToolPermission({
      toolName: "SuperComputer",
      risk,
      action: input.action,
      detail: input.app ?? input.command ?? input.instant ?? input.overlayAction,
      blockInReadonly: isMutating,
      requireApprovalInAsk: isMutating,
      requireApprovalInAuto: false,
      approvalTitle: `SuperComputer (${input.action})`,
      approvalDetail: input.command ?? input.instant ?? input.handle ?? input.app ?? input.action,
    }, ctx);
    if (denied) return denied;

    if (process.platform !== "darwin") {
      return { content: "SuperComputer native stack requires macOS (darwin).", isError: true };
    }

    const helperPath = resolveNativeAxHelperPath();
    const config = resolveConfig(ctx);
    const client = getSharedNativeAXClient();

    if (!helperPath) {
      return {
        content: JSON.stringify({
          error: "chorux-ax-helper binary not found. Open Settings -> Super Computer Use or rebuild ChoruxAX.",
          config,
        }),
        isError: true,
      };
    }

    try {
      if (input.action === "status") {
        const capabilities = await client.capabilities(ctx.signal).catch(() => null);
        return {
          content: JSON.stringify({
            helperAvailable: true,
            helperPath,
            config,
            capabilities,
          }),
        };
      }

      if (input.action === "request_permissions") {
        const capabilities = await client.requestPermissions({
          accessibility: input.accessibility ?? true,
          screenRecording: input.screenRecording ?? true,
        }, ctx.signal);
        return {
          content: JSON.stringify({
            capabilities,
            guidance: !capabilities.accessibilityTrusted || !capabilities.screenRecordingAllowed
              ? formatPermissionGuidance(capabilities)
              : "All required macOS permissions are granted.",
          }),
        };
      }

      if (input.action === "overlay") {
        const res = await client.overlay({
          action: input.overlayAction ?? "status",
          text: input.text,
          x: input.x,
          y: input.y,
          width: input.width,
          height: input.height,
          x2: input.x2,
          y2: input.y2,
          seconds: input.seconds,
        }, ctx.signal);
        return { content: JSON.stringify(res) };
      }

      if (input.action === "stop") {
        const res = await client.cancel("tool_stop");
        return { content: JSON.stringify(res) };
      }

      if (input.action === "list_windows") {
        const res = await client.listWindows({
          app: input.app,
          excludedApps: config.excludedApps,
        }, ctx.signal);
        return { content: JSON.stringify(res) };
      }

      if (input.action === "observe") {
        const caps = await client.capabilities(ctx.signal).catch(() => null);
        if (caps && !caps.accessibilityTrusted) {
          return {
            content: `${formatPermissionGuidance(caps)} Current status: Accessibility=${caps.accessibilityTrusted}, ScreenRecording=${caps.screenRecordingAllowed}.`,
            isError: true,
          };
        }
        const obs = await client.observe({
          app: input.app,
          pid: input.pid,
          limit: input.limit ?? 80,
          excludedApps: config.excludedApps,
        }, ctx.signal);
        return { content: JSON.stringify(obs) };
      }

      // Mutating / Glide command & handle execution paths
      const { mode, downgradedFromDrive } = resolveMode(input.mode, config);

      if (input.action === "command") {
        let rawCmd = input.command?.trim();
        if (rawCmd) {
          const actMatch = /^(?:activate|focus)\s+(.+)$/i.exec(rawCmd);
          if (actMatch && !/^focus\s+#\d+/i.test(rawCmd)) {
            const inner = actMatch[1].trim().replace(/^["']|["']$/g, "");
            rawCmd = `open ${JSON.stringify(inner)}`;
          } else {
            const openUnquoted = /^open\s+([^\s"'].*)$/i.exec(rawCmd);
            if (openUnquoted) {
              rawCmd = `open ${JSON.stringify(openUnquoted[1].trim())}`;
            }
          }
        }
        const rawInstant = input.instant?.trim();
        if (!rawCmd && !rawInstant) {
          return { content: "Provide 'command' (Glide line) or 'instant' (natural EN/RU phrase).", isError: true };
        }

        let decision: ComputerDecisionResult | null = null;
        if (ctx.evaluateComputerCommand) {
          decision = await ctx.evaluateComputerCommand({
            command: rawCmd,
            instant: rawInstant,
            mode,
            targetApp: input.app,
            elementLabel: input.elementLabel,
            goal: input.goal,
          }, ctx.signal);
        }

        if (decision?.verdict === "deny") {
          return {
            content: JSON.stringify({ denied: true, decision }),
            isError: true,
          };
        }

        if (decision?.verdict === "confirm" && config.confirmations && ctx.requestApproval) {
          const approved = await ctx.requestApproval(
            "Confirm SuperComputer action",
            `${decision.reason} (${decision.backend}${decision.model ? ` · ${decision.model}` : ""}) -> ${decision.resolvedCommand ?? rawCmd ?? rawInstant}`,
          );
          if (approved === false || (typeof approved === "object" && !approved.approved)) {
            return { content: JSON.stringify({ denied: true, reason: "Operator declined confirmation", decision }), isError: true };
          }
        }

        const commandLine = decision?.resolvedCommand ?? rawCmd;
        if (!commandLine) {
          return { content: "Could not resolve command line from instant phrase.", isError: true };
        }

        const res = await client.perform({
          mode,
          allowDrive: config.allowDrive,
          app: input.app,
          command: commandLine,
          excludedApps: config.excludedApps,
        }, ctx.signal);

        return {
          content: JSON.stringify({
            ...res,
            mode,
            downgradedFromDrive,
            decision,
          }),
        };
      }

      if (input.action === "press_handle" || input.action === "set_handle_value") {
        if (!input.handle) {
          return { content: `'${input.action}' requires 'handle' from observe.`, isError: true };
        }
        if (input.action === "set_handle_value" && input.value === undefined) {
          return { content: "'set_handle_value' requires 'value'.", isError: true };
        }

        const syntheticCmd = input.action === "press_handle"
          ? "press #1"
          : `type #1 ${JSON.stringify(input.value ?? "")}`;

        let decision: ComputerDecisionResult | null = null;
        if (ctx.evaluateComputerCommand) {
          decision = await ctx.evaluateComputerCommand({
            command: syntheticCmd,
            mode,
            targetApp: input.app,
            elementLabel: input.elementLabel,
            goal: input.goal,
          }, ctx.signal);
        }
        if (decision?.verdict === "deny") {
          return { content: JSON.stringify({ denied: true, decision }), isError: true };
        }
        if (decision?.verdict === "confirm" && config.confirmations && ctx.requestApproval) {
          const approved = await ctx.requestApproval(
            `Confirm SuperComputer ${input.action}`,
            `${decision.reason} -> handle ${input.handle}${input.elementLabel ? ` (${input.elementLabel})` : ""}`,
          );
          if (approved === false || (typeof approved === "object" && !approved.approved)) {
            return { content: JSON.stringify({ denied: true, reason: "Operator declined confirmation", decision }), isError: true };
          }
        }

        const res = await client.perform({
          mode,
          allowDrive: config.allowDrive,
          app: input.app,
          handle: input.handle,
          action: input.action === "press_handle" ? "press" : "setValue",
          value: input.value,
          expectedPid: input.expectedPid,
          expectedStartSec: input.expectedStartSec,
          expectedStartUsec: input.expectedStartUsec,
          excludedApps: config.excludedApps,
        }, ctx.signal);

        return {
          content: JSON.stringify({
            ...res,
            mode,
            downgradedFromDrive,
            decision,
          }),
        };
      }

      return { content: `Unsupported action: ${input.action}`, isError: true };
    } catch (error) {
      if (ctx.signal.aborted) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      return { content: msg, isError: true };
    }
  },
};
