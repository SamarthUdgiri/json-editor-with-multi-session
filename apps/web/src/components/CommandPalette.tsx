import { useEffect, useMemo, useState } from "react";
import { Command, Search } from "lucide-react";

export interface CommandPaletteAction {
  id: string;
  label: string;
  category: string;
  shortcut?: string;
  disabled?: boolean;
  onSelect: () => void;
}

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  actions: CommandPaletteAction[];
}

export function CommandPalette({ open, onClose, actions }: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [open]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) ||
        a.category.toLowerCase().includes(q),
    );
  }, [actions, query]);

  const safeIndex =
    filtered.length === 0 ? 0 : Math.min(activeIndex, filtered.length - 1);

  if (!open) {
    return null;
  }

  const runAction = (action: CommandPaletteAction): void => {
    if (action.disabled) return;
    onClose();
    action.onSelect();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-20 p-4 print:hidden"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        className="w-full max-w-lg overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl"
      >
        <div className="flex items-center gap-2 border-b border-[var(--border-subtle)] px-3 py-2.5">
          <Search className="h-4 w-4 text-[var(--text-muted)]" />
          <input
            type="text"
            aria-label="Command search"
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                if (filtered.length > 0) {
                  setActiveIndex((i) => (i + 1) % filtered.length);
                }
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                if (filtered.length > 0) {
                  setActiveIndex((i) => (i - 1 + filtered.length) % filtered.length);
                }
              } else if (e.key === "Enter") {
                e.preventDefault();
                const target = filtered[safeIndex];
                if (target) {
                  runAction(target);
                }
              }
            }}
            placeholder="Type a command or document name…"
            className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <span className="inline-flex items-center gap-0.5 rounded border border-[var(--border-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            <Command className="h-2.5 w-2.5" />K
          </span>
        </div>

        <ul
          role="listbox"
          aria-label="Available commands"
          className="max-h-72 overflow-y-auto p-1.5 text-xs"
        >
          {filtered.length === 0 ? (
            <li className="px-3 py-4 text-center text-[var(--text-muted)]">
              No matching commands.
            </li>
          ) : (
            filtered.map((action, idx) => {
              const isSelected = idx === safeIndex;
              return (
                <li key={action.id} role="option" aria-selected={isSelected}>
                  <button
                    type="button"
                    disabled={action.disabled}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => runAction(action)}
                    className={`flex w-full items-center justify-between rounded px-2.5 py-2 text-left disabled:cursor-not-allowed disabled:opacity-40 ${
                      isSelected
                        ? "bg-[var(--accent-primary)]/15 text-[var(--text-primary)]"
                        : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="shrink-0 rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                        {action.category}
                      </span>
                      <span className="truncate font-medium">{action.label}</span>
                    </div>
                    {action.shortcut && (
                      <span className="ml-2 shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {action.shortcut}
                      </span>
                    )}
                  </button>
                </li>
              );
            })
          )}
        </ul>
      </div>
    </div>
  );
}
