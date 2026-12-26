import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  apiFileUrl,
  mediaLoadFor,
  storageLinkFreshMs,
  storageLinkOptions,
  urlMediaSource,
  USER_FILE_RENDITION,
} from "@/lib/files/api-file-source";
import type { ApiFile } from "@/lib/files/api-file-source";

const thumbnail: ApiFile = {
  type: "user_file",
  fileId: "file_lease",
  rendition: USER_FILE_RENDITION.thumbnail,
};
const matterThumbnail: ApiFile = {
  type: "matter_file_thumbnail",
  workspaceId: "matter_lease",
  fieldId: "field_scan",
};

describe("how an element loads a source", () => {
  test("on the page's own origin an API file loads from its API URL, asking for nothing else", () => {
    for (const file of [thumbnail, matterThumbnail]) {
      expect(mediaLoadFor({ type: "api_file", file }, "same-origin")).toEqual({
        type: "direct",
        url: apiFileUrl(file),
      });
    }
  });

  test("on another origin an API file loads from its storage link", () => {
    for (const file of [thumbnail, matterThumbnail]) {
      expect(mediaLoadFor({ type: "api_file", file }, "cross-origin")).toEqual({
        type: "storage_link",
        file,
      });
    }
  });

  test("a URL the page holds loads as it is on either origin", () => {
    const source = urlMediaSource("blob:local-preview");
    const direct = { type: "direct", url: "blob:local-preview" } as const;
    expect(mediaLoadFor(source, "same-origin")).toEqual(direct);
    expect(mediaLoadFor(source, "cross-origin")).toEqual(direct);
  });

  test("each file names its own API route", () => {
    expect(new URL(apiFileUrl(thumbnail)).pathname).toBe(
      "/v1/user-files/file_lease/thumbnail",
    );
    expect(new URL(apiFileUrl(matterThumbnail)).pathname).toBe(
      "/v1/files/matter_lease/thumbnail/field_scan",
    );
  });
});

describe("how long a storage link is reused", () => {
  const MINUTE_MS = 60_000;
  const receivedAt = Temporal.Instant.from(
    "2026-12-11T09:00:00Z",
  ).epochMilliseconds;
  const expiringIn = (ms: number) =>
    Temporal.Instant.fromEpochMilliseconds(receivedAt + ms).toString();

  test("a fresh 15-minute link is reused for at most 10 minutes of this clock", () => {
    expect(
      storageLinkFreshMs({ expiresAt: expiringIn(15 * MINUTE_MS), receivedAt }),
    ).toBe(10 * MINUTE_MS);
  });

  test("a link close to running out is reused only until a minute before", () => {
    expect(
      storageLinkFreshMs({ expiresAt: expiringIn(5 * MINUTE_MS), receivedAt }),
    ).toBe(4 * MINUTE_MS);
    expect(
      storageLinkFreshMs({ expiresAt: expiringIn(30_000), receivedAt }),
    ).toBe(0);
  });

  test("never past its expiry less the margin, never past the local cap, never negative", async () => {
    await assertProperty(
      "never past its expiry less the margin, never past the local cap, never negative",
      fc.property(
        fc.integer({ min: -60 * MINUTE_MS, max: 60 * MINUTE_MS }),
        (remainingMs) => {
          const fresh = storageLinkFreshMs({
            expiresAt: expiringIn(remainingMs),
            receivedAt,
          });
          return (
            fresh >= 0 &&
            fresh <= 10 * MINUTE_MS &&
            (fresh === 0 || fresh <= remainingMs - MINUTE_MS)
          );
        },
      ),
    );
  });
});

describe("asking the API for a storage link", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const answering = (body: object) => {
    const asked: { url: string; init: RequestInit | undefined }[] = [];
    globalThis.fetch = Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        asked.push({
          url: input instanceof Request ? input.url : input.toString(),
          init,
        });
        return Response.json(body);
      },
      { preconnect: originalFetch.preconnect },
    );
    return asked;
  };

  test("sends the cookie with a bounded request and keeps the link fresh while it may be reused", async () => {
    const receivedAt = Temporal.Instant.from(
      "2026-12-11T09:00:00Z",
    ).epochMilliseconds;
    const asked = answering({
      url: "https://documents.example.test/thumb.webp?X-Amz-Expires=900",
      expiresAt: "2026-12-11T09:15:00.000Z",
    });
    const client = new QueryClient();

    const link = await client.query(
      storageLinkOptions({
        file: matterThumbnail,
        generation: 0,
        now: () => receivedAt,
      }),
    );

    expect(link).toEqual({
      url: "https://documents.example.test/thumb.webp?X-Amz-Expires=900",
      freshMs: 10 * 60_000,
    });
    expect(asked).toHaveLength(1);
    const [request] = asked;
    expect(new URL(request?.url ?? "").pathname).toBe(
      "/v1/files/matter_lease/thumbnail/field_scan",
    );
    expect(new URL(request?.url ?? "").search).toBe("?delivery=link");
    expect(request?.init?.credentials).toBe("include");
    expect(request?.init?.signal).toBeInstanceOf(AbortSignal);
    client.clear();
  });

  test("a link of another file is asked for afresh", async () => {
    const asked = answering({
      url: "https://documents.example.test/thumb.webp",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    const client = new QueryClient();
    const now = () =>
      Temporal.Instant.from("2026-12-11T09:00:00Z").epochMilliseconds;

    await client.query(
      storageLinkOptions({ file: thumbnail, generation: 0, now }),
    );
    await client.query(
      storageLinkOptions({ file: matterThumbnail, generation: 0, now }),
    );

    expect(asked.map(({ url }) => new URL(url).pathname)).toEqual([
      "/v1/user-files/file_lease/thumbnail",
      "/v1/files/matter_lease/thumbnail/field_scan",
    ]);
    client.clear();
  });
});
