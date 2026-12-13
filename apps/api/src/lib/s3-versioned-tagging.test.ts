import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  addS3ObjectTag,
  configureS3ForTesting,
  listS3ObjectKeys,
  readBucketObjectBoundedIfPresent,
  readBucketObjectVersionIfPresent,
  resetS3ForTesting,
} from "@/api/lib/s3";

type SeenRequest = {
  method: string | undefined;
  path: string;
  query: Record<string, string>;
  body: string;
};

type Answer = { versionId?: string; status: number; body: string | Uint8Array };

const bodyOf = async (request: IncomingMessage): Promise<string> => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf-8");
};

/** One loopback store answering each request from `answer`, recording it. */
const withStore = async (
  answer: (request: SeenRequest) => Answer,
  exercise: (requests: SeenRequest[]) => Promise<void>,
): Promise<void> => {
  const requests: SeenRequest[] = [];
  const respond = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const body = await bodyOf(request);
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const seen = {
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body,
    };
    requests.push(seen);
    const { status, body: answered, versionId } = answer(seen);
    response.writeHead(status, {
      ...(versionId ? { "x-amz-version-id": versionId } : {}),
      "content-type":
        typeof answered === "string"
          ? "application/xml"
          : "application/octet-stream",
      "content-length": String(
        typeof answered === "string"
          ? Buffer.byteLength(answered)
          : answered.byteLength,
      ),
    });
    response.end(answered);
  };
  const server = createServer((request, response) => {
    void respond(request, response);
  }).listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected a loopback TCP listener");
    }
    configureS3ForTesting({ endpoint: `http://127.0.0.1:${address.port}` });
    await exercise(requests);
  } finally {
    resetS3ForTesting();
    server.closeAllConnections();
    await server[Symbol.asyncDispose]();
  }
};

const bucket = "versioned-bucket";
const key = "extract/part-00001/manifest.json";

test("refuses a truncated listing without a token and accepts a complete empty listing", async () => {
  await withStore(
    ({ query }) => ({
      status: 200,
      body:
        query["prefix"] === "partial/"
          ? "<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>partial/a</Key></Contents></ListBucketResult>"
          : "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
    }),
    async () => {
      const list = async (prefix: string) =>
        await listS3ObjectKeys({
          bucket,
          prefix,
          maxKeys: 2,
          signal: new AbortController().signal,
        });
      expect(await list("partial/")).toMatchObject({
        error: {
          message:
            "Truncated S3 listing for partial/ has no continuation token",
        },
      });
      expect((await list("empty/")).unwrap("a complete listing")).toEqual([]);
    },
  );
});

describe("versioned object reads", () => {
  test("the version accompanies the bounded bytes in the same response", async () => {
    const bytes = new Uint8Array([5, 6]);
    await withStore(
      () => ({ status: 200, body: bytes, versionId: "v1" }),
      async (requests) => {
        expect(
          await readBucketObjectVersionIfPresent({
            bucket,
            key,
            maxBytes: 2,
            signal: new AbortController().signal,
          }),
        ).toEqual({ bytes, versionId: "v1" });
        expect(requests).toHaveLength(1);
      },
    );
  });
  test("a pinned version is read by its id, and a version the store no longer has reads as absent", async () => {
    const held = new Uint8Array([1, 2, 3]);
    await withStore(
      ({ query }) =>
        query["versionId"] === "kept"
          ? { status: 200, body: held }
          : {
              status: 404,
              body: "<Error><Code>NoSuchVersion</Code><Message>The specified version does not exist.</Message></Error>",
            },
      async (requests) => {
        const read = async (versionId: string) =>
          await readBucketObjectBoundedIfPresent({
            bucket,
            key,
            versionId,
            maxBytes: 3,
            signal: new AbortController().signal,
          });
        expect(await read("kept")).toEqual(held);
        expect(await read("gone")).toBeNull();
        expect(
          requests.map(({ method, path, query }) => [
            method,
            path,
            query["versionId"],
          ]),
        ).toEqual([
          ["GET", `/${bucket}/${key}`, "kept"],
          ["GET", `/${bucket}/${key}`, "gone"],
        ]);
      },
    );
  });

  test("a store failure other than absence still throws", async () => {
    await withStore(
      () => ({
        status: 403,
        body: "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>",
      }),
      async () => {
        expect(
          await rejectionOf(
            readBucketObjectBoundedIfPresent({
              bucket,
              key,
              versionId: "kept",
              maxBytes: 3,
              signal: new AbortController().signal,
            }),
          ),
        ).toMatchObject({ name: "AccessDenied" });
      },
    );
  });
});

describe("adding one object tag", () => {
  test.each([404, 405, 403, 412])(
    "cleanup handles HTTP %d on each tagging request",
    async (status) => {
      for (const step of [1, 2, 3]) {
        let calls = 0;
        await withStore(
          () =>
            ++calls === step
              ? { status, body: "<Error><Code>StoreError</Code></Error>" }
              : {
                  status: 200,
                  versionId: "loaded",
                  body: "<Tagging><TagSet/></Tagging>",
                },
          async () => {
            const tagged = addS3ObjectTag({
              bucket,
              key,
              versionId: "loaded",
              tag: { Key: "stella:loaded", Value: "true" },
              signal: new AbortController().signal,
            });
            if (status === 404 || status === 405) {
              expect(await tagged).toBe("expired");
            } else {
              expect(await rejectionOf(tagged)).toMatchObject({
                name: "StoreError",
              });
            }
          },
        );
      }
    },
  );
  test.each(["changed", "null", undefined])(
    "retains a replaced or unversioned key (%s)",
    async (versionId) => {
      await withStore(
        () => ({
          status: 200,
          ...(versionId ? { versionId } : {}),
          body: "<Tagging><TagSet/></Tagging>",
        }),
        async (requests) => {
          expect(
            await addS3ObjectTag({
              bucket,
              key,
              versionId: "loaded",
              tag: { Key: "stella:loaded", Value: "true" },
              signal: new AbortController().signal,
            }),
          ).toBe(
            versionId === "changed" ? "changed-version" : "missing-version",
          );
          expect(requests.map(({ method }) => method)).toEqual(["GET"]);
        },
      );
    },
  );

  test("a tag the store does not show afterwards is unconfirmed", async () => {
    await withStore(
      () => ({
        status: 200,
        versionId: "loaded",
        body: "<Tagging><TagSet/></Tagging>",
      }),
      async () => {
        expect(
          await addS3ObjectTag({
            bucket,
            key,
            versionId: "loaded",
            tag: { Key: "stella:loaded", Value: "true" },
            signal: new AbortController().signal,
          }),
        ).toBe("unconfirmed");
      },
    );
  });

  test("keeps the object's other tags and replaces the tag's earlier value", async () => {
    await withStore(
      ({ method, query }) =>
        method === "GET"
          ? {
              status: 200,
              versionId: "loaded",
              body:
                query["versionId"] === "loaded"
                  ? "<Tagging><TagSet><Tag><Key>stella:loaded</Key><Value>true</Value></Tag></TagSet></Tagging>"
                  : "<Tagging><TagSet><Tag><Key>owner</Key><Value>transform</Value></Tag><Tag><Key>stella:loaded</Key><Value>false</Value></Tag></TagSet></Tagging>",
            }
          : { status: 200, body: "" },
      async (requests) => {
        await addS3ObjectTag({
          bucket,
          key: "shards/0001/decisions.jsonl.zst",
          versionId: "loaded",
          tag: { Key: "stella:loaded", Value: "true" },
          signal: new AbortController().signal,
        });
        expect(
          requests.map(({ method, path, query }) => [
            method,
            path,
            "tagging" in query,
            query["versionId"],
          ]),
        ).toEqual([
          [
            "GET",
            `/${bucket}/shards/0001/decisions.jsonl.zst`,
            true,
            undefined,
          ],
          ["PUT", `/${bucket}/shards/0001/decisions.jsonl.zst`, true, "loaded"],
          ["GET", `/${bucket}/shards/0001/decisions.jsonl.zst`, true, "loaded"],
        ]);
        const put = requests[1]?.body ?? "";
        expect(
          [...put.matchAll(/<Key>([^<]*)<\/Key><Value>([^<]*)<\/Value>/gu)].map(
            ([, tagKey, value]) => [tagKey, value],
          ),
        ).toEqual([
          ["owner", "transform"],
          ["stella:loaded", "true"],
        ]);
      },
    );
  });
});
