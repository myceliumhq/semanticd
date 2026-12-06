import type { EmbeddingProvider } from "@myceliumhq/embed";
import type { SourceAdapter } from "@myceliumhq/index";
import { beforeEach, expect, it, vi } from "vitest";
import { createEngine } from "./engine.js";

const { sqlite, postgres } = vi.hoisted(() => ({ sqlite: vi.fn(), postgres: vi.fn() }));
vi.mock("@myceliumhq/index", () => ({
  DEFAULT_SEMANTIC_INDEX_CONFIG: {},
  openSemanticIndex: sqlite,
  openPostgresSemanticIndex: postgres,
}));

beforeEach(() => {
  sqlite.mockReset().mockResolvedValue({ available: true, index: {} });
  postgres.mockReset().mockResolvedValue({ available: true, index: {} });
});

it("selects SQLite by default and PostgreSQL when configured", async () => {
  const adapter = {
    name: "test",
    async *listChanged() {},
    async fetchContent() {
      return "";
    },
  } as SourceAdapter<string>;
  const embedding = {} as EmbeddingProvider;
  await createEngine(adapter, embedding, "index.db");
  expect(sqlite).toHaveBeenCalledWith({ embeddingProvider: embedding, dbPath: "index.db" });
  await createEngine(adapter, embedding, "index.db", "postgresql://localhost/index");
  expect(postgres).toHaveBeenCalledWith({
    embeddingProvider: embedding,
    connectionString: "postgresql://localhost/index",
  });
});

it("reports index initialization failures", async () => {
  postgres.mockResolvedValue({ available: false, reason: "connection failed" });
  await expect(
    createEngine(
      {
        name: "test",
        async *listChanged() {},
        async fetchContent() {
          return "";
        },
      } as SourceAdapter<string>,
      {} as EmbeddingProvider,
      "index.db",
      "postgres://db",
    ),
  ).rejects.toThrow("semanticd: index unavailable: connection failed");
});

it("only runs bounded add-only recovery and retries on later passes", async () => {
  const index = {
    startAddOnlyRecovery: vi.fn().mockResolvedValue(undefined),
    recoverAddOnly: vi.fn().mockResolvedValue({ checked: 1, complete: false }),
    drainAddOnly: vi
      .fn()
      .mockResolvedValueOnce({ processed: 0, failed: 1 })
      .mockResolvedValue({ processed: 1, failed: 0 }),
    durableStatus: vi
      .fn()
      .mockResolvedValue({ pending: 1, recovery: { phase: "add-only", cursor: "1" } }),
    getSourceContentHash: vi.fn(),
    searchStrict: vi.fn(),
    sync: vi.fn(),
    reconcile: vi.fn(),
    close: vi.fn(),
  };
  sqlite.mockResolvedValue({ available: true, index });
  const adapter = {
    mode: "add-only" as const,
    resolveQueryId: Number,
    async *listAll() {},
    async getCurrent(_id: number) {
      return undefined;
    },
  };
  const engine = await createEngine(adapter, {} as EmbeddingProvider, "index.db");
  expect((await engine.sync()).failed).toBe(1);
  expect((await engine.sync()).processed).toBe(1);
  expect(await engine.durable?.status()).toMatchObject({ pending: 1 });
  await expect(engine.reconcile()).rejects.toThrow("disabled");
  expect(index.sync).not.toHaveBeenCalled();
  expect(index.reconcile).not.toHaveBeenCalled();
  expect(index.recoverAddOnly).toHaveBeenCalledTimes(2);
  index.recoverAddOnly.mockRejectedValueOnce(new Error("listing failed"));
  await expect(engine.sync()).rejects.toThrow("listing failed");
  expect(index.drainAddOnly).toHaveBeenCalledTimes(3);
  index.drainAddOnly.mockResolvedValueOnce({ processed: 1, failed: 0, feedError: "feed offline" });
  expect(await engine.sync()).toMatchObject({ processed: 1, feedError: "feed offline" });
  index.recoverAddOnly.mockRejectedValueOnce(new Error("scan unavailable"));
  index.drainAddOnly.mockRejectedValueOnce(new Error("drain unavailable"));
  await expect(engine.sync()).rejects.toThrow(/scan unavailable.*drain unavailable/);
  index.recoverAddOnly.mockRejectedValueOnce(new Error("scan unavailable"));
  index.drainAddOnly.mockResolvedValueOnce({ processed: 0, failed: 2 });
  await expect(engine.sync()).rejects.toThrow(/scan unavailable.*2 item/);
});

it("rejects incompatible recovery adapters and indexes", async () => {
  await expect(
    createEngine({} as SourceAdapter<string>, {} as EmbeddingProvider, "index.db"),
  ).rejects.toThrow("explicitly opt");
  const close = vi.fn();
  sqlite.mockResolvedValue({ available: true, index: { close } });
  await expect(
    createEngine(
      {
        mode: "add-only",
        resolveQueryId: Number,
        async *listAll() {},
        async getCurrent() {
          return undefined;
        },
      },
      {} as EmbeddingProvider,
      "index.db",
    ),
  ).rejects.toThrow("durable index prototype");
  expect(close).toHaveBeenCalled();
  sqlite.mockResolvedValue({
    available: true,
    index: {
      close,
      startAddOnlyRecovery() {},
      recoverAddOnly() {},
      drainAddOnly() {},
      durableStatus() {},
      getSourceContentHash() {},
    },
  });
  await expect(
    createEngine(
      {
        mode: "add-only",
        resolveQueryId: Number,
        async *listAll() {},
        async getCurrent() {
          return undefined;
        },
      },
      {} as EmbeddingProvider,
      "index.db",
    ),
  ).rejects.toThrow("durable index prototype");
  expect(close).toHaveBeenCalledTimes(2);
});

it("only returns snippets confirmed by current content, canonical id and indexed hash", async () => {
  const hit = (sourceId: string, snippet = "visible") => ({
    sourceId,
    snippet,
    score: 1,
    startLine: 1,
    endLine: 1,
  });
  const index = {
    startAddOnlyRecovery: vi.fn(),
    recoverAddOnly: vi.fn(),
    drainAddOnly: vi.fn(),
    durableStatus: vi.fn(),
    searchStrict: vi
      .fn()
      .mockResolvedValue([
        hit("1"),
        hit("2"),
        hit("4"),
        hit("05"),
        hit("7"),
        hit("8", "removed secret"),
        hit("9"),
      ]),
    getSourceContentHash: vi.fn(async (id: string) => {
      if (id === "6") throw new Error("database unavailable");
      if (id === "7") return undefined;
      return id === "2" ? "old" : "new";
    }),
  };
  sqlite.mockResolvedValue({ available: true, index });
  const adapter = {
    mode: "add-only" as const,
    resolveQueryId: (id: string) => {
      if (id === "4") throw new Error("invalid");
      return Number(id);
    },
    async *listAll() {},
    async getCurrent(id: number) {
      if (id === 3) throw new Error("404");
      if (id === 9) return undefined;
      return { content: "visible", contentHash: "new", modifiedAt: "now" };
    },
  };
  const engine = await createEngine(adapter, {} as EmbeddingProvider, "index.db");
  expect(await engine.durable?.search?.("query", 10)).toEqual([hit("1")]);
  expect(index.getSourceContentHash).not.toHaveBeenCalledWith("05");
  index.searchStrict.mockResolvedValue([hit("1"), hit("3")]);
  await expect(engine.durable?.search?.("query", 10)).rejects.toThrow(
    "source verification unavailable",
  );
  index.searchStrict.mockResolvedValue([hit("6")]);
  await expect(engine.durable?.search?.("query", 10)).rejects.toThrow(
    "source verification unavailable",
  );
  index.searchStrict.mockRejectedValue(new Error("embedding offline"));
  await expect(engine.durable?.search?.("query", 10)).rejects.toThrow("index search unavailable");
});
