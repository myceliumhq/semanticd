import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, it, vi } from "vitest";
import type { Engine } from "./engine.js";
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
    const handler = capture.handler as (req: IncomingMessage, res: ServerResponse) => void;
    handler({ method: "GET", url: "/health" } as IncomingMessage, res);
  });
  expect(response.status).toBe(fails ? 500 : 200);
  expect(JSON.parse(response.body)).toMatchObject(
    fails ? { error: "unavailable" } : { sourceCount: 3 },
  );
});
