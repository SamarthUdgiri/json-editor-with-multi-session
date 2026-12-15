import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle } from "lucide-react";

export interface ErrorBoundaryProps {
  children: ReactNode;
  fallbackTitle?: string;
  onReset?: () => void;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

/**
 * React ErrorBoundary isolating unexpected render/parse errors to a Pane or app shell
 * instead of unmounting the entire workbench.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    errorMessage: "",
  };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("ErrorBoundary caught error:", error, info.componentStack);
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, errorMessage: "" });
    this.props.onReset?.();
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          className="flex h-full w-full items-center justify-center p-6 text-xs text-[var(--text-primary)]"
        >
          <div className="max-w-md rounded-lg border border-red-500/40 bg-red-500/10 p-5">
            <div className="mb-2 flex items-center gap-2 text-sm font-semibold text-red-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{this.props.fallbackTitle ?? "Something went wrong"}</span>
            </div>
            <p className="leading-relaxed text-[var(--text-secondary)]">
              {this.state.errorMessage || "An unexpected rendering error occurred."}
            </p>
            <button
              type="button"
              onClick={this.handleReset}
              className="mt-4 inline-flex rounded bg-[var(--accent-primary)] px-3 py-1.5 font-semibold text-slate-950 hover:bg-[var(--accent-primary-hover)]"
            >
              Try Again
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
