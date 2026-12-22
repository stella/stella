import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, spyOn, test } from "bun:test";

import {
  fileDeliveryLink,
  LINK_DELIVERY,
} from "@stll/api-contract/storage-link";

import { publicKnowledgeKeys } from "@/features/knowledge/public/public-knowledge-queries";
import * as apiOrigins from "@/lib/api-origins";
import {
  resetKnowledgeCache,
  resetVisitorCache,
} from "@/lib/knowledge/knowledge-cache";
import {
  knowledgeKeys,
  templateDocxBufferOptions,
} from "@/lib/knowledge/queries";

const ORG_A = "org-a";

test("saved template previews request storage directly after redeeming the grant", async () => {
  const grant = fileDeliveryLink(apiOrigins.externalApiOrigin(), "agreement");
  const url = "https://storage.example.test/agreement?signature=signed";
  const bytes = new Uint8Array([0x50, 0x4b]);
  const fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ url, expiresAt: "2099-01-01T00:00:00.000Z" }),
    )
    .mockResolvedValueOnce(new Response(bytes));
  const client = new QueryClient();
  try {
    const result = await client.query(
      templateDocxBufferOptions(ORG_A, "agreement", {
        downloadUrl: grant,
        sha256: "first",
      }),
    );
    expect(new Uint8Array(result)).toEqual(bytes);
    expect(fetch.mock.calls.map(([input]) => input)).toEqual([
      `${grant}?delivery=${LINK_DELIVERY.link}`,
      url,
    ]);
  } finally {
    client.clear();
    fetch.mockRestore();
  }
});

test("saved template previews use the browser API mount for file delivery", async () => {
  const apiOrigin = "https://api.example.test";
  const browserApiBase = "https://app.example.test/api";
  const mapUrl = spyOn(apiOrigins, "toBrowserApiUrl").mockImplementation(
    (url) =>
      apiOrigins.mapApiUrlToBrowserBase(url, { apiOrigin, browserApiBase }),
  );
  const deliveryPath = "/v1/file-content/delivery/example";
  const bytes = new Uint8Array([0x50, 0x4b]);
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(bytes),
  );
  const client = new QueryClient();
  try {
    const url = new URL(deliveryPath, apiOrigin).href;
    const result = await client.query(
      templateDocxBufferOptions(ORG_A, "template-a", {
        downloadUrl: url,
        sha256: "first",
      }),
    );
    expect(new Uint8Array(result)).toEqual(bytes);
    expect(fetch).toHaveBeenCalledWith(
      `${browserApiBase}${deliveryPath}`,
      expect.any(Object),
    );
  } finally {
    client.clear();
    fetch.mockRestore();
    mapUrl.mockRestore();
  }
});

describe("resetKnowledgeCache", () => {
  test("drops an organization's Knowledge and keeps the catalogue", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      knowledgeKeys.templates.list(ORG_A, { categoryId: null, limit: 50 }),
      { items: [{ id: "tpl-a" }] },
    );
    queryClient.setQueryData(knowledgeKeys.playbooks.all(ORG_A), {
      items: [],
    });
    queryClient.setQueryData(publicKnowledgeKeys.templates.catalogue(), []);

    await resetKnowledgeCache(queryClient);

    const remaining = queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey);
    expect(remaining).toEqual([publicKnowledgeKeys.templates.catalogue()]);
  });

  // A read that started for the previous session must not land in the cache
  // once the next one has begun.
  test("cancels a read still in flight", async () => {
    const queryClient = new QueryClient();
    const key = knowledgeKeys.templates.all(ORG_A);
    let resolveRead: (value: string) => void = () => undefined;
    const read = queryClient.query({
      queryKey: key,
      queryFn: async () =>
        await new Promise<string>((resolve) => {
          resolveRead = resolve;
        }),
    });

    await resetKnowledgeCache(queryClient);
    resolveRead("org-a data");
    // swallow-ok: cache reset deliberately cancels the read; cache absence is asserted below
    await read.catch(() => undefined);

    expect(queryClient.getQueryCache().find({ queryKey: key })).toBeUndefined();
  });
});

describe("resetVisitorCache", () => {
  test("keeps only what says who is visiting", async () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(["session"], null);
    queryClient.setQueryData(["role"], "owner");
    queryClient.setQueryData(["workspaces", "navigation", ORG_A], []);
    queryClient.setQueryData(["catalogue", ORG_A, "list"], []);
    queryClient.setQueryData(publicKnowledgeKeys.templates.catalogue(), []);

    await resetVisitorCache(queryClient, [["session"], ["role"]]);

    const remaining = queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey);
    expect(remaining).toEqual([["session"], ["role"]]);
  });

  test("drops a query still on screen and cancels its read", async () => {
    const queryClient = new QueryClient();
    const key = ["workspaces", "navigation", ORG_A];
    let resolveRead: (value: string[]) => void = () => undefined;
    const observer = new QueryObserver(queryClient, {
      queryKey: key,
      queryFn: async () =>
        await new Promise<string[]>((resolve) => {
          resolveRead = resolve;
        }),
    });
    const unsubscribe = observer.subscribe(() => undefined);

    await resetVisitorCache(queryClient, [["session"]]);
    resolveRead(["matter of org-a"]);
    await Promise.resolve();

    expect(queryClient.getQueryCache().find({ queryKey: key })).toBeUndefined();
    unsubscribe();
  });
});
