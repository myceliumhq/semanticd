# semanticd

[![CI](https://github.com/myceliumhq/semanticd/actions/workflows/ci.yml/badge.svg)](https://github.com/myceliumhq/semanticd/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A library for running a semantic search sidecar over any source that ships a
[`SourceAdapter`](https://github.com/myceliumhq/toolkit/tree/main/packages/index) --
`semanticd` itself has no knowledge of any particular source (not Trilium, not paperless-ngx, not
anything else). It has no executable of its own: the package that owns an adapter (e.g.
`@myceliumhq/tri`, `@myceliumhq/ppl`) imports `runSemanticd()`, passes its own adapter in
directly, and ships its own thin binary and container image (`tri-semanticd`, `ppl-semanticd`) --
the adapter is wired in as real, compile-time-checked TypeScript, not resolved by a runtime
module specifier.

One sidecar process wraps exactly one source -- run it next to the service it indexes (a Trilium
instance, a paperless-ngx instance, ...), each with its own port and index file, rather than one
central process that has to know about every source type.

## Use

```ts
import { runSemanticd } from "@myceliumhq/semanticd";
import { createAdapter } from "./my-source-adapter.js";

const handle = await runSemanticd(createAdapter());
// handle.close() stops the sync timer, stops accepting new HTTP connections
// (letting in-flight ones finish), and closes the index file. Wired to
// SIGTERM/SIGINT automatically -- pass { handleSignals: false } to opt out
// and call close() yourself instead.
```

`runSemanticd`'s config (port, index path, sync interval, embedding provider) is read from env
vars by default (`loadSemanticdConfig()`, exported separately if you want to inspect or override
it before calling `runSemanticd`) -- see [`.env.example`](./.env.example) for the full list.

## Bring your own source

Any package can be a source -- it just needs a factory returning a `SourceAdapter`:

```ts
import type { SourceAdapter } from "@myceliumhq/index";

export function createAdapter(): SourceAdapter<string | number> {
  // Read your own connection config from env vars/files here -- semanticd
  // never sees it, only the adapter this function returns.
  return {
    name: "my-source",
    async *listChanged(since) {
      // yield { id, contentHash, modifiedAt } for everything changed since `since`
    },
    async fetchContent(id) {
      // return the full text content for `id`
    },
  };
}
```

Then build a thin binary around it with `runSemanticd(createAdapter())`, the same way
`@myceliumhq/tri` and `@myceliumhq/ppl` each do.

## Querying a deployed sidecar

Anything that wants to *query* a running sidecar (rather than run one itself) uses
`createSemanticdClient` instead of hand-rolling the fetch() calls:

```ts
import { createSemanticdClient } from "@myceliumhq/semanticd";

const client = createSemanticdClient("http://tri-semanticd:4499");
const matches = await client.query("book recommendations", 5);
const health = await client.health();
await client.reindex();
```

This is how `tri`'s and `ppl`'s own standalone MCP servers talk to their `tri-semanticd`/
`ppl-semanticd` sidecars (`TRILIUM_SEMANTICD_URL`/`PAPERLESS_SEMANTICD_URL`) instead of running a
second, redundant embedding/index engine in-process.

## HTTP API

### Experimental add-only recovery

An adapter implementing the toolkit's stable `listAll(cursor)` and
`getCurrent(id)` contract and `resolveQueryId(sourceId: string): TId` can opt in by passing `{ ...adapter, mode: "add-only" }`
to `runSemanticd`. This requires `@myceliumhq/index` 3.0.0 or later; incompatible
indexes fail closed at startup. Existing adapters are not automatically upgraded.
Add-only mode never schedules legacy sync or destructive reconciliation.
`ADD_ONLY_RECOVERY_API === 1` is the runtime marker for this adapter contract;
it does not assert that the installed index has the required APIs or that the
deployment is secure. Callers must still explicitly select add-only mode.
Each interval resumes or starts one bounded scan batch and drains one bounded
retry batch. `POST /recover` requests an immediate pass, and `/health` includes
`durable: { pending, recovery }`. A null recovery only means no scan is active;
neither it nor an empty queue proves completeness. Later scans catch gaps caused
by changes during enumeration. A nonempty queue explicitly means work remains.
Requests during an active pass coalesce into one follow-up pass. `/health` also
reports `lastSync` counts and `lastSyncAt` for the latest pass that returned a
summary, including one with failed items. If a later pass throws (for example,
when scanning fails), those fields remain from the previous completed pass and
`lastError` reports the latest failure. They do not describe the complete history
or queue contents. An accepted follow-up is finished during graceful shutdown;
requests received after shutdown starts are rejected. A crash can still lose an
in-memory request.
If the index reports a feed error after draining work, `lastSync.feedError` and
`lastError` expose it; a successful drain does not imply feed completeness.
If scanning and draining both fail, `lastError` reports both; `lastSync` still
refers to the previous pass that returned a summary.
The current add-only drain uses no change feed, so this is defensive propagation,
not an assertion that an add-only scan has exhausted its source.

`resolveQueryId` must strictly validate a stored string ID, return the original
typed ID (whose string form must match exactly), and throw for invalid IDs.
`getCurrent` must return content and its corresponding hash from one current,
authoritative source lookup, and throw for inaccessible items and lookup errors;
absence is also suppressed, never treated as proof of deletion. Hashes must
identify the exact indexed content version.

Add-only `/query` checks each hit against the current source lookup and the
stored content hash, and checks that its line span equals the returned snippet.
An invalid ID, absent result, missing hash or mismatch suppresses that hit.
An exception from a source or index hash lookup fails the entire request with
503, including exceptions representing 404: the adapter API does not classify
those separately. An adapter may return `undefined` for an unavailable item to
suppress it, but must throw for transient failures; neither case deletes data.
The line check also prevents an old snippet from being returned if a concurrent
index update occurs between search and hash lookup. Add-only startup requires
the index's `getSourceContentHash` and failure-aware `searchStrict` methods;
search or embedding errors produce 503. Filtered results may be fewer than
the requested limit. The check is not atomic with the source: content or access
can change after lookup and before the response, and scores can reflect a racing
index update. Strict point-in-time guarantees require source and index snapshot
or version coordination. These checks use the configured source credential;
they do **not** authenticate or authorize external callers. Restrict access to
the sidecar and enforce caller-specific authorization separately. Do not expose
the index file or lower-level index search to untrusted callers. This mode
does not remove stale data and is not a security or deletion policy. Do not mix with
older writers, which bypass the prototype's locking. Source-side enumeration may
itself be unbounded even though each index batch is bounded.
`createEngine` exposes `Engine.index` for existing library callers: it is a
**privileged raw handle**, not the checked query boundary, and its `search`,
sync, and reconciliation methods can bypass add-only protections. Never hand
it to untrusted code or expose its methods through an endpoint. The built-in
HTTP server itself has no authentication and listens on all interfaces; isolate
it and provide caller-specific authentication and authorization externally.
Opening an index with a changed embedding or chunking identity can still rebuild
it; add-only recovery is not a guarantee against that existing behavior.

| Endpoint | What it does |
| --- | --- |
| `GET /health` | This sidecar's index size and last-sync status -- `{ ok, sourceCount, syncing, lastSyncAt, lastError }` |
| `GET /query?q=<text>&limit=<n>` | Ranked semantic matches -- `{ query, matches: [{ sourceId, snippet, score, startLine, endLine }] }` |
| `POST /reindex` | Trigger an out-of-schedule sync pass (fire-and-forget, `202 Accepted`) |
| `POST /recover` | Request an add-only recovery pass (fire-and-forget, `202 Accepted`; add-only adapters only) |

## Config

| Env var | Required | Notes |
| --- | --- | --- |
| `SEMANTICD_PORT` | no | Default `4499` |
| `SEMANTICD_INDEX_PATH` | no | Default `./semanticd.db` |
| `SEMANTICD_POSTGRES_URL` | no | PostgreSQL connection URL; when set, replaces the SQLite index. Use a dedicated database or schema per index. |
| `SEMANTICD_SYNC_INTERVAL_MS` | no | Default `900000` (15 min) |
| `EMBEDDING_PROVIDER` | no | `openai-compatible` (default) or `local` (zero-API-key CPU model) |
| `EMBEDDING_BASE_URL` / `EMBEDDING_API_KEY` / `EMBEDDING_MODEL` / `EMBEDDING_DIMENSIONS` | for `openai-compatible` | Any OpenAI-compatible `/v1/embeddings` endpoint -- OpenAI, OpenRouter, Ollama, vLLM, LM Studio, ... |

Graceful shutdown on `SIGTERM`/`SIGINT`: stops accepting new connections, lets in-flight requests
finish, then closes the index file cleanly -- safe to redeploy in a container.

PostgreSQL requires pgvector 0.5.0 or later and the `vector` extension enabled in the database
(`CREATE EXTENSION vector`). Search uses an approximate HNSW index for up to 2,000 dimensions;
larger vectors use an exact pgvector scan. Switching backends does not migrate the existing index;
the new backend is populated by syncing. Changing the embedding or chunking identity clears the
stored index and sync watermark, which will then be rebuilt from the source.

When upgrading an existing PostgreSQL index from `@myceliumhq/index` 1.x, stop all older index
processes before starting the new version. The migration converts embeddings to 32-bit precision
and may lock the chunks table while it runs.

## Development

See [CONTRIBUTING.md](./CONTRIBUTING.md) for dev setup and commit conventions.
