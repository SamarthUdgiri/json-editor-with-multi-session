import { validateWithJsonSchema, type SchemaValidationResult } from "./json-schema";

export const SCHEMA_VALIDATION_TIMEOUT_MS = 500;

export interface SchemaValidationClientOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  workerFactory?: () => Worker;
}

export interface SchemaValidationClient {
  validate: (
    sourceJson: string,
    schemaJson: string,
    options?: SchemaValidationClientOptions,
  ) => Promise<SchemaValidationResult>;
  dispose: () => void;
}

interface PendingSchemaTask {
  resolve: (result: SchemaValidationResult) => void;
  timer: ReturnType<typeof setTimeout>;
  worker: Worker;
}

function createSchemaWorker(): Worker {
  return new Worker(new URL("./json-schema.worker.ts", import.meta.url), {
    type: "module",
  });
}

/**
 * Creates an isolated Web Worker client for JSON Schema validation so multiple
 * split panes can validate concurrently without cancelling each other.
 */
export function createSchemaValidationClient(): SchemaValidationClient {
  let activeWorker: Worker | null = null;
  let nextRequestId = 1;
  let pendingTask: PendingSchemaTask | null = null;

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

  const validate = (
    sourceJson: string,
    schemaJson: string,
    options?: SchemaValidationClientOptions,
  ): Promise<SchemaValidationResult> => {
    if (options?.signal?.aborted) {
      return Promise.resolve({ ok: false, error: "Schema validation cancelled" });
    }

    const create =
      options?.workerFactory ?? (typeof Worker !== "undefined" ? createSchemaWorker : null);
    if (!create) {
      return Promise.resolve(validateWithJsonSchema(sourceJson, schemaJson));
    }

    // Cancel any stale in-flight validation on this client instance by terminating busy worker
    if (pendingTask) {
      clearTimeout(pendingTask.timer);
      pendingTask.resolve({ ok: false, error: "Schema validation superseded" });
      terminateWorker(pendingTask.worker);
      pendingTask = null;
    }

    const worker = activeWorker ?? create();
    activeWorker = worker;
    const requestId = nextRequestId++;
    const timeoutMs = options?.timeoutMs ?? SCHEMA_VALIDATION_TIMEOUT_MS;

    return new Promise<SchemaValidationResult>((resolve) => {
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

      const finish = (result: SchemaValidationResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onAbort = () => {
        terminateWorker(worker);
        finish({ ok: false, error: "Schema validation cancelled" });
      };

      options?.signal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => {
        terminateWorker(worker);
        finish({
          ok: false,
          error: `Schema validation timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);

      pendingTask = { resolve: finish, timer, worker };

      worker.onmessage = (event: MessageEvent<{ id: number; result: SchemaValidationResult }>) => {
        if (event.data?.id !== requestId) return;
        finish(event.data.result);
      };

      worker.onerror = (event: ErrorEvent) => {
        terminateWorker(worker);
        finish({
          ok: false,
          error: event.message || "Schema validation worker failed",
        });
      };

      try {
        worker.postMessage({ id: requestId, sourceJson, schemaJson });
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
      pendingTask.resolve({ ok: false, error: "Schema validation cancelled" });
      pendingTask = null;
    }
    terminateWorker(activeWorker);
  };

  return { validate, dispose };
}

const defaultSchemaClient = createSchemaValidationClient();

/**
 * Offloads JSON Schema validation to a dedicated Web Worker with a 500 ms
 * watchdog timeout that terminates hung Workers (e.g. adversarial backtracking).
 * Falls back to synchronous validation in environments without `Worker` (jsdom).
 */
export function validateWithJsonSchemaAsync(
  sourceJson: string,
  schemaJson: string,
  options?: SchemaValidationClientOptions,
): Promise<SchemaValidationResult> {
  return defaultSchemaClient.validate(sourceJson, schemaJson, options);
}
