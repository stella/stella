import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import nodePath from "node:path";

import { createSha256 } from "@stll/sha256/node";

import {
  assertPublishedObject,
  assertRecordingSourceMatches,
  assetObjectKey,
  assetUrl,
  changedRecordingAssets,
  CHANGELOG_MEDIA_PUBLIC_DIR,
  checkProductMedia,
  hashProductRecordingArtifacts,
  PRODUCT_MEDIA_BASE_URL,
  PRODUCT_MEDIA_MANIFEST_PATH,
  PRODUCT_MEDIA_PUBLIC_DIR,
  PRODUCT_RECORDINGS_DIR,
  type ProductMediaAsset,
  productMediaPutObjectArgs,
  recordingArtifactPaths,
  resolveProductMediaCacheDir,
  syncProductMedia,
  validateProductMediaManifest,
  writeProductMediaManifest,
} from "./product-media";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(
        async (directory) =>
          await rm(directory, { force: true, recursive: true }),
      ),
  );
});

const VIDEO = {
  bytes: 12,
  contentType: "video/mp4" as const,
  path: "media/products/story-editor.mp4",
  sha256: "a".repeat(64),
};
const POSTER = {
  bytes: 8,
  contentType: "image/jpeg" as const,
  path: "media/products/story-editor-poster.jpg",
  sha256: "b".repeat(64),
};
const SCREENSHOT = {
  bytes: 9,
  contentType: "image/png" as const,
  path: "media/changelog/sign-in.png",
  sha256: "d".repeat(64),
};
const DEMO = {
  bytes: 10,
  contentType: "video/mp4" as const,
  path: "media/changelog/sign-in-demo.mp4",
  sha256: "e".repeat(64),
};
const MANIFEST = {
  assets: [VIDEO, POSTER],
  baseUrl: "https://downloads.example.com/landing/product-media/v1",
  changelogAssets: [SCREENSHOT, DEMO],
  recordings: [
    {
      artifactsHash: "c".repeat(64),
      captureId: "editor",
      theme: "light" as const,
    },
  ],
  version: 1 as const,
};

/** What a refused operation reports; empty when it was not refused. */
const failureMessage = async (operation: Promise<void>): Promise<string> =>
  await operation
    .then(() => "")
    .catch((error: unknown) => (error instanceof Error ? error.message : ""));

describe("product media manifest", () => {
  test("only stages new immutable recording objects", () => {
    expect(changedRecordingAssets(MANIFEST, MANIFEST)).toEqual([]);
    const revised = { ...VIDEO, sha256: "f".repeat(64) };
    expect(
      changedRecordingAssets(MANIFEST, {
        ...MANIFEST,
        assets: [revised, POSTER],
        changelogAssets: [],
      }),
    ).toEqual([revised]);
  });

  test("derives immutable object keys and URLs from content hashes", () => {
    const manifest = validateProductMediaManifest(MANIFEST);
    expect(assetObjectKey(VIDEO)).toBe(
      `landing/product-media/v1/${"a".repeat(64)}.mp4`,
    );
    expect(assetUrl(manifest, POSTER)).toBe(
      `https://downloads.example.com/landing/product-media/v1/${"b".repeat(64)}.jpg`,
    );
  });

  test("maps light and dark recording pairs to their public paths", () => {
    expect(recordingArtifactPaths("editor", "light")).toEqual([
      "media/products/story-editor.mp4",
      "media/products/story-editor-poster.jpg",
    ]);
    expect(recordingArtifactPaths("editor", "dark")).toEqual([
      "media/products/story-editor-dark.mp4",
      "media/products/story-editor-dark-poster.jpg",
    ]);
  });

  test("rejects traversal and non-TLS remote origins", () => {
    expect(() =>
      validateProductMediaManifest({
        ...MANIFEST,
        assets: [{ ...VIDEO, path: "media/products/../../secret.mp4" }, POSTER],
      }),
    ).toThrow("malformed");
    expect(() =>
      validateProductMediaManifest({
        ...MANIFEST,
        baseUrl: "http://downloads.example.com/assets",
      }),
    ).toThrow("malformed");
  });

  test("requires every recording to have exactly one video and poster", () => {
    expect(() =>
      validateProductMediaManifest({ ...MANIFEST, assets: [VIDEO] }),
    ).toThrow("missing");
    expect(() =>
      validateProductMediaManifest({
        ...MANIFEST,
        assets: [
          VIDEO,
          POSTER,
          { ...POSTER, path: "media/products/story-extra-poster.jpg" },
        ],
      }),
    ).toThrow("pair every video");
  });

  test("holds recordings and changelog media, each to its own rules", () => {
    const manifest = validateProductMediaManifest(MANIFEST);
    expect(manifest.assets).toEqual([VIDEO, POSTER]);
    // A changelog video needs no poster.
    expect(manifest.changelogAssets).toEqual([SCREENSHOT, DEMO]);
    expect(assetObjectKey(SCREENSHOT)).toBe(
      `landing/product-media/v1/${"d".repeat(64)}.png`,
    );
    const malformed: unknown[] = [
      { ...MANIFEST, assets: [VIDEO, POSTER, DEMO], changelogAssets: [] },
      { ...MANIFEST, changelogAssets: [VIDEO] },
      { ...MANIFEST, changelogAssets: undefined },
      {
        ...MANIFEST,
        changelogAssets: [{ ...DEMO, path: "media/changelog/../secret.mp4" }],
      },
    ];
    for (const value of malformed) {
      expect(() => validateProductMediaManifest(value)).toThrow("malformed");
    }
  });

  test("ties the content type to the file extension", () => {
    expect(() =>
      validateProductMediaManifest({
        ...MANIFEST,
        changelogAssets: [{ ...SCREENSHOT, contentType: "image/jpeg" }],
      }),
    ).toThrow("wrong content type");
    const args = productMediaPutObjectArgs({
      asset: SCREENSHOT,
      bucket: "media-bucket",
      digestBase64: "digest",
      key: assetObjectKey(SCREENSHOT),
      localPath: "/tmp/sign-in.png",
    });
    expect(args.at(args.indexOf("--content-type") + 1)).toBe("image/png");
  });

  test("rejects recordings omitted from or orphaned in the object manifest", () => {
    expect(() =>
      assertRecordingSourceMatches(MANIFEST, [
        { captureId: "editor", theme: "light" },
        { captureId: "workspace", theme: "dark" },
      ]),
    ).toThrow("does not match recordings-manifest.json");
    expect(() => assertRecordingSourceMatches(MANIFEST, [])).toThrow(
      "does not match recordings-manifest.json",
    );
    expect(() =>
      assertRecordingSourceMatches(MANIFEST, [
        { captureId: "editor", theme: "light" },
      ]),
    ).not.toThrow();
  });

  test("hydrates by checksum and repairs a changed local copy from cache", async () => {
    const rootDir = await mkdtemp(nodePath.join(tmpdir(), "product-media-"));
    temporaryDirectories.push(rootDir);
    execFileSync("git", ["init", "--quiet"], {
      maxBuffer: 2 ** 30,
      cwd: rootDir,
    });
    const videoBytes = Buffer.from("video bytes");
    const posterBytes = Buffer.from("poster bytes");
    const videoSha256 = createSha256().update(videoBytes).digest("hex");
    const posterSha256 = createSha256().update(posterBytes).digest("hex");
    const screenshotBytes = Buffer.from("screenshot bytes");
    const screenshotSha256 = createSha256()
      .update(screenshotBytes)
      .digest("hex");
    const assets = [
      { ...VIDEO, bytes: videoBytes.length, sha256: videoSha256 },
      { ...POSTER, bytes: posterBytes.length, sha256: posterSha256 },
    ];
    const payloads = new Map([
      [`/${videoSha256}.mp4`, videoBytes],
      [`/${posterSha256}.jpg`, posterBytes],
      [`/${screenshotSha256}.png`, screenshotBytes],
    ]);
    let requests = 0;
    const server = Bun.serve({
      fetch(request) {
        requests += 1;
        const payload = payloads.get(new URL(request.url).pathname);
        return payload
          ? new Response(payload, {
              headers: { "content-length": String(payload.length) },
            })
          : new Response("missing", { status: 404 });
      },
      port: 0,
    });
    try {
      const manifest = {
        ...MANIFEST,
        assets,
        baseUrl: `http://127.0.0.1:${String(server.port)}`,
        changelogAssets: [
          {
            ...SCREENSHOT,
            bytes: screenshotBytes.length,
            sha256: screenshotSha256,
          },
        ],
      };
      const manifestPath = nodePath.join(rootDir, PRODUCT_MEDIA_MANIFEST_PATH);
      await mkdir(nodePath.dirname(manifestPath), { recursive: true });
      await writeFile(manifestPath, JSON.stringify(manifest));

      await syncProductMedia(rootDir);
      const videoPath = nodePath.join(
        rootDir,
        PRODUCT_RECORDINGS_DIR,
        "story-editor.mp4",
      );
      const publicCopy = nodePath.join(
        rootDir,
        PRODUCT_MEDIA_PUBLIC_DIR,
        "story-editor.mp4",
      );
      expect(await readFile(videoPath)).toEqual(videoBytes);
      expect(
        await readFile(
          nodePath.join(rootDir, "apps/landing/public", SCREENSHOT.path),
        ),
      ).toEqual(screenshotBytes);
      expect(requests).toBe(3);

      await writeFile(videoPath, "changed");
      await Bun.write(publicCopy, videoBytes);
      await syncProductMedia(rootDir);
      expect(await readFile(videoPath)).toEqual(videoBytes);
      expect(await Bun.file(publicCopy).exists()).toBe(false);
      expect(requests).toBe(3);
    } finally {
      await server.stop(true);
    }
  });

  test.each([
    {
      expected: "downloaded checksum does not match manifest",
      name: "different bytes of the pinned size",
      respond: () => new Response("y".repeat(SCREENSHOT.bytes)),
    },
    {
      expected: "returned HTTP 404",
      name: "an object that was never published",
      respond: () => new Response("missing", { status: 404 }),
    },
  ])("refuses $name and hydrates nothing", async ({ expected, respond }) => {
    const rootDir = await mkdtemp(nodePath.join(tmpdir(), "product-media-"));
    temporaryDirectories.push(rootDir);
    const server = Bun.serve({ fetch: respond, port: 0 });
    try {
      const manifestPath = nodePath.join(rootDir, PRODUCT_MEDIA_MANIFEST_PATH);
      await mkdir(nodePath.dirname(manifestPath), { recursive: true });
      await writeFile(
        manifestPath,
        JSON.stringify({
          ...MANIFEST,
          assets: [],
          baseUrl: `http://127.0.0.1:${String(server.port)}`,
          changelogAssets: [SCREENSHOT],
          recordings: [],
        }),
      );
      const failure = await failureMessage(syncProductMedia(rootDir));
      expect(failure).toStartWith(`${SCREENSHOT.path}: `);
      expect(failure).toContain(expected);
      expect(
        await Bun.file(
          nodePath.join(rootDir, "apps/landing/public", SCREENSHOT.path),
        ).exists(),
      ).toBe(false);
    } finally {
      await server.stop(true);
    }
  });

  test("uses a project-local cache when Git metadata is unavailable", async () => {
    const rootDir = await mkdtemp(nodePath.join(tmpdir(), "product-media-"));
    temporaryDirectories.push(rootDir);

    expect(resolveProductMediaCacheDir(rootDir)).toBe(
      nodePath.join(rootDir, ".cache/product-media-v1"),
    );
  });

  test("pins upload checksum, cache policy, and server-side encryption", () => {
    const digestBase64 = Buffer.from(VIDEO.sha256, "hex").toBase64();
    const args = productMediaPutObjectArgs({
      asset: VIDEO,
      bucket: "media-bucket",
      digestBase64,
      key: assetObjectKey(VIDEO),
      localPath: "/tmp/video.mp4",
    });
    expect(args).toContain("public, max-age=31536000, immutable");
    expect(args).toContain(digestBase64);
    expect(args).toContain("--if-none-match");
    expect(args).toContain("AES256");
    expect(() =>
      assertPublishedObject(
        JSON.stringify({
          ChecksumSHA256: digestBase64,
          ContentLength: VIDEO.bytes,
          ServerSideEncryption: "AES256",
        }),
        VIDEO,
        digestBase64,
      ),
    ).not.toThrow();
    expect(() =>
      assertPublishedObject(
        JSON.stringify({
          ChecksumSHA256: "wrong",
          ContentLength: VIDEO.bytes,
          ServerSideEncryption: "AES256",
        }),
        VIDEO,
        digestBase64,
      ),
    ).toThrow("does not match");
  });
});

describe("manifest regeneration", () => {
  const pinnedAsset = (
    path: string,
    contentType: ProductMediaAsset["contentType"],
    text: string,
  ): ProductMediaAsset => ({
    bytes: Buffer.byteLength(text),
    contentType,
    path,
    sha256: createSha256().update(text).digest("hex"),
  });
  const FILES = {
    [VIDEO.path]: "pinned video",
    [POSTER.path]: "pinned poster",
    [SCREENSHOT.path]: "pinned screenshot",
    [DEMO.path]: "pinned demo",
  };

  /** A checkout whose manifest pins FILES, with only `local` files on disk. */
  const checkout = async (local: Readonly<Record<string, string>>) => {
    const rootDir = await mkdtemp(nodePath.join(tmpdir(), "product-media-"));
    temporaryDirectories.push(rootDir);
    const recordingsDir = nodePath.join(rootDir, PRODUCT_RECORDINGS_DIR);
    const writeMedia = async (files: Readonly<Record<string, string>>) =>
      await Promise.all(
        Object.entries(files).map(
          async ([path, text]) =>
            await Bun.write(
              path.startsWith("media/products/")
                ? nodePath.join(recordingsDir, nodePath.basename(path))
                : nodePath.join(rootDir, "apps/landing/public", path),
              text,
            ),
        ),
      );
    await writeMedia(FILES);
    const manifest = {
      assets: [
        pinnedAsset(POSTER.path, "image/jpeg", FILES[POSTER.path] ?? ""),
        pinnedAsset(VIDEO.path, "video/mp4", FILES[VIDEO.path] ?? ""),
      ],
      baseUrl: PRODUCT_MEDIA_BASE_URL,
      changelogAssets: [
        pinnedAsset(DEMO.path, "video/mp4", FILES[DEMO.path] ?? ""),
        pinnedAsset(SCREENSHOT.path, "image/png", FILES[SCREENSHOT.path] ?? ""),
      ],
      recordings: [
        {
          artifactsHash: await hashProductRecordingArtifacts(
            recordingsDir,
            "editor",
            "light",
          ),
          captureId: "editor",
          theme: "light",
        },
      ],
      version: 1,
    };
    const manifestPath = nodePath.join(rootDir, PRODUCT_MEDIA_MANIFEST_PATH);
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    await rm(nodePath.join(rootDir, "apps/landing/public/media"), {
      recursive: true,
    });
    await rm(recordingsDir, { recursive: true });
    await Bun.write(
      nodePath.join(
        rootDir,
        PRODUCT_MEDIA_PUBLIC_DIR,
        "recordings-manifest.json",
      ),
      JSON.stringify({ entries: [{ captureId: "editor", theme: "light" }] }),
    );
    await writeMedia(local);
    const read = async () => await readFile(manifestPath, "utf-8");
    return { manifest, read, rootDir };
  };

  const paths = Object.keys(FILES);
  const subsets = Array.from({ length: 2 ** paths.length }, (_, mask) =>
    paths.filter((_path, index) => Math.floor(mask / 2 ** index) % 2 === 1),
  );

  test("is a fixed point for every subset of hydrated files", async () => {
    for (const subset of subsets) {
      const { read, rootDir } = await checkout(
        Object.fromEntries(subset.map((path) => [path, FILES[path] ?? ""])),
      );
      const before = await read();
      await checkProductMedia(rootDir);
      await writeProductMediaManifest(rootDir);
      expect(await read()).toBe(before);
    }
  });

  test("new changelog media joins without touching recordings", async () => {
    const path = "media/changelog/new-panel.png";
    const { manifest, read, rootDir } = await checkout({ [path]: "panel" });
    expect(await failureMessage(checkProductMedia(rootDir))).toContain(
      `does not match local media (${path}); run \`bun run marketing:media:manifest\``,
    );
    await writeProductMediaManifest(rootDir);
    const written = validateProductMediaManifest(JSON.parse(await read()));
    expect(written.assets).toEqual(manifest.assets);
    expect(written.changelogAssets).toEqual([
      pinnedAsset(path, "image/png", "panel"),
      ...manifest.changelogAssets,
    ]);
  });

  test("a new recording keeps changelog media that is not hydrated", async () => {
    const { manifest, read, rootDir } = await checkout({
      [VIDEO.path]: "new video",
      [POSTER.path]: "new poster",
    });
    await writeProductMediaManifest(rootDir);
    const written = validateProductMediaManifest(JSON.parse(await read()));
    expect(written.changelogAssets).toEqual(manifest.changelogAssets);
    expect(written.assets).toEqual([
      pinnedAsset(POSTER.path, "image/jpeg", "new poster"),
      pinnedAsset(VIDEO.path, "video/mp4", "new video"),
    ]);
    expect(written.recordings).not.toEqual(manifest.recordings);
  });

  test("refuses a changed recording without its pair", async () => {
    const { rootDir } = await checkout({ [VIDEO.path]: "new video" });
    expect(await failureMessage(writeProductMediaManifest(rootDir))).toContain(
      `${POSTER.path} is not on this machine`,
    );
  });

  test("refuses changelog files it cannot serve", async () => {
    const { rootDir } = await checkout({
      "media/changelog/New Panel.gif": "gif",
    });
    expect(
      await readdir(nodePath.join(rootDir, CHANGELOG_MEDIA_PUBLIC_DIR)),
    ).toEqual(["New Panel.gif"]);
    expect(await failureMessage(writeProductMediaManifest(rootDir))).toContain(
      "New Panel.gif: changelog media is an .mp4 or .png file",
    );
  });
});
