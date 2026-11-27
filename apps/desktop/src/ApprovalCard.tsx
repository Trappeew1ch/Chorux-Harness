import { Check, FolderCheck, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { classNames } from "./util";

export interface ApprovalMetadata {
  toolName?: string;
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
  const idx = filePath.lastIndexOf("/");
  if (idx <= 0) return undefined;
  return filePath.slice(0, idx);
}

export function ApprovalCard({ approval, onDecide }: Props) {
  const meta = approval.meta;
  const badge = riskBadge(meta?.riskLevel);
  const pattern = meta?.suggestedPattern ?? meta?.pattern;
  const trustDir = meta?.outsideWorkspace ? parentDirOf(meta?.filePath) : undefined;

  return (
    <div className="ask-card approval-card" role="region" aria-label="Approval required">
      <div className="ask-head">
        {meta?.riskLevel === "destructive-exec" ? <ShieldAlert size={13} /> : <ShieldCheck size={13} />}
        <span>{approval.title || "Approval required"}</span>
        {badge && <em className={classNames("approval-risk-pill", badge.cls)}>{badge.label}</em>}
        {meta?.outsideWorkspace && <em className="approval-risk-pill is-warn">Outside workspace</em>}
      </div>

      {meta?.riskReasons && meta.riskReasons.length > 0 && (
        <div className="approval-reasons">
          {meta.riskReasons.map((reason, i) => (
            <span key={i} className="approval-reason-chip">{reason}</span>
          ))}
        </div>
      )}

      <pre className="approval-detail">{approval.detail}</pre>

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
