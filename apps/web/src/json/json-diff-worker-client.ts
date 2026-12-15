import { compareJsonDocuments, type CompareJsonResult } from "./json-diff";

export const DIFF_TIMEOUT_MS = 2000;

export interface JsonDiffClientOptions {
  ignoreKeyOrder?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  workerFactory?: () => Worker;
}

export interface JsonDiffClient {
  compare: (
    leftJson: string,
    rightJson: string,
    options?: JsonDiffClientOptions,
  ) => Promise<CompareJsonResult>;
  dispose: () => void;
}

interface PendingDiffTask {
  resolve: (result: CompareJsonResult) => void;
  timer: ReturnType<typeof setTimeout>;
  worker: Worker;
}

function createDiffWorker(): Worker {
  return new Worker(new URL("./json-diff.worker.ts", import.meta.url), {
    type: "module",
  });
}

/**
 * Creates an isolated Web Worker client for semantic JSON comparison so
 * multiple split panes can compare independently without cancelling each other.
 */
export function createJsonDiffClient(): JsonDiffClient {
  let activeWorker: Worker | null = null;
  let nextRequestId = 1;
  let pendingTask: PendingDiffTask | null = null;

  const terminateWorker = (worker: Worker | null): void => {
    if (!worker) return;
    try {
      worker.terminate();
    } catch {
      // Ignore termination errors
    }
    if (activeWorker === worker) {
      activeWorker = null;
    }
  };

  const compare = (
    leftJson: string,
    rightJson: string,
    options?: JsonDiffClientOptions,
  ): Promise<CompareJsonResult> => {
    if (options?.signal?.aborted) {
      return Promise.resolve({ ok: false, error: "Comparison cancelled" });
    }

    const create =
      options?.workerFactory ?? (typeof Worker !== "undefined" ? createDiffWorker : null);
    if (!create) {
      return Promise.resolve(
        compareJsonDocuments(leftJson, rightJson, { ignoreKeyOrder: options?.ignoreKeyOrder }),
      );
    }

    if (pendingTask) {
      clearTimeout(pendingTask.timer);
      pendingTask.resolve({ ok: false, error: "Comparison superseded" });
      terminateWorker(pendingTask.worker);
      pendingTask = null;
    }

    const worker = activeWorker ?? create();
    activeWorker = worker;
    const requestId = nextRequestId++;
    const timeoutMs = options?.timeoutMs ?? DIFF_TIMEOUT_MS;

    return new Promise<CompareJsonResult>((resolve) => {
      let settled = false;

      const cleanup = () => {
        options?.signal?.removeEventListener("abort", onAbort);
        worker.onmessage = null;
        worker.onerror = null;
        if (pendingTask?.worker === worker) {
          clearTimeout(pendingTask.timer);
          pendingTask = null;
        }
      };

      const finish = (result: CompareJsonResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onAbort = () => {
        terminateWorker(worker);
        finish({ ok: false, error: "Comparison cancelled" });
      };

      options?.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        terminateWorker(worker);
        finish({
          ok: false,
          error: `JSON comparison timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);

      pendingTask = { resolve: finish, timer, worker };

      worker.onmessage = (event: MessageEvent<{ id: number; result: CompareJsonResult }>) => {
        if (event.data?.id !== requestId) return;
        finish(event.data.result);
      };

      worker.onerror = (event: ErrorEvent) => {
        terminateWorker(worker);
        finish({
          ok: false,
          error: event.message || "Diff worker failed",
        });
      };

      try {
        worker.postMessage({
          id: requestId,
          leftJson,
          rightJson,
          ignoreKeyOrder: options?.ignoreKeyOrder,
        });
      } catch (err) {
        terminateWorker(worker);
        finish({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  };

  const dispose = (): void => {
    if (pendingTask) {
      clearTimeout(pendingTask.timer);
      pendingTask.resolve({ ok: false, error: "Comparison cancelled" });
      pendingTask = null;
    }
    terminateWorker(activeWorker);
  };

  return { compare, dispose };
}

const defaultDiffClient = createJsonDiffClient();

/**
 * Offloads JSON comparison to a dedicated Web Worker with cancellation and
 * timeout watchdog. Falls back synchronously when `Worker` is unavailable (jsdom).
 */
export function compareJsonDocumentsAsync(
  leftJson: string,
  rightJson: string,
  options?: JsonDiffClientOptions,
): Promise<CompareJsonResult> {
  return defaultDiffClient.compare(leftJson, rightJson, options);
}
