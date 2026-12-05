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
  const adapter = {} as SourceAdapter<string>;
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
    createEngine({} as SourceAdapter<string>, {} as EmbeddingProvider, "index.db", "postgres://db"),
  ).rejects.toThrow("semanticd: index unavailable: connection failed");
});
