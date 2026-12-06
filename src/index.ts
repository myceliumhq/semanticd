import { createEmbeddingProvider } from "@myceliumhq/embed";
import type { SourceAdapter } from "@myceliumhq/index";
import { loadSemanticdConfig, type SemanticdConfig } from "./config.js";
import { type AddOnlyAdapter, createEngine } from "./engine.js";
import { createSemanticdServer, type SyncState } from "./server.js";

// The client side: every host that wants to query a deployed semanticd
// sidecar over HTTP (rather than run one itself) uses this instead of
// reimplementing the three-endpoint fetch() calls per host.
export { createSemanticdClient, type SemanticdClient, type SemanticdHealth } from "./client.js";
export type { SemanticdConfig } from "./config.js";
export { loadSemanticdConfig } from "./config.js";
export type { AddOnlyAdapter, Engine, SyncLogger, SyncSummary } from "./engine.js";
export { createEngine } from "./engine.js";
export { createSemanticdServer, type SyncState } from "./server.js";

export const ADD_ONLY_RECOVERY_API = 1;

export type RunSemanticdOptions = {
  config?: SemanticdConfig;
  // On by default -- a sidecar gets SIGTERM routinely (every container
  // redeploy/rescale), not exceptionally, and every real caller wants the
  // same graceful-shutdown behavior (stop the sync timer, stop accepting
  // new HTTP connections, let in-flight ones finish, close the index file)
  // rather than reimplementing it per package. Set false only if the
  // embedding process already owns SIGTERM/SIGINT itself and will call the
  // returned handle's close() on its own.
  handleSignals?: boolean;
};

export type SemanticdHandle = { close: () => Promise<void> };

// The whole sidecar (embedding provider, index, periodic sync, HTTP
// server) wired to a caller-supplied adapter -- real TypeScript, checked
// at compile time by whichever package owns the adapter (tri, ppl, ...),
// not a module specifier/export name resolved by a runtime import().
export async function runSemanticd<TId extends string | number>(
  adapter: SourceAdapter<TId> | AddOnlyAdapter<TId>,
  options: RunSemanticdOptions = {},
): Promise<SemanticdHandle> {
  const config = options.config ?? loadSemanticdConfig();
  const handleSignals = options.handleSignals ?? true;

  const embeddingProvider = createEmbeddingProvider(config.embedding);
  const engine = await createEngine(
    adapter,
    embeddingProvider,
    config.indexPath,
    config.postgresUrl,
  );

  const syncState: SyncState = { running: false };
  let activeSync: Promise<void> | undefined;
  let followUp = false;
  let stopping = false;
  const runSync = (): Promise<void> => {
    if (activeSync || stopping) return activeSync ?? Promise.resolve();
    activeSync = Promise.resolve().then(async () => {
      syncState.running = true;
      try {
        while (true) {
          try {
            const summary = await engine.sync({
              warn: (msg) => console.warn(`[semanticd] ${msg}`),
              info: (msg) => console.log(`[semanticd] ${msg}`),
            });
            syncState.lastSyncAt = new Date().toISOString();
            syncState.lastSync = summary;
            syncState.lastError =
              summary.feedError !== undefined
                ? `sync feed failed: ${summary.feedError}`
                : summary.failed
                  ? `sync failed for ${summary.failed} item(s)`
                  : undefined;
            console.log(
              `[semanticd] sync pass finished (processed=${summary.processed}, skipped=${summary.skipped}, failed=${summary.failed}${summary.feedError !== undefined ? ", feed error" : ""})`,
            );
          } catch (error) {
            syncState.lastError = error instanceof Error ? error.message : String(error);
            console.warn(`[semanticd] sync failed: ${syncState.lastError}`);
          }
          if (!followUp) break;
          followUp = false;
        }
      } finally {
        syncState.running = false;
        activeSync = undefined;
      }
    });
    return activeSync;
  };
  const requestSync = (): Promise<void> | undefined => {
    if (stopping) return undefined;
    if (activeSync) followUp = true;
    return runSync();
  };

  let activeReconcile: Promise<void> | undefined;
  const runReconcile = (): Promise<void> => {
    if (activeReconcile || stopping) return activeReconcile ?? Promise.resolve();
    activeReconcile = Promise.resolve()
      .then(async () => {
        try {
          const result = await engine.reconcile();
          if (!result.supported) return; // adapter has no listAllIds -- nothing to do
          syncState.lastReconcileAt = new Date().toISOString();
          syncState.lastReconcileDeleted = result.deleted;
          console.log(
            `[semanticd] reconcile complete (checked=${result.checked}, deleted=${result.deleted})`,
          );
        } catch (error) {
          console.warn(
            `[semanticd] reconcile failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })
      .finally(() => {
        activeReconcile = undefined;
      });
    return activeReconcile;
  };

  const server = createSemanticdServer(engine, syncState, requestSync);
  try {
    await server.listen(config.port);
  } catch (error) {
    await engine.index.close();
    throw error;
  }
  console.log(`semanticd listening on :${config.port}`);

  // Kick off an initial pass in the background rather than blocking server
  // startup on a full backfill -- /health reports sync progress meanwhile.
  void runSync();
  const interval = setInterval(() => void runSync(), config.syncIntervalMs);
  interval.unref?.();

  // Reconcile is a full sweep of live ids, unlike sync's bounded watermark
  // page, so it runs on its own, coarser interval (see config.ts). Not run
  // on startup alongside the initial sync -- that first backfill pass can
  // itself take a while, and reconcile's deletion sweep isn't time-critical
  // the way getting first content indexed is.
  const reconcileInterval = engine.durable
    ? undefined
    : setInterval(() => void runReconcile(), config.reconcileIntervalMs);
  reconcileInterval?.unref?.();

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closing) return closing;
    stopping = true;
    clearInterval(interval);
    clearInterval(reconcileInterval);
    closing = (async () => {
      try {
        await server.close();
      } catch (error) {
        console.warn(
          `[semanticd] error closing server: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await activeSync;
      await activeReconcile;
      await engine.index.close();
    })();
    return closing;
  };

  if (handleSignals) {
    const shutdown = (signal: string) => {
      console.log(`[semanticd] ${signal} received, shutting down`);
      void close().then(() => process.exit(0));
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  }

  return { close };
}
