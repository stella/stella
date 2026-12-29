import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";

import { rejectionOf } from "@stll/property-testing/rejection";

import { s3BulkPartObjects } from "@/api/handlers/case-law/ingestion/bulk-load/s3-part-objects";
import { configureS3ForTesting, resetS3ForTesting } from "@/api/lib/s3";

/** A store that answers every request with headers, then never finishes. */
const withStalledStore = async (
  exercise: () => Promise<void>,
): Promise<void> => {
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": "4",
    });
    response.write(new Uint8Array([1]));
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected a loopback TCP listener");
    }
    configureS3ForTesting({ endpoint: `http://127.0.0.1:${address.port}` });
    await exercise();
  } finally {
    resetS3ForTesting();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  }
};

test("a store that stalls a read stops it at the read's deadline", async () => {
  await withStalledStore(async () => {
    const run = new AbortController();
    const objects = s3BulkPartObjects({
      bucket: "transform-bucket",
      extractPrefix: "extract/",
      signal: run.signal,
      deadlinesMs: { read: 50, list: 50, tag: 50, put: 50 },
    });
    const stalled = await rejectionOf(
      objects.objects.read("shards/part-00001-00000/shard.json"),
    );
    // The deadline's own reason, whether it aborts the request or its open
    // body; without the deadline the read would wait on the stalled body.
    expect(stalled).toMatchObject({ name: "TimeoutError" });
    // The deadline ends the one operation, not the run.
    expect(run.signal.aborted).toBe(false);
  });
});
