import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runSemanticd } from "./index.js";

vi.mock("@myceliumhq/embed", () => ({
  createEmbeddingProvider: () => ({
    id: "fake",
    model: "fake",
    dimensions: 4,
    embedQuery: async () => [1, 0, 0, 0],
    embedBatch: async (texts: string[]) => texts.map(() => [1, 0, 0, 0]),
  }),
}));

it("finishes an accepted follow-up during shutdown after enumeration was blocked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "semanticd-schedule-"));
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) =>
    probe.close((err) => (err ? reject(err) : resolve())),
  );
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let enumerations = 0;
  const adapter = {
    mode: "add-only" as const,
    resolveQueryId: Number,
    async *listAll() {
      enumerations++;
      if (enumerations === 1) await blocked;
      yield { cursor: "1", id: 1 };
    },
    async getCurrent() {
      return { content: "hello", contentHash: "hash", modifiedAt: "2026-01-01" };
    },
  };
  let handle: Awaited<ReturnType<typeof runSemanticd>> | undefined;
  try {
    handle = await runSemanticd(adapter, {
      handleSignals: false,
      config: {
        port,
        indexPath: join(dir, "index.db"),
        syncIntervalMs: 100000,
        reconcileIntervalMs: 100000,
        embedding: {},
      } as never,
    });
    await vi.waitFor(() => expect(enumerations).toBe(1));
    expect((await fetch(`http://127.0.0.1:${port}/recover`, { method: "POST" })).status).toBe(202);
    const closing = handle.close();
    release();
    await closing;
    expect(enumerations).toBe(2);
  } finally {
    release();
    await handle?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
