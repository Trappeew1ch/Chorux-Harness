import { useEffect, useState } from "react";
import { Activity, ChevronDown, Eye, EyeOff, RotateCw, Square, Terminal } from "lucide-react";
import type { BackgroundTask } from "./types";
import { classNames, timeAgo } from "./util";

export function BackgroundPanel({ tasks, hiddenInChat, onToggleChat, onLog, onStop, onRestart }: {
  tasks: BackgroundTask[];
  hiddenInChat: boolean;
  onToggleChat: () => void;
  onLog: (id: string) => Promise<string>;
  onStop: (id: string) => Promise<void>;
  onRestart: (command: string) => Promise<void>;
}) {
  const [openId, setOpenId] = useState<string>();
  const [history, setHistory] = useState(false);
  const [log, setLog] = useState<string>();
  const active = tasks.filter((task) => task.status === "running").toReversed();
  const finished = tasks.filter((task) => task.status !== "running").toReversed();
  const openStatus = tasks.find((task) => task.id === openId)?.status;
  useEffect(() => {
    if (!openId || !openStatus) return;
    let current = true;
    setLog(undefined);
    async function update() {
      try {
        const output = await onLog(openId!);
        if (current) setLog(output.trim() ? output : "No output yet.");
      } catch { if (current) setLog("Log unavailable."); }
    }
    void update();
    const timer = openStatus === "running" ? window.setInterval(() => void update(), 1800) : undefined;
    return () => { current = false; window.clearInterval(timer); };
  }, [onLog, openId, openStatus]);

  function renderTask(task: BackgroundTask) {
    const expanded = openId === task.id;
    const state = task.status === "running" ? "Running" : task.status === "killed" ? "Stopped"
      : task.exitCode === undefined ? "Exited" : task.exitCode === 0 ? "Finished" : `Exit ${task.exitCode}`;
    const symbol = task.status === "running" ? "running" : task.exitCode ? "failed" : task.status;
    return <article className="process-card" key={task.id}>
      <div className="process-row">
        <button className="process-details" aria-expanded={expanded} onClick={() => setOpenId(expanded ? undefined : task.id)}>
          <span className="process-icon"><Terminal size={14} /></span>
          <span className="process-name">
            <b title={task.command}>{task.description || task.command}</b>
            <small><span className={classNames("process-status", symbol)}>{state}</span>{task.port ? ` · :${task.port}` : ""} · {timeAgo(task.startedAt)}</small>
          </span>
          <ChevronDown size={13} className={classNames("process-chevron", expanded && "open")} />
        </button>
        {task.status === "running"
          ? <button className="icon-btn process-stop" title="Stop process" aria-label="Stop process" onClick={() => void onStop(task.id)}><Square size={12} /></button>
          : <button className="icon-btn" title="Restart process" aria-label="Restart process" onClick={() => void onRestart(task.command)}><RotateCw size={13} /></button>}
      </div>
      {expanded && <div className="process-log"><div title={task.cwd}>{task.cwd}</div><pre>{log ?? "Loading log…"}</pre></div>}
    </article>;
  }

  return <div className="process-panel">
    <div className="process-panel-head">
      <h3><Activity size={15} /> Background <span>{active.length} active</span></h3>
      <button className="ghost-mini" aria-pressed={hiddenInChat} onClick={onToggleChat}>
        {hiddenInChat ? <Eye size={13} /> : <EyeOff size={13} />} {hiddenInChat ? "Show in chat" : "Hide from chat"}
      </button>
    </div>
    {active.length ? active.map(renderTask) : <p className="process-empty">No running processes.</p>}
    {finished.length > 0 && <>
      <button className="process-history" aria-expanded={history} onClick={() => {
        if (history && finished.some((task) => task.id === openId)) setOpenId(undefined);
        setHistory(!history);
      }}>
        <ChevronDown size={13} className={classNames("process-chevron", history && "open")} /> Finished <span>{finished.length}</span>
      </button>
      {history && finished.map(renderTask)}
    </>}
  </div>;
}
