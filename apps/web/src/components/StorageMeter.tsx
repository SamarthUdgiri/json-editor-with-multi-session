import { LIMITS } from "@collab-ws/shared";
import { AlertTriangle, HardDrive } from "lucide-react";

export interface StorageMeterProps {
  usedBytes: number;
  maxBytes?: number;
  snapshotBytes?: number;
}

const WARNING_RATIO = 0.875; // 3.5 MB / 4 MB

export function formatStorageBytes(bytes: number): string {
  const safe = Math.max(0, bytes);
  if (safe < 1024) {
    return `${safe} B`;
  }
  if (safe < 1024 * 1024) {
    return `${(safe / 1024).toFixed(1).replace(/\.0$/, "")} KB`;
  }
  return `${(safe / (1024 * 1024)).toFixed(2).replace(/\.?0+$/, "")} MB`;
}

/**
 * Displays live encrypted Workspace byte usage against the 4 MB soft cap,
 * surfacing a warning state at >= 87.5% (3.5 MB / 4 MB) and critical at >= 100%.
 */
export function StorageMeter({
  usedBytes,
  maxBytes = LIMITS.CHECKPOINT_SOFT_BYTES,
  snapshotBytes = 0,
}: StorageMeterProps) {
  const safeMax = Math.max(1, maxBytes);
  const ratio = Math.max(0, usedBytes) / safeMax;
  const percent = Math.min(100, Math.round(ratio * 100));
  const isCritical = ratio >= 1;
  const isWarning = ratio >= WARNING_RATIO;
  const status = isCritical ? "critical" : isWarning ? "warning" : "normal";

  const barColor = isCritical
    ? "bg-[var(--accent-danger)]"
    : isWarning
      ? "bg-[var(--accent-warning)]"
      : "bg-[var(--accent-primary)]";

  const containerStyle = isCritical
    ? "border-[var(--accent-danger)]/50 bg-[var(--accent-danger)]/10 text-red-300"
    : isWarning
      ? "border-[var(--accent-warning)]/50 bg-[var(--accent-warning)]/10 text-amber-300"
      : "border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]";

  const usedLabel = formatStorageBytes(usedBytes);
  const maxLabel = formatStorageBytes(safeMax);
  const snapshotLabel =
    snapshotBytes > 0 ? ` · Snapshots: ${formatStorageBytes(snapshotBytes)}` : "";

  return (
    <div
      data-testid="storage-meter"
      data-storage-status={status}
      title={`Live workspace ciphertext: ${usedLabel} / ${maxLabel} soft cap (5 MB hard ceiling)${snapshotLabel}`}
      className={`inline-flex items-center gap-2 rounded border px-2 py-1 text-[11px] ${containerStyle}`}
    >
      {isWarning ? (
        <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      ) : (
        <HardDrive className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      )}
      <div className="flex flex-col gap-0.5">
        <div className="flex items-center gap-1.5 font-mono leading-none">
          <span>
            {usedLabel} / {maxLabel}
          </span>
          {isWarning && (
            <span className="font-sans text-[10px] font-semibold uppercase tracking-wide">
              {isCritical ? "Over cap" : "Near cap"}
            </span>
          )}
        </div>
        <div
          role="progressbar"
          aria-label="Workspace storage usage"
          aria-valuenow={Math.max(0, usedBytes)}
          aria-valuemin={0}
          aria-valuemax={safeMax}
          className="h-1 w-24 overflow-hidden rounded-full bg-[var(--bg-canvas)]"
        >
          <div
            className={`h-full transition-all duration-200 ${barColor}`}
            style={{ width: `${percent}%` }}
          />
        </div>
      </div>
    </div>
  );
}
