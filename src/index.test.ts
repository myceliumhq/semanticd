import { afterEach, expect, it, vi } from "vitest";
import { ADD_ONLY_RECOVERY_API, runSemanticd } from "./index.js";

const { engine, server, capture } = vi.hoisted(() => ({
  engine: {
    sync: vi.fn(),
    reconcile: vi.fn(),
    durable: { status: vi.fn() },
    index: { close: vi.fn() },
  },
  server: { listen: vi.fn(), close: vi.fn() },
  capture: {
    request: undefined as undefined | (() => Promise<void> | undefined),
    state: undefined as undefined | import("./server.js").SyncState,
  },
}));
vi.mock("@myceliumhq/embed", () => ({ createEmbeddingProvider: () => ({}) }));
vi.mock("./engine.js", () => ({ createEngine: async () => engine }));
vi.mock("./server.js", () => ({
  createSemanticdServer: (
    _engine: unknown,
    state: typeof capture.state,
    request: typeof capture.request,
  ) => {
    capture.state = state;
    capture.request = request;
    return server;
  },
}));

afterEach(() => vi.useRealTimers());

it("exports the add-only integration capability marker", () => {
  const marker: 1 = ADD_ONLY_RECOVERY_API;
  expect(marker).toBe(1);
});

it("schedules bounded add-only passes and never schedules reconciliation", async () => {
  vi.useFakeTimers();
  engine.sync.mockReset().mockResolvedValue({ processed: 0, skipped: 0, failed: 1 });
  engine.reconcile.mockReset();
  const handle = await runSemanticd(
    {
      mode: "add-only",
      resolveQueryId: Number,
      async *listAll() {},
      async getCurrent() {
        return undefined;
      },
    },
    {
      handleSignals: false,
      config: {
        port: 4499,
        indexPath: "index.db",
        syncIntervalMs: 100,
        reconcileIntervalMs: 100,
        embedding: {},
      } as never,
    },
  );
  await vi.advanceTimersByTimeAsync(200);
  expect(engine.sync).toHaveBeenCalledTimes(3);
  expect(engine.reconcile).not.toHaveBeenCalled();
  await handle.close();
  await vi.advanceTimersByTimeAsync(200);
  expect(engine.sync).toHaveBeenCalledTimes(3);
});

it("queues a recovery requested during a blocked pass and reports failed retries", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  engine.sync
    .mockReset()
    .mockImplementationOnce(async () => {
      await blocked;
      return { processed: 0, skipped: 0, failed: 1 };
    })
    .mockResolvedValue({ processed: 1, skipped: 0, failed: 0 });
  const handle = await runSemanticd(
    {
      mode: "add-only",
      resolveQueryId: Number,
      async *listAll() {},
      async getCurrent() {
        return undefined;
      },
    },
    {
      handleSignals: false,
      config: {
        port: 4499,
        indexPath: "x",
        syncIntervalMs: 100000,
        reconcileIntervalMs: 100000,
        embedding: {},
      } as never,
    },
  );
  await Promise.resolve();
  const requested = capture.request!();
  capture.request!();
  expect(engine.sync).toHaveBeenCalledTimes(1);
  release();
  await requested;
  expect(engine.sync).toHaveBeenCalledTimes(2);
  expect(capture.state?.lastSync).toEqual({ processed: 1, skipped: 0, failed: 0 });
  await handle.close();
});

it("reports failed retries in health state", async () => {
  engine.sync.mockReset().mockResolvedValue({ processed: 0, skipped: 0, failed: 2 });
  const handle = await runSemanticd(
    {
      mode: "add-only",
      resolveQueryId: Number,
      async *listAll() {},
      async getCurrent() {
        return undefined;
      },
    },
    {
      handleSignals: false,
      config: {
        port: 4499,
        indexPath: "x",
        syncIntervalMs: 100000,
        reconcileIntervalMs: 100000,
        embedding: {},
      } as never,
    },
  );
  await vi.waitFor(() => expect(capture.state?.lastSync?.failed).toBe(2));
  expect(capture.state?.lastError).toContain("2");
  await handle.close();
});

it("keeps feed errors visible even when a batch drained successfully", async () => {
  engine.sync
    .mockReset()
    .mockResolvedValue({ processed: 1, skipped: 0, failed: 0, feedError: "feed offline" });
  const handle = await runSemanticd(
    {
      mode: "add-only",
      resolveQueryId: Number,
      async *listAll() {},
      async getCurrent() {
        return undefined;
      },
    },
    {
      handleSignals: false,
      config: {
        port: 4499,
        indexPath: "x",
        syncIntervalMs: 100000,
        reconcileIntervalMs: 100000,
        embedding: {},
      } as never,
    },
  );
  await vi.waitFor(() => expect(capture.state?.lastSync?.feedError).toBe("feed offline"));
  expect(capture.state?.lastError).toContain("feed offline");
  await handle.close();
});

it("keeps previous completed pass counts and reports a later scan error", async () => {
  engine.sync
    .mockReset()
    .mockResolvedValueOnce({ processed: 3, skipped: 0, failed: 0 })
    .mockRejectedValueOnce(new Error("enumeration unavailable"));
  const handle = await runSemanticd(
    {
      mode: "add-only",
      resolveQueryId: Number,
      async *listAll() {},
      async getCurrent() {
        return undefined;
      },
    },
    {
      handleSignals: false,
      config: {
        port: 4499,
        indexPath: "x",
        syncIntervalMs: 100000,
        reconcileIntervalMs: 100000,
        embedding: {},
      } as never,
    },
  );
  await vi.waitFor(() => expect(capture.state?.lastSync?.processed).toBe(3));
  const previous = capture.state?.lastSyncAt;
  await capture.request!();
  expect(capture.state?.lastError).toBe("enumeration unavailable");
  expect(capture.state?.lastSync).toEqual({ processed: 3, skipped: 0, failed: 0 });
  expect(capture.state?.lastSyncAt).toBe(previous);
  await handle.close();
});

it("waits for in-flight sync before closing the index", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  engine.index.close.mockReset();
  engine.sync.mockReset().mockImplementation(async () => {
    await blocked;
    return { processed: 0, skipped: 0, failed: 0 };
  });
  const handle = await runSemanticd(
    {
      mode: "add-only",
      resolveQueryId: Number,
      async *listAll() {},
      async getCurrent() {
        return undefined;
      },
    },
    {
      handleSignals: false,
      config: {
        port: 4499,
        indexPath: "x",
        syncIntervalMs: 100000,
        reconcileIntervalMs: 100000,
        embedding: {},
      } as never,
    },
  );
  await Promise.resolve();
  const closing = handle.close();
  expect(capture.request!()).toBeUndefined();
  expect(handle.close()).toBe(closing);
  await Promise.resolve();
  expect(engine.index.close).not.toHaveBeenCalled();
  release();
  await closing;
  expect(engine.index.close).toHaveBeenCalledTimes(1);
});

it("closes the index without starting timers or sync on bind failure", async () => {
  vi.useFakeTimers();
  engine.sync.mockReset();
  engine.index.close.mockReset();
  server.listen.mockRejectedValueOnce(new Error("EADDRINUSE"));
  await expect(
    runSemanticd(
      {
        mode: "add-only",
        resolveQueryId: Number,
        async *listAll() {},
        async getCurrent() {
          return undefined;
        },
      },
      {
        handleSignals: false,
        config: {
          port: 4499,
          indexPath: "x",
          syncIntervalMs: 100,
          reconcileIntervalMs: 100,
          embedding: {},
        } as never,
      },
    ),
  ).rejects.toThrow("EADDRINUSE");
  await vi.advanceTimersByTimeAsync(500);
  expect(engine.index.close).toHaveBeenCalledTimes(1);
  expect(engine.sync).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
