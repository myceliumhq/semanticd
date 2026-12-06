import type { EmbeddingProvider } from "@myceliumhq/embed";
import {
  DEFAULT_SEMANTIC_INDEX_CONFIG,
  openPostgresSemanticIndex,
  openSemanticIndex,
  type PostgresSemanticIndex,
  type ReconcileSummary,
  type SemanticIndex,
  type SemanticMatch,
  type SourceAdapter,
} from "@myceliumhq/index";

export type SyncSummary = {
  processed: number;
  skipped: number;
  failed: number;
  feedError?: string;
};
export type SyncLogger = { warn: (message: string) => void; info?: (message: string) => void };

export class VerificationUnavailableError extends Error {
  constructor(message = "semanticd: source verification unavailable") {
    super(message);
  }
}

export type AddOnlyAdapter<TId extends string | number = string | number> = {
  mode: "add-only";
  listAll: (cursor: string | undefined) => AsyncIterable<{ cursor: string; id: TId }>;
  getCurrent: (
    id: TId,
  ) => Promise<{ content: string; contentHash: string; modifiedAt: string } | undefined>;
  resolveQueryId: (sourceId: string) => TId;
};

type DurableIndex<TId extends string | number> = {
  startAddOnlyRecovery: () => Promise<void>;
  recoverAddOnly: (adapter: AddOnlyAdapter<TId>) => Promise<{ checked: number; complete: boolean }>;
  drainAddOnly: (
    adapter: AddOnlyAdapter<TId>,
    logger?: SyncLogger,
  ) => Promise<{ processed: number; failed: number; feedError?: string }>;
  durableStatus: () => Promise<{
    pending: number;
    recovery: { phase: string; cursor: string | null } | null;
  }>;
  getSourceContentHash: (sourceId: string) => string | undefined | Promise<string | undefined>;
  searchStrict: (query: string, limit: number) => Promise<SemanticMatch[]>;
};

export type Engine = {
  index: SemanticIndex | PostgresSemanticIndex;
  sync: (logger?: SyncLogger) => Promise<SyncSummary>;
  // Deletion backstop -- diffs the adapter's full live id set against what's
  // stored and purges the difference. Resolves `{ supported: false, ... }`
  // rather than throwing when the adapter has no listAllIds, so a caller can
  // schedule this unconditionally without checking adapter capabilities
  // itself.
  reconcile: () => Promise<ReconcileSummary>;
  durable?: {
    status: DurableIndex<string>["durableStatus"];
    search?: (query: string, limit: number) => Promise<SemanticMatch[]>;
  };
};

// Wires a caller-supplied adapter (any source) to an open index --
// entirely generic, no knowledge of what the adapter's TId or content
// actually represents.
export async function createEngine<TId extends string | number>(
  adapter: SourceAdapter<TId> | AddOnlyAdapter<TId>,
  embeddingProvider: EmbeddingProvider,
  indexPath: string,
  postgresUrl?: string,
): Promise<Engine> {
  if (
    !("mode" in adapter && adapter.mode === "add-only") &&
    (typeof (adapter as SourceAdapter<TId>).listChanged !== "function" ||
      typeof (adapter as SourceAdapter<TId>).fetchContent !== "function")
  ) {
    throw new Error(
      "semanticd: adapter must explicitly opt into add-only recovery or implement legacy sync",
    );
  }
  const config = { embeddingProvider, ...DEFAULT_SEMANTIC_INDEX_CONFIG };
  const opened = postgresUrl
    ? await openPostgresSemanticIndex({ ...config, connectionString: postgresUrl })
    : await openSemanticIndex({ ...config, dbPath: indexPath });
  if (!opened.available) {
    throw new Error(`semanticd: index unavailable: ${opened.reason}`);
  }
  if ("mode" in adapter && adapter.mode === "add-only") {
    const index = opened.index as typeof opened.index & Partial<DurableIndex<TId>>;
    if (
      typeof index.startAddOnlyRecovery !== "function" ||
      typeof index.recoverAddOnly !== "function" ||
      typeof index.drainAddOnly !== "function" ||
      typeof index.durableStatus !== "function" ||
      typeof index.getSourceContentHash !== "function" ||
      typeof index.searchStrict !== "function" ||
      typeof adapter.listAll !== "function" ||
      typeof adapter.getCurrent !== "function" ||
      typeof adapter.resolveQueryId !== "function"
    ) {
      await opened.index.close();
      throw new Error(
        "semanticd: add-only recovery requires a compatible adapter and durable index prototype",
      );
    }
    const durable = index as typeof opened.index & DurableIndex<TId>;
    return {
      index: opened.index,
      sync: async (logger) => {
        try {
          await durable.startAddOnlyRecovery();
          await durable.recoverAddOnly(adapter);
        } catch (error) {
          let drain: Awaited<ReturnType<typeof durable.drainAddOnly>>;
          try {
            drain = await durable.drainAddOnly(adapter, logger);
          } catch (drainError) {
            throw new AggregateError(
              [error, drainError],
              `scan failed: ${String(error)}; drain failed: ${String(drainError)}`,
            );
          }
          if (drain.failed || drain.feedError !== undefined) {
            throw new Error(
              `scan failed: ${String(error)}; drain failed for ${drain.failed} item(s)${drain.feedError !== undefined ? `; feed error: ${drain.feedError}` : ""}`,
            );
          }
          throw error;
        }
        const result = await durable.drainAddOnly(adapter, logger);
        return {
          processed: result.processed,
          skipped: 0,
          failed: result.failed,
          ...(result.feedError !== undefined ? { feedError: result.feedError } : {}),
        };
      },
      reconcile: async () => {
        throw new Error("semanticd: reconcile disabled for add-only sources");
      },
      durable: {
        status: () => durable.durableStatus(),
        search: async (query, limit) => {
          let matches: SemanticMatch[];
          try {
            matches = await durable.searchStrict(query, limit);
          } catch {
            throw new VerificationUnavailableError("semanticd: index search unavailable");
          }
          const verified: SemanticMatch[] = [];
          for (const match of matches) {
            let id: TId;
            try {
              id = adapter.resolveQueryId(match.sourceId);
            } catch {
              continue;
            }
            if (
              (typeof id !== "string" && typeof id !== "number") ||
              (typeof id === "number" && !Number.isSafeInteger(id)) ||
              String(id) !== match.sourceId
            )
              continue;
            let current: Awaited<ReturnType<typeof adapter.getCurrent>>;
            let hash: string | undefined;
            try {
              current = await adapter.getCurrent(id);
              if (!current) continue;
              hash = await durable.getSourceContentHash(match.sourceId);
            } catch {
              throw new VerificationUnavailableError();
            }
            if (
              typeof current.content !== "string" ||
              typeof current.contentHash !== "string" ||
              !current.contentHash
            )
              throw new VerificationUnavailableError();
            if (typeof hash !== "string" || hash !== current.contentHash) continue;
            if (
              !Number.isSafeInteger(match.startLine) ||
              !Number.isSafeInteger(match.endLine) ||
              match.startLine < 1 ||
              match.endLine < match.startLine ||
              typeof match.snippet !== "string"
            )
              continue;
            const lines = current.content.split("\n");
            if (
              match.endLine > lines.length ||
              lines.slice(match.startLine - 1, match.endLine).join("\n") !== match.snippet
            )
              continue;
            verified.push(match);
          }
          return verified;
        },
      },
    };
  }
  const legacy = adapter as SourceAdapter<TId>;
  return {
    index: opened.index,
    sync: (logger) =>
      opened.index.sync(legacy, logger).then((s) => ({
        processed: s.processed,
        skipped: s.skippedUnchanged,
        failed: s.failed,
      })),
    reconcile: () => opened.index.reconcile(legacy),
  };
}
