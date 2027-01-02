#!/usr/bin/env bun

import { panic } from "better-result";
import { spawnSync } from "node:child_process";
import { constants as fsConstants, existsSync, readFileSync } from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import nodePath from "node:path";

import { compareCodeUnit } from "@stll/collation";
import { createSha256 } from "@stll/sha256/bun";
import type { Sha256Hasher } from "@stll/sha256/types";

const ROOT_DIR = nodePath.resolve(import.meta.dirname, "..");
export const PRODUCT_MEDIA_MANIFEST_PATH =
  "apps/landing/product-media-manifest.json";
const LANDING_PUBLIC_DIR = "apps/landing/public";
export const PRODUCT_MEDIA_PUBLIC_DIR = `${LANDING_PUBLIC_DIR}/media/products`;
export const CHANGELOG_MEDIA_PUBLIC_DIR = `${LANDING_PUBLIC_DIR}/media/changelog`;
// Recordings are bundler assets, not public files: the landing build names
// each one by its content (apps/landing/src/data/product-recordings.ts).
const LANDING_SOURCE_DIR = "apps/landing/src";
export const PRODUCT_RECORDINGS_DIR = `${LANDING_SOURCE_DIR}/media/products`;
export const PRODUCT_MEDIA_BASE_URL =
  "https://downloads.stll.app/landing/product-media/v1";
export const PRODUCT_MEDIA_OBJECT_PREFIX = "landing/product-media/v1";

const SHA_256_PATTERN = /^[0-9a-f]{64}$/u;
const RECORDING_PATH_PATTERN =
  /^media\/products\/story-[a-z0-9-]+(?:-poster)?\.(?:jpg|mp4)$/u;
const CHANGELOG_PATH_PATTERN =
  /^media\/changelog\/[a-z0-9][a-z0-9-]*\.(?:mp4|png)$/u;
const CONTENT_TYPES = {
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".png": "image/png",
} as const;
const MAX_ASSET_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_CONCURRENCY = 4;
const DOWNLOAD_ATTEMPTS = 3;

type SpawnResult = {
  status: number | null;
  stderr: string;
  stdout: string;
};

class ProductMediaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductMediaError";
  }
}

type ContentType = (typeof CONTENT_TYPES)[keyof typeof CONTENT_TYPES];

export type ProductMediaAsset = {
  bytes: number;
  contentType: ContentType;
  path: string;
  sha256: string;
};

export type ProductMediaRecording = {
  artifactsHash: string;
  captureId: string;
  theme: "dark" | "light";
};

export type ProductMediaManifest = {
  /** One video and one poster for each entry of `recordings`. */
  assets: readonly ProductMediaAsset[];
  baseUrl: string;
  /** Screenshots and videos that docs/changelog notes embed, each on its own. */
  changelogAssets: readonly ProductMediaAsset[];
  recordings: readonly ProductMediaRecording[];
  version: 1;
};

type RecordingManifestEntry = {
  captureId: string;
  theme: "dark" | "light";
};

export const assertRecordingSourceMatches = (
  manifest: ProductMediaManifest,
  entries: readonly RecordingManifestEntry[],
): void => {
  const sourceKeys = entries
    .map((entry) => `${entry.captureId}:${entry.theme}`)
    .toSorted();
  const manifestKeys = manifest.recordings
    .map((recording) => `${recording.captureId}:${recording.theme}`)
    .toSorted();
  if (JSON.stringify(sourceKeys) !== JSON.stringify(manifestKeys)) {
    throw new ProductMediaError(
      `${PRODUCT_MEDIA_MANIFEST_PATH} does not match recordings-manifest.json; regenerate it`,
    );
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isSafeBaseUrl = (value: string): boolean => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const isLoopback =
    url.hostname === "127.0.0.1" || url.hostname === "localhost";
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopback);
};

const contentTypeOf = (path: string): ContentType | undefined => {
  const extension = nodePath.extname(path);
  return extension === ".jpg" || extension === ".mp4" || extension === ".png"
    ? CONTENT_TYPES[extension]
    : undefined;
};

const isAsset = (value: unknown): value is ProductMediaAsset =>
  isRecord(value) &&
  typeof value["path"] === "string" &&
  typeof value["sha256"] === "string" &&
  SHA_256_PATTERN.test(value["sha256"]) &&
  typeof value["bytes"] === "number" &&
  Number.isSafeInteger(value["bytes"]) &&
  value["bytes"] > 0 &&
  value["bytes"] <= MAX_ASSET_BYTES &&
  Object.values(CONTENT_TYPES).some((type) => type === value["contentType"]);

const isRecordingAsset = (value: unknown): value is ProductMediaAsset =>
  isAsset(value) && RECORDING_PATH_PATTERN.test(value.path);

const isChangelogAsset = (value: unknown): value is ProductMediaAsset =>
  isAsset(value) && CHANGELOG_PATH_PATTERN.test(value.path);

/** Whether a repository path holds media that the manifest pins, not Git. */
export const isManifestMediaFile = (filePath: string): boolean =>
  filePath.startsWith(`${CHANGELOG_MEDIA_PUBLIC_DIR}/`) ||
  [LANDING_PUBLIC_DIR, LANDING_SOURCE_DIR].some(
    (directory) =>
      filePath.startsWith(`${directory}/`) &&
      RECORDING_PATH_PATTERN.test(filePath.slice(directory.length + 1)),
  );

/** Where a checkout keeps the file behind a manifest path. */
export const localMediaPath = (rootDir: string, path: string): string =>
  nodePath.join(
    rootDir,
    RECORDING_PATH_PATTERN.test(path) ? LANDING_SOURCE_DIR : LANDING_PUBLIC_DIR,
    path,
  );

const isRecording = (value: unknown): value is ProductMediaRecording =>
  isRecord(value) &&
  typeof value["captureId"] === "string" &&
  /^[a-z0-9-]+$/u.test(value["captureId"]) &&
  (value["theme"] === "dark" || value["theme"] === "light") &&
  typeof value["artifactsHash"] === "string" &&
  SHA_256_PATTERN.test(value["artifactsHash"]);

export const validateProductMediaManifest = (
  value: unknown,
): ProductMediaManifest => {
  if (
    !isRecord(value) ||
    value["version"] !== 1 ||
    typeof value["baseUrl"] !== "string" ||
    !isSafeBaseUrl(value["baseUrl"]) ||
    !Array.isArray(value["assets"]) ||
    !value["assets"].every(isRecordingAsset) ||
    !Array.isArray(value["changelogAssets"]) ||
    !value["changelogAssets"].every(isChangelogAsset) ||
    !Array.isArray(value["recordings"]) ||
    !value["recordings"].every(isRecording)
  ) {
    panic(`${PRODUCT_MEDIA_MANIFEST_PATH} is malformed`);
  }

  const assets = value["assets"];
  const changelogAssets = value["changelogAssets"];
  const recordings = value["recordings"];
  const paths = new Set<string>();
  for (const asset of [...assets, ...changelogAssets]) {
    if (paths.has(asset.path)) {
      panic(`${PRODUCT_MEDIA_MANIFEST_PATH} repeats asset path ${asset.path}`);
    }
    if (asset.contentType !== contentTypeOf(asset.path)) {
      panic(
        `${PRODUCT_MEDIA_MANIFEST_PATH} has the wrong content type for ${asset.path}`,
      );
    }
    paths.add(asset.path);
  }

  const recordingKeys = new Set<string>();
  for (const recording of recordings) {
    const key = `${recording.captureId}:${recording.theme}`;
    if (recordingKeys.has(key)) {
      panic(`${PRODUCT_MEDIA_MANIFEST_PATH} repeats recording ${key}`);
    }
    for (const path of recordingArtifactPaths(
      recording.captureId,
      recording.theme,
    )) {
      if (!paths.has(path)) {
        panic(
          `${PRODUCT_MEDIA_MANIFEST_PATH} recording ${key} is missing ${path}`,
        );
      }
    }
    recordingKeys.add(key);
  }

  if (recordings.length * 2 !== assets.length) {
    panic(
      `${PRODUCT_MEDIA_MANIFEST_PATH} must pair every video with one poster`,
    );
  }

  return {
    assets,
    baseUrl: value["baseUrl"],
    changelogAssets,
    recordings,
    version: 1,
  };
};

export const readProductMediaManifestSync = (
  rootDir = ROOT_DIR,
): ProductMediaManifest => {
  const path = nodePath.join(rootDir, PRODUCT_MEDIA_MANIFEST_PATH);
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  return validateProductMediaManifest(parsed);
};

const manifestAssets = (
  manifest: ProductMediaManifest,
): readonly ProductMediaAsset[] => [
  ...manifest.assets,
  ...manifest.changelogAssets,
];

export const assetObjectKey = (asset: ProductMediaAsset): string =>
  `${PRODUCT_MEDIA_OBJECT_PREFIX}/${asset.sha256}${nodePath.extname(asset.path)}`;

export const assetUrl = (
  manifest: ProductMediaManifest,
  asset: ProductMediaAsset,
): string =>
  `${manifest.baseUrl}/${asset.sha256}${nodePath.extname(asset.path)}`;

export const recordingArtifactPaths = (
  captureId: string,
  theme: "dark" | "light",
): readonly [string, string] => {
  const suffix = theme === "dark" ? "-dark" : "";
  const base = `media/products/story-${captureId}${suffix}`;
  return [`${base}.mp4`, `${base}-poster.jpg`];
};

export const recordingArtifactsHashFromManifest = (
  manifest: ProductMediaManifest,
  captureId: string,
  theme: "dark" | "light",
): string | undefined =>
  manifest.recordings.find(
    (recording) =>
      recording.captureId === captureId && recording.theme === theme,
  )?.artifactsHash;

export const hashProductMediaFile = async (path: string): Promise<string> =>
  createSha256()
    .update(await readFile(path))
    .digest("hex");

type UpdateRecordingArtifactDigestOptions = {
  hasher: Sha256Hasher;
  path: string;
  bytes: Uint8Array;
};

export const updateRecordingArtifactDigest = ({
  hasher,
  path,
  bytes,
}: UpdateRecordingArtifactDigestOptions) => {
  hasher.update(`${path}\0`);
  hasher.update(bytes);
};

export const hashProductRecordingArtifacts = async (
  recordingsDir: string,
  captureId: string,
  theme: "dark" | "light",
): Promise<string> => {
  const hasher = createSha256();
  const paths = recordingArtifactPaths(captureId, theme);
  const contents = await Promise.all(
    paths.map(
      async (path) =>
        await readFile(nodePath.join(recordingsDir, nodePath.basename(path))),
    ),
  );
  for (const [index, path] of paths.entries()) {
    const content = contents[index];
    if (content === undefined) {
      throw new ProductMediaError(`${path}: recording artifact disappeared`);
    }
    updateRecordingArtifactDigest({
      hasher,
      // A digest label, not a location: committed digests were made with it.
      path: `apps/landing/public/${path}`,
      bytes: content,
    });
  }
  return hasher.digest("hex");
};

const readRecordingEntries = async (
  rootDir: string,
): Promise<RecordingManifestEntry[]> => {
  const path = nodePath.join(
    rootDir,
    PRODUCT_MEDIA_PUBLIC_DIR,
    "recordings-manifest.json",
  );
  const parsed: unknown = JSON.parse(await readFile(path, "utf-8"));
  if (!isRecord(parsed) || !Array.isArray(parsed["entries"])) {
    panic("recordings-manifest.json must contain an entries array");
  }
  return parsed["entries"].map((entry, index) => {
    if (
      !isRecord(entry) ||
      typeof entry["captureId"] !== "string" ||
      (entry["theme"] !== "dark" && entry["theme"] !== "light")
    ) {
      panic(`recordings-manifest.json entry ${index} is malformed`);
    }
    return {
      captureId: entry["captureId"],
      theme: entry["theme"],
    };
  });
};

const describeLocalAsset = async (
  rootDir: string,
  path: string,
): Promise<ProductMediaAsset> => {
  const contentType = contentTypeOf(path);
  if (contentType === undefined) {
    return panic(`${path}: unsupported media type`);
  }
  const localPath = localMediaPath(rootDir, path);
  const { size } = await stat(localPath);
  if (size === 0 || size > MAX_ASSET_BYTES) {
    throw new ProductMediaError(
      `${path}: ${String(size)} bytes; media files hold 1 to ${String(MAX_ASSET_BYTES)} bytes`,
    );
  }
  return {
    bytes: size,
    contentType,
    path,
    sha256: await hashProductMediaFile(localPath),
  };
};

type ResolveAssetsOptions = {
  localPaths: ReadonlySet<string>;
  pinned: readonly ProductMediaAsset[];
  rootDir: string;
};

// A machine may hold only some of the files. A pinned file that is absent
// keeps its entry: absence says nothing about the published object.
const resolveAssets = async ({
  localPaths,
  pinned,
  rootDir,
}: ResolveAssetsOptions): Promise<ProductMediaAsset[]> => {
  const kept = pinned.filter(({ path }) => !localPaths.has(path));
  const local = await Promise.all(
    [...localPaths].map(
      async (path) => await describeLocalAsset(rootDir, path),
    ),
  );
  return [...kept, ...local].toSorted((left, right) =>
    compareCodeUnit(left.path, right.path),
  );
};

const localRecordingPaths = async (rootDir: string): Promise<Set<string>> => {
  const directory = nodePath.join(rootDir, PRODUCT_RECORDINGS_DIR);
  // Git tracks nothing here, so a checkout has no folder until the first sync.
  if (!existsSync(directory)) {
    return new Set();
  }
  const filenames = await readdir(directory);
  return new Set(
    filenames
      .filter((name) => name.endsWith(".mp4") || name.endsWith("-poster.jpg"))
      .map((name) => `media/products/${name}`),
  );
};

const localChangelogPaths = async (rootDir: string): Promise<Set<string>> => {
  const directory = nodePath.join(rootDir, CHANGELOG_MEDIA_PUBLIC_DIR);
  // Git tracks nothing here, so a checkout has no folder until the first sync.
  if (!existsSync(directory)) {
    return new Set();
  }
  const paths = (await readdir(directory))
    .filter((name) => !name.startsWith("."))
    .map((name) => `media/changelog/${name}`);
  const refused = paths.filter((path) => !CHANGELOG_PATH_PATTERN.test(path));
  if (refused.length > 0) {
    throw new ProductMediaError(
      `${refused.join(", ")}: changelog media is an .mp4 or .png file named with lowercase letters, digits and hyphens`,
    );
  }
  return new Set(paths);
};

type ResolveRecordingOptions = {
  assets: readonly ProductMediaAsset[];
  entry: RecordingManifestEntry;
  localPaths: ReadonlySet<string>;
  pinned: ProductMediaManifest;
  rootDir: string;
};

// The digest covers the video and its poster, so it can be recomputed only
// from both files and kept only while neither differs from its pinned entry.
const resolveRecording = async ({
  assets,
  entry: { captureId, theme },
  localPaths,
  pinned,
  rootDir,
}: ResolveRecordingOptions): Promise<ProductMediaRecording> => {
  const paths = recordingArtifactPaths(captureId, theme);
  const missing = paths.filter((path) => !localPaths.has(path));
  if (missing.length === 0) {
    const artifactsHash = await hashProductRecordingArtifacts(
      nodePath.join(rootDir, PRODUCT_RECORDINGS_DIR),
      captureId,
      theme,
    );
    return { artifactsHash, captureId, theme };
  }
  const digestAt = (list: readonly ProductMediaAsset[], path: string) =>
    list.find((asset) => asset.path === path)?.sha256;
  const artifactsHash = recordingArtifactsHashFromManifest(
    pinned,
    captureId,
    theme,
  );
  if (
    artifactsHash === undefined ||
    paths.some(
      (path) => digestAt(assets, path) !== digestAt(pinned.assets, path),
    )
  ) {
    throw new ProductMediaError(
      `recording ${captureId}:${theme} changed, but ${missing.join(", ")} is not on this machine; record the video and its poster together`,
    );
  }
  return { artifactsHash, captureId, theme };
};

export const createProductMediaManifest = async (
  rootDir = ROOT_DIR,
): Promise<ProductMediaManifest> => {
  const pinned = readProductMediaManifestSync(rootDir);
  const entries = await readRecordingEntries(rootDir);
  const recordedPaths = new Set<string>(
    entries.flatMap(({ captureId, theme }) =>
      recordingArtifactPaths(captureId, theme),
    ),
  );
  const localPaths = await localRecordingPaths(rootDir);
  const assets = await resolveAssets({
    localPaths,
    pinned: pinned.assets.filter(({ path }) => recordedPaths.has(path)),
    rootDir,
  });
  const recordings = await Promise.all(
    entries.map(
      async (entry) =>
        await resolveRecording({ assets, entry, localPaths, pinned, rootDir }),
    ),
  );
  return validateProductMediaManifest({
    assets,
    baseUrl: PRODUCT_MEDIA_BASE_URL,
    changelogAssets: await resolveAssets({
      localPaths: await localChangelogPaths(rootDir),
      pinned: pinned.changelogAssets,
      rootDir,
    }),
    recordings,
    version: 1,
  });
};

export const writeProductMediaManifest = async (
  rootDir = ROOT_DIR,
): Promise<void> => {
  const manifest = await createProductMediaManifest(rootDir);
  await writeFile(
    nodePath.join(rootDir, PRODUCT_MEDIA_MANIFEST_PATH),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  process.stdout.write(
    `product-media: wrote ${manifestAssets(manifest).length} assets to ${PRODUCT_MEDIA_MANIFEST_PATH}\n`,
  );
};

const verifyFile = async (
  path: string,
  asset: ProductMediaAsset,
): Promise<boolean> => {
  try {
    const details = await stat(path);
    return (
      details.size === asset.bytes &&
      (await hashProductMediaFile(path)) === asset.sha256
    );
  } catch (error) {
    if (isRecord(error) && error["code"] === "ENOENT") {
      return false;
    }
    throw error;
  }
};

export const resolveProductMediaCacheDir = (rootDir: string): string => {
  const result = spawnSync("git", ["rev-parse", "--git-common-dir"], {
    maxBuffer: 2 ** 30,
    cwd: rootDir,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status === 0 && typeof result.stdout === "string") {
    const commonDir = result.stdout.trim();
    if (commonDir !== "") {
      return nodePath.join(
        nodePath.resolve(rootDir, commonDir),
        "product-media-cache-v1",
      );
    }
  }
  return nodePath.join(rootDir, ".cache", "product-media-v1");
};

const cloneFile = async (
  source: string,
  destination: string,
): Promise<void> => {
  const temporary = `${destination}.tmp-${String(process.pid)}-${crypto.randomUUID()}`;
  await mkdir(nodePath.dirname(destination), { recursive: true });
  try {
    await copyFile(source, temporary, fsConstants.COPYFILE_FICLONE);
  } catch (error) {
    if (
      !isRecord(error) ||
      (error["code"] !== "ENOTSUP" && error["code"] !== "EINVAL")
    ) {
      throw error;
    }
    await copyFile(source, temporary);
  }
  await rename(temporary, destination);
};

const downloadToCacheOnce = async (
  manifest: ProductMediaManifest,
  asset: ProductMediaAsset,
  cachePath: string,
): Promise<void> => {
  if (await verifyFile(cachePath, asset)) {
    return;
  }
  await mkdir(nodePath.dirname(cachePath), { recursive: true });
  const temporary = `${cachePath}.tmp-${String(process.pid)}-${crypto.randomUUID()}`;
  try {
    const url = assetUrl(manifest, asset);
    const response = await fetch(url, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new ProductMediaError(
        `${asset.path}: ${url} returned HTTP ${String(response.status)}`,
      );
    }
    const declaredLength = response.headers.get("content-length");
    if (declaredLength !== null && Number(declaredLength) !== asset.bytes) {
      throw new ProductMediaError(
        `${asset.path}: download size does not match manifest`,
      );
    }
    if (response.body === null) {
      throw new ProductMediaError(`${asset.path}: download returned no body`);
    }
    const payload = new Uint8Array(asset.bytes);
    let offset = 0;
    const reader = response.body.getReader();
    try {
      const readNextChunk = async (): Promise<void> => {
        const { done, value } = await reader.read();
        if (done) {
          return;
        }
        if (offset + value.byteLength > payload.byteLength) {
          throw new ProductMediaError(
            `${asset.path}: download exceeded manifest size`,
          );
        }
        payload.set(value, offset);
        offset += value.byteLength;
        await readNextChunk();
      };
      await readNextChunk();
    } finally {
      reader.releaseLock();
    }
    if (offset !== payload.byteLength) {
      throw new ProductMediaError(
        `${asset.path}: download size does not match manifest`,
      );
    }
    await writeFile(temporary, payload);
    if (!(await verifyFile(temporary, asset))) {
      throw new ProductMediaError(
        `${asset.path}: downloaded checksum does not match manifest`,
      );
    }
    await rename(temporary, cachePath);
  } finally {
    await rm(temporary, { force: true });
  }
};

const downloadToCache = async (
  manifest: ProductMediaManifest,
  asset: ProductMediaAsset,
  cachePath: string,
): Promise<void> => {
  const attemptDownload = async (attempt: number): Promise<void> => {
    try {
      await downloadToCacheOnce(manifest, asset, cachePath);
    } catch (error) {
      if (attempt >= DOWNLOAD_ATTEMPTS) {
        if (error instanceof ProductMediaError) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : "unknown error";
        throw new ProductMediaError(`${asset.path}: ${detail}`);
      }
      await Bun.sleep(250 * 2 ** (attempt - 1));
      await attemptDownload(attempt + 1);
    }
  };
  await attemptDownload(1);
};

const runBounded = async <T>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T) => Promise<void>,
): Promise<void> => {
  let next = 0;
  const runWorker = async (): Promise<void> => {
    const index = next;
    next += 1;
    const value = values[index];
    if (value === undefined) {
      return;
    }
    await operation(value);
    await runWorker();
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, runWorker),
  );
};

// Astro copies public/ into the site as is, so a recording left there by an
// older checkout would ship a second time. Only pinned bytes are removed.
const removePublicRecordings = async (
  manifest: ProductMediaManifest,
  rootDir: string,
): Promise<void> => {
  await runBounded(manifest.assets, DOWNLOAD_CONCURRENCY, async (asset) => {
    const copy = nodePath.join(rootDir, LANDING_PUBLIC_DIR, asset.path);
    if (await verifyFile(copy, asset)) {
      await rm(copy);
    }
  });
};

export const syncProductMedia = async (rootDir = ROOT_DIR): Promise<void> => {
  const manifest = readProductMediaManifestSync(rootDir);
  const assets = manifestAssets(manifest);
  const cacheDir = resolveProductMediaCacheDir(rootDir);
  const uniqueAssets = [
    ...new Map(
      assets.map((asset) => [
        `${asset.sha256}${nodePath.extname(asset.path)}`,
        asset,
      ]),
    ).values(),
  ];
  await runBounded(uniqueAssets, DOWNLOAD_CONCURRENCY, async (asset) => {
    const extension = nodePath.extname(asset.path);
    const cachePath = nodePath.join(cacheDir, `${asset.sha256}${extension}`);
    const destination = localMediaPath(rootDir, asset.path);
    if (await verifyFile(cachePath, asset)) {
      return;
    }
    if (await verifyFile(destination, asset)) {
      await cloneFile(destination, cachePath);
      return;
    }
    await downloadToCache(manifest, asset, cachePath);
  });
  await runBounded(assets, DOWNLOAD_CONCURRENCY, async (asset) => {
    const extension = nodePath.extname(asset.path);
    const cachePath = nodePath.join(cacheDir, `${asset.sha256}${extension}`);
    const destination = localMediaPath(rootDir, asset.path);
    if (!(await verifyFile(destination, asset))) {
      await cloneFile(cachePath, destination);
    }
    if (!(await verifyFile(destination, asset))) {
      throw new ProductMediaError(
        `${asset.path}: hydrated file failed checksum verification`,
      );
    }
  });
  await removePublicRecordings(manifest, rootDir);
  process.stdout.write(
    `product-media: verified ${assets.length} hydrated assets\n`,
  );
};

const requireLocalAssets = async (
  assets: readonly ProductMediaAsset[],
  rootDir: string,
): Promise<void> => {
  await runBounded(assets, DOWNLOAD_CONCURRENCY, async (asset) => {
    const path = localMediaPath(rootDir, asset.path);
    if (!(await verifyFile(path, asset))) {
      throw new ProductMediaError(
        `${asset.path}: local file does not match manifest`,
      );
    }
  });
};

export const changedRecordingAssets = (
  current: ProductMediaManifest,
  proposal: ProductMediaManifest,
) => {
  const pinned = new Set(current.assets.map(assetObjectKey));
  return proposal.assets.filter((asset) => !pinned.has(assetObjectKey(asset)));
};

const publishProductMedia = async (rootDir = ROOT_DIR): Promise<void> => {
  const bucket = process.env["PRODUCT_MEDIA_S3_BUCKET"];
  if (!bucket) {
    throw new ProductMediaError("PRODUCT_MEDIA_S3_BUCKET is required");
  }
  const manifest = readProductMediaManifestSync(rootDir);
  const assets =
    rootDir === ROOT_DIR
      ? manifestAssets(manifest)
      : changedRecordingAssets(readProductMediaManifestSync(), manifest);
  await requireLocalAssets(assets, rootDir);
  const uniqueAssets = [
    ...new Map(assets.map((asset) => [assetObjectKey(asset), asset])).values(),
  ];
  for (const asset of uniqueAssets) {
    const key = assetObjectKey(asset);
    const localPath = localMediaPath(rootDir, asset.path);
    const digestBase64 = Buffer.from(asset.sha256, "hex").toBase64();
    const headArgs = productMediaHeadObjectArgs(bucket, key);
    const existing = runAws(headArgs);
    if (existing.status === 0) {
      assertPublishedObject(existing.stdout, asset, digestBase64);
      continue;
    }
    if (!/(?:404|Not Found|NoSuchKey)/u.test(existing.stderr)) {
      throw new ProductMediaError(
        `${asset.path}: object lookup failed: ${existing.stderr.trim()}`,
      );
    }

    const result = runAws(
      productMediaPutObjectArgs({
        asset,
        bucket,
        digestBase64,
        key,
        localPath,
      }),
    );
    if (result.status !== 0) {
      throw new ProductMediaError(
        `${asset.path}: object upload failed: ${result.stderr.trim()}`,
      );
    }
    const published = runAws(headArgs);
    if (published.status !== 0) {
      throw new ProductMediaError(
        `${asset.path}: uploaded object could not be verified: ${published.stderr.trim()}`,
      );
    }
    assertPublishedObject(published.stdout, asset, digestBase64);
  }
  process.stdout.write(
    `product-media: published ${uniqueAssets.length} immutable objects\n`,
  );
};

const runAws = (args: readonly string[]): SpawnResult => {
  const result = spawnSync("aws", [...args], {
    maxBuffer: 2 ** 30,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
};

export const productMediaHeadObjectArgs = (
  bucket: string,
  key: string,
): readonly string[] => [
  "s3api",
  "head-object",
  "--bucket",
  bucket,
  "--key",
  key,
  "--checksum-mode",
  "ENABLED",
  "--no-cli-pager",
];

type PutObjectArgsOptions = {
  asset: ProductMediaAsset;
  bucket: string;
  digestBase64: string;
  key: string;
  localPath: string;
};

export const productMediaPutObjectArgs = ({
  asset,
  bucket,
  digestBase64,
  key,
  localPath,
}: PutObjectArgsOptions): readonly string[] => [
  "s3api",
  "put-object",
  "--bucket",
  bucket,
  "--key",
  key,
  "--body",
  localPath,
  "--content-type",
  asset.contentType,
  "--cache-control",
  "public, max-age=31536000, immutable",
  "--checksum-algorithm",
  "SHA256",
  "--checksum-sha256",
  digestBase64,
  "--if-none-match",
  "*",
  "--server-side-encryption",
  "AES256",
  "--no-cli-pager",
];

export const assertPublishedObject = (
  rawHead: string,
  asset: ProductMediaAsset,
  digestBase64: string,
): void => {
  const head: unknown = JSON.parse(rawHead);
  if (
    !isRecord(head) ||
    head["ContentLength"] !== asset.bytes ||
    head["ChecksumSHA256"] !== digestBase64 ||
    typeof head["ServerSideEncryption"] !== "string"
  ) {
    throw new ProductMediaError(
      `${asset.path}: existing object does not match its immutable manifest entry`,
    );
  }
};

export const checkProductMedia = async (rootDir = ROOT_DIR): Promise<void> => {
  const manifest = readProductMediaManifestSync(rootDir);
  const recordingEntries = await readRecordingEntries(rootDir);
  assertRecordingSourceMatches(manifest, recordingEntries);
  const generated = await createProductMediaManifest(rootDir);
  if (JSON.stringify(generated) !== JSON.stringify(manifest)) {
    const pinned = new Map(
      manifestAssets(manifest).map(({ path, sha256 }) => [path, sha256]),
    );
    const changed = manifestAssets(generated)
      .filter(({ path, sha256 }) => pinned.get(path) !== sha256)
      .map(({ path }) => path);
    throw new ProductMediaError(
      `${PRODUCT_MEDIA_MANIFEST_PATH} does not match local media${changed.length === 0 ? "" : ` (${changed.join(", ")})`}; run \`bun run marketing:media:manifest\`, or delete files that another branch left behind`,
    );
  }
  process.stdout.write(
    `product-media: manifest covers ${manifest.recordings.length} recordings and ${manifest.changelogAssets.length} changelog files\n`,
  );
};

const main = async () => {
  const command = process.argv[2];
  if (command === "write-manifest") {
    await writeProductMediaManifest();
    return;
  }
  if (command === "check") {
    await checkProductMedia();
    return;
  }
  if (command === "sync") {
    await syncProductMedia();
    return;
  }
  if (command === "publish-recordings") {
    const directory = process.argv[3];
    if (
      !directory ||
      !nodePath.isAbsolute(directory) ||
      nodePath.resolve(directory) === ROOT_DIR
    ) {
      panic("Expected an isolated recording artifact directory");
    }
    await publishProductMedia(directory);
    return;
  }
  if (command === "publish") {
    await publishProductMedia();
    return;
  }
  throw new ProductMediaError(
    "usage: bun scripts/product-media.ts <write-manifest|check|sync|publish>",
  );
};

if (import.meta.main) {
  await main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`product-media: ${message}`);
    process.exit(1);
  });
}
