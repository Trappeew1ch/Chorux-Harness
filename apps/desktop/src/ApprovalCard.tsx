import { Check, FolderCheck, ShieldAlert, ShieldCheck, UserCheck, X } from "lucide-react";
import { classNames } from "./util";

export interface ApprovalMetadata {
  toolName?: string;
  actor?: string;
  account?: string;
  summary?: string;
  command?: string;
  filePath?: string;
  pattern?: string;
  suggestedPattern?: string;
  diffPreview?: string;
  riskLevel?: "read-only" | "reversible-write" | "destructive-exec" | "external";
  riskReasons?: string[];
  categories?: string[];
  outsideWorkspace?: boolean;
}

export interface PendingApprovalView {
  requestId: string;
  title: string;
  detail: string;
  integration?: string;
  meta?: ApprovalMetadata;
}

interface Props {
  approval: PendingApprovalView;
  onDecide: (
    requestId: string,
    decision: "deny" | "once" | "session" | "always",
    opts?: { pattern?: string; trustPath?: string },
  ) => void;
}

function riskBadge(level?: ApprovalMetadata["riskLevel"]) {
  if (level === "destructive-exec") return { label: "Destructive / Exec", cls: "is-danger" };
  if (level === "external") return { label: "External / OS", cls: "is-warn" };
  if (level === "reversible-write") return { label: "Write", cls: "is-accent" };
  if (level === "read-only") return { label: "Read-only", cls: "is-safe" };
  return undefined;
}

function parentDirOf(filePath?: string): string | undefined {
  if (!filePath) return undefined;
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (idx <= 0) return undefined;
  return filePath.slice(0, idx);
}

function describeApprovalAction(approval: PendingApprovalView): string {
  const meta = approval.meta;
  const actor = meta?.actor?.trim() || "Agent";
  const rawAction = (approval.title || meta?.toolName || "perform an action").trim();
  const action = rawAction.charAt(0).toLowerCase() + rawAction.slice(1);
  const account = meta?.account?.trim() || approval.integration?.trim();
  const target = meta?.filePath ?? meta?.summary;
  const accountClause = account ? ` via ${account}` : "";
  const targetClause = target && !target.includes("\n") && target.length <= 120 ? ` (${target})` : "";
  return `${actor} wants to ${action}${accountClause}${targetClause}.`;
}

export function ApprovalCard({ approval, onDecide }: Props) {
  const meta = approval.meta;
  const badge = riskBadge(meta?.riskLevel);
  const pattern = meta?.suggestedPattern ?? meta?.pattern;
  const trustDir = meta?.outsideWorkspace ? parentDirOf(meta?.filePath) : undefined;
  const plainStatement = describeApprovalAction(approval);
  const technicalDetail = meta?.command || approval.detail || meta?.summary;

  return (
    <div className="ask-card approval-card" role="region" aria-label="Approval required">
      <div className="ask-head">
        {meta?.riskLevel === "destructive-exec" ? <ShieldAlert size={13} /> : <ShieldCheck size={13} />}
        <span>{approval.title || "Approval required"}</span>
        {badge && <em className={classNames("approval-risk-pill", badge.cls)}>{badge.label}</em>}
        {meta?.outsideWorkspace && <em className="approval-risk-pill is-warn">Outside workspace</em>}
      </div>

      <p className="approval-summary-lead">{plainStatement}</p>

      {(meta?.actor || meta?.account || approval.integration) && (
        <div className="approval-reasons">
          {meta?.actor && (
            <span className="approval-reason-chip approval-actor-chip">
              <UserCheck size={10} /> {meta.actor}
            </span>
          )}
          {(meta?.account || approval.integration) && (
            <span className="approval-reason-chip">
              Account: {meta?.account ?? approval.integration}
            </span>
          )}
        </div>
      )}

      {meta?.riskReasons && meta.riskReasons.length > 0 && (
        <div className="approval-reasons">
          {meta.riskReasons.map((reason, i) => (
            <span key={i} className="approval-reason-chip">{reason}</span>
          ))}
        </div>
      )}

      {technicalDetail && <pre className="approval-detail">{technicalDetail}</pre>}

      {meta?.diffPreview && (
        <pre className="approval-diff-preview">{meta.diffPreview}</pre>
      )}

      <div className="approval-actions-row">
        <button
          type="button"
          className="ghost"
          onClick={() => onDecide(approval.requestId, "deny")}
        >
          <X size={13} />
          <span>Deny</span>
        </button>

        <button
          type="button"
          className="primary-mini"
          onClick={() => onDecide(approval.requestId, "once")}
        >
          <Check size={13} />
          <span>Approve once</span>
        </button>

        {pattern && (
          <button
            type="button"
            className="ghost-mini approval-rule-btn"
            title={`Allow "${pattern}" for this session`}
            onClick={() => onDecide(approval.requestId, "session", { pattern })}
          >
            <span>Allow session</span>
          </button>
        )}

        {pattern && (
          <button
            type="button"
            className="ghost-mini approval-rule-btn"
            title={`Always allow "${pattern}"`}
            onClick={() => onDecide(approval.requestId, "always", { pattern })}
          >
            <span>Always ({pattern})</span>
          </button>
        )}

        {trustDir && (
          <button
            type="button"
            className="ghost-mini approval-rule-btn"
            title={`Add ${trustDir} to Trusted Paths`}
            onClick={() => onDecide(approval.requestId, "always", { trustPath: trustDir })}
          >
            <FolderCheck size={12} />
            <span>Trust folder</span>
          </button>
        )}
      </div>
    </div>
  );
}
