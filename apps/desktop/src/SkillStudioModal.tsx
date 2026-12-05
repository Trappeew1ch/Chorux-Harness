import { useEffect, useState } from "react";
import { Check, Loader2, Sparkles, X } from "lucide-react";
import { api } from "./api";

interface Props {
  open: boolean;
  sessionId?: string;
  onClose: () => void;
  onSaved: (skillName: string) => void;
  onToast: (text: string, kind?: "info" | "error" | "success") => void;
}

export function SkillStudioModal({ open, sessionId, onClose, onSaved, onToast }: Props) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [slug, setSlug] = useState("");
  const [content, setContent] = useState("");

  useEffect(() => {
    if (!open || !sessionId) return;
    let cancelled = false;
    setLoading(true);
    void api.draftSkillFromSession(sessionId)
      .then((draft) => {
        if (cancelled) return;
        setSlug(draft.slug);
        setContent(draft.content);
      })
      .catch((err) => {
        if (!cancelled) onToast(err instanceof Error ? err.message : "Could not draft skill", "error");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [open, sessionId]);

  if (!open) return null;

  const validSlug = /^[a-z0-9][a-z0-9-_]{0,60}$/.test(slug.trim());

  async function save() {
    if (!sessionId || !validSlug || !content.trim() || saving) return;
    setSaving(true);
    try {
      const res = await api.saveSkillFromStudio(sessionId, { slug: slug.trim(), content });
      onSaved(res.skill.name);
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Could not save skill", "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Skill Studio" onMouseDown={onClose}>
      <div className="skill-studio-modal" onMouseDown={(e) => e.stopPropagation()}>
        <header className="skill-studio-head">
          <div className="skill-studio-title">
            <Sparkles size={15} />
            <div>
              <b>Save session as Skill</b>
              <span>Package this workflow as a reusable `/skill` in your workspace.</span>
            </div>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close Skill Studio">
            <X size={15} />
          </button>
        </header>

        {loading ? (
          <div className="skill-studio-loading">
            <Loader2 size={16} className="spin" />
            <span>Distilling steps and verification commands from session…</span>
          </div>
        ) : (
          <>
            <div className="skill-studio-field">
              <label htmlFor="skill-studio-slug">Skill slug</label>
              <div className="skill-studio-slug-row">
                <input
                  id="skill-studio-slug"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-_]/g, "-"))}
                  placeholder="my-workflow"
                  spellCheck={false}
                />
                <code>.chorux/skills/{slug.trim() || "<slug>"}/SKILL.md</code>
              </div>
              {!validSlug && slug.length > 0 && (
                <small className="skill-studio-err">Use lowercase letters, numbers, hyphens, or underscores.</small>
              )}
            </div>

            <div className="skill-studio-field">
              <label htmlFor="skill-studio-content">SKILL.md</label>
              <textarea
                id="skill-studio-content"
                className="skill-studio-editor"
                value={content}
                onChange={(e) => setContent(e.target.value)}
                spellCheck={false}
              />
            </div>

            <footer className="skill-studio-foot">
              <span className="skill-studio-hint">Run anytime with <code>/skill {slug.trim() || "name"}</code></span>
              <div className="skill-studio-actions">
                <button type="button" className="ghost" onClick={onClose}>Cancel</button>
                <button
                  type="button"
                  className="primary-mini"
                  disabled={!sessionId || !validSlug || !content.trim() || saving}
                  onClick={() => void save()}
                >
                  {saving ? <Loader2 size={12} className="spin" /> : <Check size={12} />}
                  {saving ? "Saving…" : "Save skill"}
                </button>
              </div>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}
