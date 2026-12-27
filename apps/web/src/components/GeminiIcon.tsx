import { useId } from "react";

export function GeminiIcon({ className = "h-3.5 w-3.5" }: { className?: string }) {
  const rawId = useId();
  const gradId = `gemini-grad-${rawId.replace(/:/g, "")}`;

  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <defs>
        <linearGradient id={gradId} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#4285F4" />
          <stop offset="50%" stopColor="#9B72CB" />
          <stop offset="100%" stopColor="#38BDF8" />
        </linearGradient>
      </defs>
      <path
        d="M12 2C12.35 7.4 16.6 11.65 22 12C16.6 12.35 12.35 16.6 12 22C11.65 16.6 7.4 12.35 2 12C7.4 11.65 11.65 7.4 12 2Z"
        fill={`url(#${gradId})`}
      />
    </svg>
  );
}
