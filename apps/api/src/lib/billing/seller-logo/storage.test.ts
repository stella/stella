import { S3Client as AwsS3Client } from "@aws-sdk/client-s3";
import { Result } from "better-result";
import { afterEach, describe, expect, mock, test } from "bun:test";

import { SELLER_LOGO_REFUSAL_CODE } from "@stll/api-contract/seller-logo";

import { envBase } from "@/api/env-base";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import {
  resetAwsS3ClientForTesting,
  setTenantS3OperationHooksForTesting,
} from "@/api/lib/s3-presign";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";

import { rasterizeSvgLogo } from "./rasterize-svg";
import {
  pruneSellerLogos,
  readSellerLogo,
  sellerLogoKey,
  sellerLogoKeyCutoff,
} from "./storage";

const owner = () => ({
  organizationId: mintAuthProviderId<"organization">(),
  sellerProfileId: toSafeId<"sellerProfile">(Bun.randomUUIDv7()),
});

const keyFor = (logoOwner: ReturnType<typeof owner>) =>
  sellerLogoKey({
    ...logoOwner,
    uploadId: createSafeId<"sellerLogoUpload">(),
    format: "png",
  });

type TenantS3OperationHooks = Required<
  Parameters<typeof setTenantS3OperationHooksForTesting>[0]
>;

const client = new AwsS3Client({
  credentials: { accessKeyId: "test", secretAccessKey: "test" },
  region: "us-east-1",
});

afterEach(() => {
  resetAwsS3ClientForTesting();
});

describe("seller logo keys", () => {
  test("sort by when their uploads were opened, and the cutoff after all of them", () => {
    const logoOwner = owner();
    const keys = Array.from({ length: 20 }, () => keyFor(logoOwner));
    expect(keys.toSorted()).toEqual(keys);
    const cutoff = sellerLogoKeyCutoff(logoOwner);
    expect(keys.every((key) => key < cutoff)).toBe(true);
    expect(keyFor(logoOwner) > cutoff).toBe(true);
  });

  test("stay under the organization's prefix, which the row check requires", () => {
    const logoOwner = owner();
    expect(keyFor(logoOwner).startsWith(`${logoOwner.organizationId}/`)).toBe(
      true,
    );
  });
});

describe("pruning seller logos", () => {
  const stored = (store: ReturnType<typeof startFakeS3>) =>
    [...store.objects.keys()]
      .map((id) => id.slice(envBase.S3_BUCKET.length + 1))
      .toSorted();

  test("keeps the current logo and later uploads, deletes the older ones", async () => {
    const store = startFakeS3();
    try {
      const logoOwner = owner();
      const [older, current, later] = [
        keyFor(logoOwner),
        keyFor(logoOwner),
        keyFor(logoOwner),
      ];
      const otherProfile = keyFor(owner());
      for (const key of [older, current, later, otherProfile]) {
        store.put(envBase.S3_BUCKET, key, "logo", "image/png");
      }
      await pruneSellerLogos({
        ...logoOwner,
        readCurrent: async () => Result.ok(current),
        through: current,
      });
      expect(stored(store)).toEqual([current, later, otherProfile].toSorted());
    } finally {
      store.stop();
    }
  });

  test("after a removal, deletes every logo opened before the cutoff", async () => {
    const store = startFakeS3();
    try {
      const logoOwner = owner();
      const before = [keyFor(logoOwner), keyFor(logoOwner)];
      const cutoff = sellerLogoKeyCutoff(logoOwner);
      const after = keyFor(logoOwner);
      for (const key of [...before, after]) {
        store.put(envBase.S3_BUCKET, key, "logo", "image/png");
      }
      await pruneSellerLogos({
        ...logoOwner,
        readCurrent: async () => Result.ok(null),
        through: cutoff,
      });
      expect(stored(store)).toEqual([after]);
    } finally {
      store.stop();
    }
  });

  test("keeps the logo the row names when it is read, though it sorts before the cutoff", async () => {
    const store = startFakeS3();
    try {
      const logoOwner = owner();
      const [older, storedMeanwhile] = [keyFor(logoOwner), keyFor(logoOwner)];
      const cutoff = sellerLogoKeyCutoff(logoOwner);
      for (const key of [older, storedMeanwhile]) {
        store.put(envBase.S3_BUCKET, key, "logo", "image/png");
      }
      // A store that opened its upload before a removal commits after it:
      // the row names that logo by the time the prune reads it.
      await pruneSellerLogos({
        ...logoOwner,
        readCurrent: async () => Result.ok(storedMeanwhile),
        through: cutoff,
      });
      expect(stored(store)).toEqual([storedMeanwhile]);
    } finally {
      store.stop();
    }
  });

  test("deletes nothing when the row cannot be read", async () => {
    const store = startFakeS3();
    try {
      const logoOwner = owner();
      const [older, current] = [keyFor(logoOwner), keyFor(logoOwner)];
      for (const key of [older, current]) {
        store.put(envBase.S3_BUCKET, key, "logo", "image/png");
      }
      await pruneSellerLogos({
        ...logoOwner,
        readCurrent: async () => Result.err("database unavailable"),
        through: current,
      });
      expect(stored(store)).toEqual([older, current].toSorted());
    } finally {
      store.stop();
    }
  });

  test("a storage failure leaves the objects for the next change and does not throw", async () => {
    const store = startFakeS3();
    try {
      const logoOwner = owner();
      const [older, current] = [keyFor(logoOwner), keyFor(logoOwner)];
      for (const key of [older, current]) {
        store.put(envBase.S3_BUCKET, key, "logo", "image/png");
      }
      // Every attempt fails, the client's own retries included.
      store.failNext({
        method: "LIST",
        code: "InternalError",
        status: 500,
        times: 20,
      });
      await pruneSellerLogos({
        ...logoOwner,
        readCurrent: async () => Result.ok(current),
        through: current,
      });
      expect(stored(store)).toEqual([older, current].toSorted());
    } finally {
      store.stop();
    }
  });
});

describe("reading a seller logo to print", () => {
  const installRead = (readObject: TenantS3OperationHooks["readObject"]) => {
    const hook = mock(readObject);
    setTenantS3OperationHooksForTesting({
      readObject: hook,
      resolveClient: async () => client,
    });
    return hook;
  };

  test("a profile without a logo prints none", async () => {
    const hook = installRead(async () => new Uint8Array());
    const organizationId = mintAuthProviderId<"organization">();
    expect(
      (
        await readSellerLogo(organizationId, {
          logoS3Key: null,
          logoFormat: null,
        })
      ).unwrap(),
    ).toBeNull();
    expect(hook).not.toHaveBeenCalled();
  });

  test("reads the stored logo and its pixel size inside the organization's scope", async () => {
    const stored = (
      await rasterizeSvgLogo(
        new TextEncoder().encode(
          '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="10"><rect width="30" height="10"/></svg>',
        ),
      )
    ).unwrap();
    const hook = installRead(async () => stored.png);
    const logoOwner = owner();
    const key = keyFor(logoOwner);
    const logo = (
      await readSellerLogo(logoOwner.organizationId, {
        logoS3Key: key,
        logoFormat: "png",
      })
    ).unwrap();
    expect(logo).toEqual({
      format: "png",
      bytes: stored.png,
      widthPx: stored.widthPx,
      heightPx: stored.heightPx,
    });
    expect(hook.mock.calls.at(0)?.[1].input).toEqual({
      Bucket: envBase.S3_BUCKET,
      Key: key,
    });
  });

  test("a stored logo whose header does not read refuses the render with a next step", async () => {
    installRead(async () => new Uint8Array([1, 2, 3]));
    const logoOwner = owner();
    const result = await readSellerLogo(logoOwner.organizationId, {
      logoS3Key: keyFor(logoOwner),
      logoFormat: "png",
    });
    expect(result.isErr() && result.error.code).toBe(
      SELLER_LOGO_REFUSAL_CODE.unreadable,
    );
    expect(result.isErr() && result.error.hint).toContain(
      "upload the logo again",
    );
  });

  test("an unreadable stored logo refuses the render with a next step", async () => {
    installRead(async () => {
      throw new Error("NoSuchKey");
    });
    const logoOwner = owner();
    const result = await readSellerLogo(logoOwner.organizationId, {
      logoS3Key: keyFor(logoOwner),
      logoFormat: "png",
    });
    expect(result.isErr() && result.error.code).toBe(
      SELLER_LOGO_REFUSAL_CODE.unreadable,
    );
    expect(result.isErr() && result.error.hint).toContain(
      "upload the logo again",
    );
  });
});
