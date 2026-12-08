import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import * as v from "valibot";

import { FILE_PART_MAX_INDEX } from "@stll/api-contract/file-parts";

import { toSafeId } from "@/api/lib/branded-types";
import { AUTH_PROVIDER_ID_PATTERN } from "@/api/lib/safe-id-boundaries";

import {
  checkFileContentGrant,
  createFileContentGrant,
  FILE_CONTENT_GRANT_TTL_MS,
  fileContentGrantParam,
} from "./file-content-grant";

const NOW = 1_800_000_000_000;
const KEY = new Uint8Array(32).fill(7);
const ROOT_SECRET = "r".repeat(32);
const keys = { key: KEY, rootSigned: null };
const subject = {
  fieldId: toSafeId<"field">("019e7000-0000-7000-8000-000000000101"),
  organizationId: toSafeId<"organization">("organization-a"),
  purpose: "download" as const,
  userId: toSafeId<"user">("user-a"),
  workspaceId: toSafeId<"workspace">("019e7000-0000-7000-8000-000000000102"),
};

/** A grant signed by hand, so a test can pick its format, key and expiry. */
const signed = ({
  expiresAt,
  key,
  version,
}: {
  expiresAt: number;
  key: Uint8Array | string;
  version: string;
}): string => {
  const payload = Buffer.from(
    JSON.stringify({ ...subject, expiresAt }),
  ).toString("base64url");
  const signature = createHmac("sha256", key)
    .update(`${version}.${payload}`)
    .digest("base64url");
  return `${version}.${payload}.${signature}`;
};

describe("file content grants", () => {
  test("round-trips the bound subject until its deadline", () => {
    const grant = createFileContentGrant({
      ...subject,
      now: NOW,
      key: KEY,
    });

    expect(
      checkFileContentGrant({
        grant,
        now: NOW + FILE_CONTENT_GRANT_TTL_MS,
        ...keys,
      }),
    ).toEqual({
      status: "valid",
      grant: {
        ...subject,
        part: null,
        expiresAt: NOW + FILE_CONTENT_GRANT_TTL_MS,
      },
    });
  });

  test("binds a part of the file, which a check returns as it was granted", () => {
    const part = { kind: "attachment", index: 3 } as const;
    const grant = createFileContentGrant({
      ...subject,
      part,
      now: NOW,
      key: KEY,
    });

    expect(checkFileContentGrant({ grant, now: NOW, ...keys })).toEqual({
      status: "valid",
      grant: { ...subject, part, expiresAt: NOW + FILE_CONTENT_GRANT_TTL_MS },
    });
  });

  test("issues and redeems a grant for the widest subject the ids admit", () => {
    const widestAuthId = "a".repeat(128);
    expect(AUTH_PROVIDER_ID_PATTERN.test(widestAuthId)).toBe(true);
    expect(AUTH_PROVIDER_ID_PATTERN.test(`${widestAuthId}a`)).toBe(false);
    const part = {
      kind: "attachment",
      index: FILE_PART_MAX_INDEX,
      within: {
        kind: "attachment",
        index: FILE_PART_MAX_INDEX,
        within: {
          kind: "attachment",
          index: FILE_PART_MAX_INDEX,
          within: { kind: "attachment", index: FILE_PART_MAX_INDEX },
        },
      },
    } as const;
    const widest = {
      ...subject,
      organizationId: toSafeId<"organization">(widestAuthId),
      purpose: "native-display" as const,
      userId: toSafeId<"user">(widestAuthId),
    };
    const grant = createFileContentGrant({
      ...widest,
      part,
      now: Number.MAX_SAFE_INTEGER - FILE_CONTENT_GRANT_TTL_MS,
      key: KEY,
    });

    expect(v.is(fileContentGrantParam, grant)).toBe(true);
    expect(
      checkFileContentGrant({
        grant,
        now: Number.MAX_SAFE_INTEGER - FILE_CONTENT_GRANT_TTL_MS,
        ...keys,
      }),
    ).toEqual({
      status: "valid",
      grant: { ...widest, part, expiresAt: Number.MAX_SAFE_INTEGER },
    });
  });

  test("refuses to issue a grant its route would not admit", () => {
    expect(() =>
      createFileContentGrant({
        ...subject,
        userId: toSafeId<"user">("a".repeat(600)),
        now: NOW,
        key: KEY,
      }),
    ).toThrow("File content grant payload exceeds its maximum length");
  });

  test("refuses a signed grant whose part is not a part address", () => {
    const payload = Buffer.from(
      JSON.stringify({
        ...subject,
        part: "attachment:-1",
        expiresAt: NOW + 1000,
      }),
    ).toString("base64url");
    const signature = createHmac("sha256", KEY)
      .update(`fc2.${payload}`)
      .digest("base64url");

    expect(
      checkFileContentGrant({
        grant: `fc2.${payload}.${signature}`,
        now: NOW,
        ...keys,
      }),
    ).toEqual({ status: "invalid" });
  });

  test("rejects expiry and tampering without exposing the subject", () => {
    const grant = createFileContentGrant({
      ...subject,
      now: NOW,
      key: KEY,
    });

    expect(
      checkFileContentGrant({
        grant,
        now: NOW + FILE_CONTENT_GRANT_TTL_MS + 1,
        ...keys,
      }),
    ).toEqual({ status: "expired" });
    expect(
      checkFileContentGrant({
        grant: `${grant.slice(0, -1)}x`,
        now: NOW,
        ...keys,
      }),
    ).toEqual({ status: "invalid" });
  });

  test("honors a shorter session-bound expiry without extending the default", () => {
    const expiresAt = NOW + 45_000;
    const grant = createFileContentGrant({
      ...subject,
      expiresAt,
      now: NOW,
      key: KEY,
    });

    expect(checkFileContentGrant({ grant, now: expiresAt, ...keys })).toEqual({
      status: "valid",
      grant: { ...subject, part: null, expiresAt },
    });
    expect(
      checkFileContentGrant({ grant, now: expiresAt + 1, ...keys }),
    ).toEqual({
      status: "expired",
    });
    expect(() =>
      createFileContentGrant({
        ...subject,
        expiresAt: NOW + FILE_CONTENT_GRANT_TTL_MS + 1,
        now: NOW,
        key: KEY,
      }),
    ).toThrow("File content grant expiry must be within its maximum TTL");
  });

  test("refuses a grant signed with another key", () => {
    const grant = createFileContentGrant({
      ...subject,
      now: NOW,
      key: new Uint8Array(32).fill(8),
    });

    expect(checkFileContentGrant({ grant, now: NOW, ...keys })).toEqual({
      status: "invalid",
    });
  });

  test("refuses a correctly signed grant that outlives the maximum TTL", () => {
    const grant = signed({
      key: KEY,
      version: "fc2",
      expiresAt: NOW + FILE_CONTENT_GRANT_TTL_MS + 1,
    });

    expect(checkFileContentGrant({ grant, now: NOW, ...keys })).toEqual({
      status: "invalid",
    });
  });

  describe("grants the previous release signed with the auth secret", () => {
    const rootSigned = { secret: ROOT_SECRET };
    const issuedBefore = signed({
      key: ROOT_SECRET,
      version: "fc1",
      expiresAt: NOW + 60_000,
    });

    test("are redeemable inside the window they were issued for", () => {
      expect(
        checkFileContentGrant({
          grant: issuedBefore,
          now: NOW,
          key: KEY,
          rootSigned,
        }),
      ).toMatchObject({ status: "valid" });
    });

    test("are refused once the window is closed", () => {
      expect(
        checkFileContentGrant({
          grant: issuedBefore,
          now: NOW,
          key: KEY,
          rootSigned: null,
        }),
      ).toEqual({ status: "invalid" });
    });

    test("issued after the window opened stay redeemable while it is open", () => {
      const issuedAfterStart = signed({
        key: ROOT_SECRET,
        version: "fc1",
        expiresAt: NOW + FILE_CONTENT_GRANT_TTL_MS,
      });

      expect(
        checkFileContentGrant({
          grant: issuedAfterStart,
          now: NOW + 1000,
          key: KEY,
          rootSigned,
        }),
      ).toMatchObject({ status: "valid" });
    });

    test("never verify a current-format grant with the auth secret", () => {
      const relabelled = signed({
        key: ROOT_SECRET,
        version: "fc2",
        expiresAt: NOW + 60_000,
      });

      expect(
        checkFileContentGrant({
          grant: relabelled,
          now: NOW,
          key: KEY,
          rootSigned,
        }),
      ).toEqual({ status: "invalid" });
    });
  });
});
