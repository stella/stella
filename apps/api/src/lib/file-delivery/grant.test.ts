import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import { MCP_ADVANCED_RESOURCE_SCOPES } from "@stll/api-contract";
import { EDGE_REQUEST_LIMITS } from "@stll/api-contract/edge-request-limits";
import { fileDeliveryLink } from "@stll/api-contract/storage-link";
import { withBillingRead } from "@stll/permissions";
import { assertProperty, propertySeed } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Base64Url } from "@stll/sha256/bun";

import "@/api/tests/setup-env";

import { env } from "@/api/env";
import { deliverFile } from "@/api/lib/file-delivery/delivery";
import {
  FILE_DELIVERY_GRANT_LENGTH,
  issueFileDeliveryLink,
  type OwnedDeliveryFile,
  ownedDeliveryFileFromUrl,
  readFileDeliveryGrant,
  SELF_CHECKED_DELIVERY,
} from "@/api/lib/file-delivery/grant";
import { installedFileDeliveryGrantStore } from "@/api/lib/file-delivery/grant-store";
import { checkBuiltUrl } from "@/api/tests/built-url";
import { redeemFileDeliveryLink } from "@/api/tests/file-delivery-links";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const REDEEM_ROUTE = "/v1/file-content/delivery/:grant";
const FAR_EXPIRY = "2099-01-01T00:00:00.000Z";
const apiBaseUrl = () => env.PUBLIC_URL ?? env.BETTER_AUTH_URL;

const tokenOf = (downloadUrl: string): string =>
  new URL(downloadUrl).pathname.split("/").at(-1) ?? "";

/** A file whose record matters to no check of the test. */
const ANY_FILE: OwnedDeliveryFile = {
  organizationId: "org",
  userId: "user",
  rights: {
    permissions: { workspace: ["read"] },
    featureId: null,
    scopes: ["stella:read"],
  },
  source: {
    type: "temporary",
    uploadId: "00000000-0000-4000-8000-000000000001",
  },
  fileName: "example.txt",
  contentType: "text/plain",
  sizeBytes: 3,
  sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
};

const grantStore = () =>
  installedFileDeliveryGrantStore() ??
  panic("Expected the hermetic file delivery grant store");

test("an expiring stella link describes its bytes and identifies storage only to its owner", async () => {
  const signedUrl =
    "https://storage.example.test/object?X-Amz-Date=20261202T090000Z&X-Amz-Expires=60";
  const owner = { organizationId: "org", userId: "user" };
  const issuedAt = Date.parse("2026-12-02T09:00:30.000Z");
  const download = (
    await issueFileDeliveryLink({
      url: signedUrl,
      expiresAt: "2026-12-02T09:05:00.000Z",
      now: issuedAt,
      ownedFile: { ...ANY_FILE, ...owner },
    })
  ).unwrap();
  // The storage URL's own expiry is earlier than the requested one.
  expect(download.expiresAt).toBe("2026-12-02T09:01:00.000Z");
  expect(download.downloadUrl).not.toContain("storage.example.test");
  const token = tokenOf(download.downloadUrl);
  const expiry = Date.parse(download.expiresAt);
  expect(await redeemFileDeliveryLink(token, expiry - 1)).toBe(signedUrl);
  expect(await redeemFileDeliveryLink(token, expiry)).toBeNull();
  expect(
    (
      await ownedDeliveryFileFromUrl(download.downloadUrl, owner, expiry - 1)
    ).unwrap(),
  ).toMatchObject({ ...owner, fileName: "example.txt" });
  for (const other of [
    { ...owner, userId: "other" },
    { ...owner, organizationId: "other" },
  ]) {
    expect(
      (
        await ownedDeliveryFileFromUrl(download.downloadUrl, other, expiry - 1)
      ).unwrap(),
    ).toBeNull();
  }
});

test("a delivery describes its bytes and keeps its publisher link", async () => {
  const download = (
    await deliverFile({
      bytes: new Uint8Array([97, 98, 99]),
      contentType: "text/plain",
      fileName: "example.txt",
      downloadUrl: "https://storage.example.test/object",
      expiresAt: FAR_EXPIRY,
      source_url: "https://publisher.example.test/example.txt",
      owner: {
        organizationId: "org",
        userId: "user",
        rights: ANY_FILE.rights,
        source: {
          type: "temporary",
          uploadId: "00000000-0000-4000-8000-000000000001",
        },
      },
    })
  ).unwrap();
  expect(download).toMatchObject({
    fileName: "example.txt",
    sizeBytes: 3,
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    expiresAt: FAR_EXPIRY,
    source_url: "https://publisher.example.test/example.txt",
    text: { status: "not_requested" },
  });
  expect(download).not.toHaveProperty("sourceUrl");
});

test("a grant read back under another link's slot does not open", async () => {
  const issue = async (url: string) =>
    (
      await issueFileDeliveryLink({
        url,
        expiresAt: FAR_EXPIRY,
        ownedFile: ANY_FILE,
      })
    ).unwrap().downloadUrl;
  const mine = tokenOf(await issue("https://storage.example.test/mine"));
  const theirs = tokenOf(await issue("https://storage.example.test/theirs"));
  const store = grantStore();
  const sealed =
    (await store.read(sha256Base64Url(theirs))) ??
    panic("Expected the issued grant in the store");
  await store.write(sha256Base64Url(mine), sealed, 60_000);

  expect(await redeemFileDeliveryLink(mine)).toBeNull();
  expect(await redeemFileDeliveryLink(theirs)).toBe(
    "https://storage.example.test/theirs",
  );
});

test("a stored grant whose ciphertext was altered does not open", async () => {
  const token = tokenOf(
    (
      await issueFileDeliveryLink({
        url: "https://storage.example.test/object",
        expiresAt: FAR_EXPIRY,
        ownedFile: ANY_FILE,
      })
    ).unwrap().downloadUrl,
  );
  const store = grantStore();
  const slot = sha256Base64Url(token);
  const sealed = Buffer.from(
    (await store.read(slot)) ?? panic("Expected the issued grant in the store"),
    "base64url",
  );
  // Change one ciphertext byte, past the IV.
  sealed[20] = ((sealed[20] ?? 0) + 1) % 256;
  await store.write(slot, sealed.toString("base64url"), 60_000);

  expect(await redeemFileDeliveryLink(token)).toBeNull();
});

test("a grant whose permissions this release does not know does not open", async () => {
  const issued = async (permissions: Record<string, string[]>) =>
    tokenOf(
      (
        await issueFileDeliveryLink({
          url: "https://storage.example.test/object",
          expiresAt: FAR_EXPIRY,
          ownedFile: {
            ...ANY_FILE,
            rights: asTestRaw<OwnedDeliveryFile["rights"]>({
              permissions,
              featureId: null,
              scopes: ["stella:read"],
            }),
          },
        })
      ).unwrap().downloadUrl,
    );
  for (const permissions of [
    {},
    { retired: ["read"] },
    { workspace: ["read", "retired"] },
  ]) {
    expect(await redeemFileDeliveryLink(await issued(permissions))).toBeNull();
  }
});

test("a grant without a list of scopes answers like an expired one", async () => {
  const { scopes: _scopes, ...rights } = ANY_FILE.rights;
  for (const scope of [
    { scope: "stella:read" },
    { scopes: [] },
    { scopes: ["stella:retired"] },
  ]) {
    const { downloadUrl } = (
      await issueFileDeliveryLink({
        url: "https://storage.example.test/object",
        expiresAt: FAR_EXPIRY,
        ownedFile: {
          ...ANY_FILE,
          rights: asTestRaw<OwnedDeliveryFile["rights"]>({
            ...rights,
            ...scope,
          }),
        },
      })
    ).unwrap();
    expect(
      (await readFileDeliveryGrant(tokenOf(downloadUrl))).unwrap(),
    ).toBeNull();
  }
});

test("only an address of this API passes as one that checks its own reader", async () => {
  const issue = async (url: string) =>
    await issueFileDeliveryLink({
      url,
      expiresAt: FAR_EXPIRY,
      ownedFile: SELF_CHECKED_DELIVERY,
    });
  const own = new URL("/v1/me/data-exports/1/download", apiBaseUrl()).href;
  expect((await issue(own)).unwrap()).toEqual({
    downloadUrl: own,
    expiresAt: FAR_EXPIRY,
  });
  expect(
    await rejectionOf(issue("https://storage.example.test/object")),
  ).toMatchObject({
    message: "A self-checked delivery must be an address of this API",
  });
});

test("a token that was never issued, or is not a token, redeems nothing", async () => {
  const unknown = "A".repeat(FILE_DELIVERY_GRANT_LENGTH);
  expect((await readFileDeliveryGrant(unknown)).unwrap()).toBeNull();
  expect((await readFileDeliveryGrant(`${unknown}A`)).unwrap()).toBeNull();
  expect((await readFileDeliveryGrant("../secret")).unwrap()).toBeNull();
});

test("the Valkey store fails a command when its connection is down", async () => {
  const { createValkeyFileDeliveryGrantStore } =
    await import("@/api/lib/file-delivery/valkey-grant-store");
  const store = createValkeyFileDeliveryGrantStore({
    ready: async () => await Promise.reject(new Error("connection refused")),
    commandTimeoutMs: 50,
  });
  const failed = async (command: Promise<unknown>) =>
    await command
      .then(() => "answered")
      .catch((error: unknown) =>
        error instanceof Error ? error.message : "failed",
      );
  expect(await failed(store.read("slot"))).toBe("connection refused");
  expect(await failed(store.write("slot", "sealed", 1000))).toBe(
    "connection refused",
  );
});

/**
 * Unicode text of up to `maxLength` code points, astral characters included,
 * generated up to its full length.
 */
const anyText = (maxLength: number) =>
  fc
    .string({ unit: "grapheme", minLength: 1, maxLength, size: "max" })
    .map((text) => Array.from(text).slice(0, maxLength).join(""));

const uuid = fc.uuid({ version: 4 });
const anyScope = fc.constantFrom(...MCP_ADVANCED_RESOURCE_SCOPES);

/** Owned files as the issuers write them, at and past realistic extremes. */
const ownedFile: fc.Arbitrary<OwnedDeliveryFile> = fc
  .record({
    organizationId: fc.oneof(uuid, anyText(256)),
    userId: fc.oneof(uuid, anyText(256)),
    rights: fc.record({
      permissions: fc.constantFrom(
        { workspace: ["read" as const] },
        withBillingRead({ workspace: ["read"] }),
        { template: ["use" as const] },
      ),
      featureId: fc.option(anyText(64), { nil: null }),
      // From one scope up to every scope a tool can ask for.
      scopes: fc
        .tuple(anyScope, fc.uniqueArray(anyScope))
        .map(([first, more]): OwnedDeliveryFile["rights"]["scopes"] => [
          first,
          ...more,
        ]),
    }),
    source: fc.oneof(
      fc.record({
        type: fc.constant("temporary" as const),
        uploadId: uuid,
        workspaceId: fc.option(uuid, { nil: undefined }),
      }),
      fc.record({
        type: fc.constant("stored" as const),
        workspaceId: fc.option(uuid, { nil: null }),
        requiredWorkspaceIds: fc.array(uuid),
        // Object keys run up to S3's 1024-byte key limit.
        key: anyText(1024),
        keyspace: fc.constantFrom("tenant" as const, "exports" as const),
      }),
    ),
    // File names past every filesystem's 255-byte limit.
    fileName: anyText(1024),
    contentType: anyText(256),
    sizeBytes: fc.nat({ max: Number.MAX_SAFE_INTEGER }),
    sha256: fc.stringMatching(/^[a-f0-9]{64}$/u),
  })
  .map((file) =>
    file.source.type === "temporary" && file.source.workspaceId === undefined
      ? {
          ...file,
          source: {
            type: "temporary" as const,
            uploadId: file.source.uploadId,
          },
        }
      : file,
  );

/** A presigned storage URL with a query as long as a signer may write. */
const storageUrl = fc
  .tuple(anyText(1024), fc.string({ maxLength: 4096, size: "max" }))
  .map(
    ([key, signature]) =>
      `https://bucket.s3.eu-central-1.amazonaws.test/${encodeURIComponent(key)}?X-Amz-Signature=${encodeURIComponent(signature)}`,
  );

describe("delivery link length", () => {
  test("every delivery link fits the edge and its route's parameter, whatever the file", async () => {
    const lengths = new Set<number>();
    await assertProperty(
      "every delivery link fits the edge and its route's parameter, whatever the file",
      fc.asyncProperty(storageUrl, ownedFile, async (url, file) => {
        const link = (
          await issueFileDeliveryLink({
            url,
            expiresAt: FAR_EXPIRY,
            ownedFile: file,
          })
        ).unwrap();
        const check = await checkBuiltUrl({
          url: link.downloadUrl,
          apiBaseUrl: apiBaseUrl(),
          method: "GET",
          routePath: REDEEM_ROUTE,
        });
        expect(check).toMatchObject({ fitsEdge: true, paramsAccepted: true });
        lengths.add(check.edgePathBytes);
        expect(await redeemFileDeliveryLink(tokenOf(link.downloadUrl))).toBe(
          url,
        );
      }),
      { numRuns: 200, seed: propertySeed() },
    );
    // One length for every link: nothing about the file reaches it.
    expect(lengths.size).toBe(1);
  });

  test("a delivery link under the longest mount stays far below the edge's path limit", async () => {
    const token = "A".repeat(FILE_DELIVERY_GRANT_LENGTH);
    const check = await checkBuiltUrl({
      url: fileDeliveryLink("https://app.example.test/api", token),
      apiBaseUrl: "https://app.example.test/api",
      method: "GET",
      routePath: REDEEM_ROUTE,
    });
    expect(check.paramsAccepted).toBe(true);
    expect(check.edgePathBytes).toBe(
      "/api/v1/file-content/delivery/".length + FILE_DELIVERY_GRANT_LENGTH,
    );
    expect(check.edgePathBytes).toBeLessThan(
      EDGE_REQUEST_LIMITS.uriPathBytes / 8,
    );
  });
});
