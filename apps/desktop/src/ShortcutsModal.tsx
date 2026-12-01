import { useEffect } from "react";
import { X } from "lucide-react";

interface Props {
  open: boolean;
  onClose: () => void;
}

const GROUPS = [
  {
    title: "Composer & Chat",
    items: [
      { keys: "⌘ K", label: "Command palette & quick actions" },
      { keys: "Shift + Tab", label: "Cycle permission mode (Plan / Ask / Auto / Full)" },
      { keys: "⌘ .", label: "Toggle Chat / Build mode" },
      { keys: "⌘ L", label: "Focus composer" },
      { keys: "⌘ ⇧ E", label: "Expand / collapse multiline prompt editor" },
      { keys: "↑ / ↓", label: "Recall previous sent prompts" },
      { keys: "@", label: "Mention file, folder, diff, console, skill, or session" },
      { keys: "!", label: "Run inline shell command without an LLM turn" },
      { keys: "#", label: "Save persistent note to project MEMORY.md" },
      { keys: "/btw", label: "Ephemeral side question without polluting context" },
      { keys: "/rewind", label: "Rewind workspace code, chat, or both" },
    ],
  },
  {
    title: "Navigation & Canvas",
    items: [
      { keys: "⌘ N", label: "New session" },
      { keys: "⌘ F", label: "Find in conversation & workspaces" },
      { keys: "⌘ \\", label: "Toggle Canvas pane" },
      { keys: "⌘ ↑ / ⌘ ↓", label: "Jump between user turns" },
      { keys: "n / p", label: "Next / previous diff hunk (when reviewing)" },
      { keys: "⌘ ,", label: "Open Settings" },
      { keys: "⌘ /", label: "Toggle this shortcuts guide" },
    ],
  },
];

export function ShortcutsModal({ open, onClose }: Props) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={onClose}>
      <div className="shortcuts-modal" onClick={(e) => e.stopPropagation()}>
        <div className="shortcuts-head">
          <span>Keyboard Shortcuts &amp; Prefixes</span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        </div>
        <div className="shortcuts-grid">
          {GROUPS.map((group) => (
            <section key={group.title} className="shortcuts-group">
              <h3>{group.title}</h3>
              <div className="shortcuts-list">
                {group.items.map((item) => (
                  <div key={item.keys} className="shortcut-row">
                    <span>{item.label}</span>
                    <kbd>{item.keys}</kbd>
                  </div>
                ))}
              </div>
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}
