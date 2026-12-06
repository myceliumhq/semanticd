import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import type { Engine } from "./engine.js";
import { VerificationUnavailableError } from "./engine.js";
import { createSemanticdServer } from "./server.js";

const { capture } = vi.hoisted(() => ({ capture: { handler: undefined as unknown } }));
vi.mock("node:http", () => ({
  createServer: (handler: unknown) => {
    capture.handler = handler;
    return {};
  },
}));

it.each([false, true])("responds to health with async index count (error: %s)", async (fails) => {
  const sourceCount = fails
    ? vi.fn().mockRejectedValue(new Error("unavailable"))
    : vi.fn().mockResolvedValue(3);
  createSemanticdServer(
    { index: { sourceCount } } as unknown as Engine,
    {
      running: false,
      lastSync: { processed: 1, skipped: 0, failed: 2, feedError: "feed offline" },
      lastError: "sync feed failed: feed offline",
    },
    async () => {},
  );
  const response = await new Promise<{ status: number; body: string }>((resolve) => {
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (body: string) => resolve({ status, body }),
    } as unknown as ServerResponse;
    const handler = capture.handler as (req: IncomingMessage, res: ServerResponse) => void;
    handler({ method: "GET", url: "/health" } as IncomingMessage, res);
  });
  expect(response.status).toBe(fails ? 500 : 200);
  expect(JSON.parse(response.body)).toMatchObject(
    fails
      ? { error: "unavailable" }
      : {
          sourceCount: 3,
          lastSync: { failed: 2, feedError: "feed offline" },
          lastError: "sync feed failed: feed offline",
        },
  );
});

it("returns 503 without hits when verification fails", async () => {
  createSemanticdServer(
    {
      durable: {
        search: async () => {
          throw new VerificationUnavailableError();
        },
      },
    } as unknown as Engine,
    { running: false },
    async () => {},
  );
  const response = await new Promise<{ status: number; body: string }>((resolve) => {
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (body: string) => resolve({ status, body }),
    } as unknown as ServerResponse;
    (capture.handler as (req: IncomingMessage, res: ServerResponse) => void)(
      { method: "GET", url: "/query?q=secret" } as IncomingMessage,
      res,
    );
  });
  expect(response.status).toBe(503);
  expect(JSON.parse(response.body)).toEqual({
    error: "semanticd: source verification unavailable",
  });
});

it("does not accept recovery when shutdown has started", async () => {
  createSemanticdServer({ durable: {} } as unknown as Engine, { running: false }, () => undefined);
  const response = await new Promise<{ status: number; body: string }>((resolve) => {
    let status = 0;
    const res = {
      writeHead: (code: number) => {
        status = code;
      },
      end: (body: string) => resolve({ status, body }),
    } as unknown as ServerResponse;
    (capture.handler as (req: IncomingMessage, res: ServerResponse) => void)(
      { method: "POST", url: "/recover" } as IncomingMessage,
      res,
    );
  });
  expect(response.status).toBe(503);
  expect(JSON.parse(response.body)).toEqual({ error: "semanticd is shutting down" });
});

it("fails closed for add-only search and reports pending work", async () => {
  const search = vi.fn();
  createSemanticdServer(
    {
      index: { sourceCount: () => 1, search },
      durable: { status: async () => ({ pending: 2, recovery: null }) },
    } as unknown as Engine,
    { running: false },
    async () => {},
  );
  const request = (url: string) =>
    new Promise<{ status: number; body: string }>((resolve) => {
      let status = 0;
      const res = {
        writeHead: (code: number) => {
          status = code;
        },
        end: (body: string) => resolve({ status, body }),
      } as unknown as ServerResponse;
      (capture.handler as (req: IncomingMessage, res: ServerResponse) => void)(
        { method: "GET", url } as IncomingMessage,
        res,
      );
    });
  expect((await request("/query?q=secret")).status).toBe(503);
  expect(search).not.toHaveBeenCalled();
  expect(JSON.parse((await request("/health")).body).durable).toEqual({
    pending: 2,
    recovery: null,
  });
});
