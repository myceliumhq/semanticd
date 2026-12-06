import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createEngine } from "./engine.js";
import { createSemanticdServer } from "./server.js";

it("persists failed work across a restart and retries it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "semanticd-recovery-"));
  const file = join(dir, "index.db");
  let queryFails = false;
  const embedding = {
    id: "fake",
    model: "fake",
    dimensions: 4,
    async embedQuery() {
      if (queryFails) throw new Error("embedding offline");
      return [1, 0, 0, 0];
    },
    async embedBatch(texts: string[]) {
      return texts.map(() => [1, 0, 0, 0]);
    },
  };
  let fails = true;
  let content = "hello";
  const adapter = {
    mode: "add-only" as const,
    resolveQueryId: Number,
    async *listAll(cursor: string | undefined) {
      if (!cursor) yield { cursor: "1", id: 1 };
    },
    async getCurrent() {
      if (fails) throw new Error("inaccessible");
      return { content, contentHash: content, modifiedAt: "2026-01-01" };
    },
  };
  try {
    const first = await createEngine(adapter, embedding, file);
    expect((await first.sync()).failed).toBe(1);
    expect((await first.durable?.status())?.pending).toBe(1);
    await first.index.close();
    fails = false;
    const second = await createEngine(adapter, embedding, file);
    expect((await second.durable?.status())?.pending).toBe(1);
    expect((await second.sync()).processed).toBe(1);
    expect((await second.durable?.status())?.pending).toBe(0);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) =>
      probe.close((err) => (err ? reject(err) : resolve())),
    );
    const server = createSemanticdServer(second, { running: false }, async () => {});
    await server.listen(port);
    try {
      const query = async () =>
        (await fetch(`http://127.0.0.1:${port}/query?q=hello`)).json() as Promise<{
          matches: unknown[];
        }>;
      expect((await query()).matches).toMatchObject([{ sourceId: "1", snippet: "hello" }]);
      queryFails = true;
      const searchError = await fetch(`http://127.0.0.1:${port}/query?q=hello`);
      expect(searchError.status).toBe(503);
      expect(await searchError.json()).toEqual({ error: "semanticd: index search unavailable" });
      queryFails = false;
      content = "changed";
      expect((await query()).matches).toEqual([]);
      fails = true;
      const unavailable = await fetch(`http://127.0.0.1:${port}/query?q=hello`);
      expect(unavailable.status).toBe(503);
      expect(await unavailable.text()).not.toContain("hello");
    } finally {
      await server.close();
    }
    await second.index.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
