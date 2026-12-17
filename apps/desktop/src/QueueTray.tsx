import { useRef, useState } from "react";
import { GripVertical, Paperclip, X } from "lucide-react";
import type { Attachment, Effort } from "./types";
import { classNames } from "./util";

export interface QueuedMessage {
  orchestration?: import("@chorux/core").Orchestration;
  id: string;
  sessionId: string;
  text: string;
  attachments: Attachment[];
  effort: Effort;
}

interface Props {
  items: QueuedMessage[];
  running: boolean;
  syncing: boolean;
  isCommand: (text: string) => boolean;
  onSendNow: (id: string) => void;
  onRemove: (id: string) => void;
  onReorder: (fromId: string, toId: string) => void;
  onStep: (id: string, delta: -1 | 1) => void;
}

export function QueueTray({
  items,
  running,
  syncing,
  isCommand,
  onSendNow,
  onRemove,
  onReorder,
  onStep,
}: Props) {
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const activeDrag = useRef<string | null>(null);

  if (!items.length) return null;

  function onGripPointerDown(e: React.PointerEvent, id: string) {
    if (e.button !== 0 || items.length < 2) return;
    e.preventDefault();
    activeDrag.current = id;
    setDraggingId(id);
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }

  function onGripPointerMove(e: React.PointerEvent) {
    const id = activeDrag.current;
    if (!id) return;
    for (const item of items) {
      if (item.id === id) continue;
      const el = rowRefs.current.get(item.id);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (e.clientY >= rect.top && e.clientY <= rect.bottom) {
        onReorder(id, item.id);
        break;
      }
    }
  }

  function endDrag() {
    activeDrag.current = null;
    setDraggingId(null);
  }

  return (
    <div className="queue-tray" role="list" aria-label="Queued messages">
      {items.map((item, index) => {
        const command = isCommand(item.text);
        const blocked = running && command;
        const nextUp = index === items.length - 1;
        const preview = item.text.replace(/\s+/g, " ").trim();
        const fallbackLabel = item.attachments.length === 1
          ? item.attachments[0].name
          : `${item.attachments.length} attachments`;

        return (
          <div
            key={item.id}
            role="listitem"
            ref={(el) => {
              if (el) rowRefs.current.set(item.id, el);
              else rowRefs.current.delete(item.id);
            }}
            className={classNames(
              "queue-row",
              draggingId === item.id && "dragging",
              nextUp && items.length > 1 && "next",
            )}
            title={item.text || fallbackLabel}
          >
            <button
              type="button"
              className={classNames("queue-grip", items.length < 2 && "disabled")}
              aria-label="Drag or use arrow keys to reorder queued message"
              title="Drag to reorder · bottom message sends next"
              onPointerDown={(e) => onGripPointerDown(e, item.id)}
              onPointerMove={onGripPointerMove}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onKeyDown={(e) => {
                if (e.key === "ArrowUp") { e.preventDefault(); onStep(item.id, -1); }
                else if (e.key === "ArrowDown") { e.preventDefault(); onStep(item.id, 1); }
              }}
            >
              <GripVertical size={13} />
            </button>

            <span className="queue-row-text">
              {preview || fallbackLabel}
            </span>

            {item.attachments.length > 0 && preview && (
              <span className="queue-row-attach" title={`${item.attachments.length} attachment(s)`}>
                <Paperclip size={10} /> {item.attachments.length}
              </span>
            )}

            <div className="queue-row-actions">
              <button
                type="button"
                className="queue-row-send"
                disabled={blocked || syncing}
                title={blocked
                  ? "Commands can run once the current task finishes"
                  : running ? "Send now — steers this into the running agent" : "Send now"}
                onClick={() => onSendNow(item.id)}
              >
                Send now
              </button>
              <button
                type="button"
                className="queue-row-remove"
                aria-label="Remove from queue"
                title="Remove from queue"
                onClick={() => onRemove(item.id)}
              >
                <X size={12} />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
