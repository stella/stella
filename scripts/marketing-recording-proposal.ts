import { panic } from "better-result";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { compareCodeUnit } from "@stll/collation";

import { RECORDINGS_MANIFEST_PATH } from "../apps/web/e2e/marketing/captures";
import {
  readManifestEntries,
  watchedPathsHashAtHead,
} from "./check-marketing-recordings";
import {
  assetUrl,
  changedRecordingAssets,
  localMediaPath,
  PRODUCT_MEDIA_MANIFEST_PATH,
  PRODUCT_RECORDINGS_DIR,
  type ProductMediaManifest,
  readProductMediaManifestSync,
  recordingArtifactPaths,
  validateProductMediaManifest,
} from "./product-media";

// Sample the whole clip. Ignore codec noise, a moving pointer and small
// differences in when a panel finishes opening on a busy runner.
const FRAME_BYTES = 192 * 108 * 3;
const frames = (file: string) => {
  const data = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-xerror",
      "-threads",
      "2",
      "-i",
      file,
      "-vf",
      "fps=3,scale=192:108:flags=area",
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "-",
    ],
    { maxBuffer: 32 * 1024 * 1024, timeout: 60_000 },
  );
  if (data.length < FRAME_BYTES || data.length % FRAME_BYTES) {
    panic("Incomplete recording sample");
  }
  return Array.from({ length: data.length / FRAME_BYTES }, (_, i) =>
    data.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES),
  );
};
const different = (left: Uint8Array, right: Uint8Array) => {
  if (left.length !== right.length) {
    return true;
  }
  let changed = 0;
  for (let i = 0; i < left.length; i++) {
    const a = left[i];
    const b = right[i];
    if (a === undefined || b === undefined) {
      panic("Incomplete frame");
    }
    if (Math.abs(a - b) > 18 && ++changed > left.length * 0.003) {
      return true;
    }
  }
  return false;
};
export const recordingChanged = (
  before: readonly Uint8Array[],
  after: readonly Uint8Array[],
) => {
  const opening = before.at(0) ?? panic("Missing initial recording");
  const replacement = after.at(0) ?? panic("Missing replacement recording");
  if (Math.abs(before.length - after.length) > 2) {
    return true;
  }
  const unmatched = (a: readonly Uint8Array[], b: readonly Uint8Array[]) =>
    a.some((frame, i) =>
      b
        .slice(Math.max(0, i - 1), i + 2)
        .every((other) => different(frame, other)),
    );
  return (
    different(opening, replacement) ||
    unmatched(before, after) ||
    unmatched(after, before)
  );
};

const preview = (manifest: ProductMediaManifest, paths: readonly string[]) => {
  const [video, poster] = paths.map((file) =>
    manifest.assets.find((asset) => asset.path === file),
  );
  if (!video || !poster) {
    return "New recording";
  }
  return `[![Play clip](${assetUrl(manifest, poster)})](${assetUrl(manifest, video)})`;
};

const prepareProposal = async (directory: string) => {
  const previous = validateProductMediaManifest(
    JSON.parse(
      execFileSync("git", ["show", `HEAD:${PRODUCT_MEDIA_MANIFEST_PATH}`], {
        encoding: "utf-8",
        maxBuffer: 8 * 1024 * 1024,
      }),
    ),
  );
  const current = readProductMediaManifestSync();
  const entries = readManifestEntries();
  const old = readManifestEntries(
    path.join(directory, "previous-recordings.json"),
  );
  if (!old.length || !entries.length) {
    panic("Missing recording metadata");
  }
  const rows = [];
  const recordings = [];
  const selected = [];
  const assets = [];
  for (const entry of entries) {
    const { captureId, theme } = entry;
    const match = (item: { captureId: string; theme: string }) =>
      item.captureId === captureId && item.theme === theme;
    const paths = recordingArtifactPaths(captureId, theme);
    const prior = previous.recordings.find(match);
    const next =
      current.recordings.find(match) ?? panic("Missing recorded clip");
    const baseline = old.find(match);
    // Relative dates in the agenda and time chart advance between identical builds.
    const recordingInputsHash = watchedPathsHashAtHead(entry.watchedPaths);
    const changed =
      !prior ||
      !baseline ||
      baseline.dpr !== entry.dpr ||
      baseline.viewport.width !== entry.viewport.width ||
      baseline.viewport.height !== entry.viewport.height ||
      (baseline.recordingInputsHash !== recordingInputsHash &&
        prior.artifactsHash !== next.artifactsHash &&
        recordingChanged(
          frames(
            path.join(
              directory,
              "previous-recordings",
              path.basename(paths[0]),
            ),
          ),
          frames(localMediaPath(".", paths[0])),
        ));
    if (changed) {
      rows.push(
        `| ${captureId} · ${theme} | ${preview(previous, paths)} | ${preview(current, paths)} |`,
      );
    }
    selected.push(changed ? { ...entry, recordingInputsHash } : baseline);
    recordings.push(changed ? next : prior);
    for (const file of paths) {
      assets.push(
        (changed ? current : previous).assets.find(
          (asset) => asset.path === file,
        ) ?? panic("Missing recording asset"),
      );
    }
  }
  if (!rows.length) {
    return;
  }
  const proposal = validateProductMediaManifest({
    ...previous,
    assets: assets.toSorted((a, b) => compareCodeUnit(a.path, b.path)),
    recordings,
  });
  const dest = path.join(directory, "recordings");
  await mkdir(path.join(dest, PRODUCT_RECORDINGS_DIR), { recursive: true });
  await mkdir(path.dirname(path.join(dest, RECORDINGS_MANIFEST_PATH)), {
    recursive: true,
  });
  for (const asset of changedRecordingAssets(previous, proposal)) {
    await copyFile(
      localMediaPath(".", asset.path),
      localMediaPath(dest, asset.path),
    );
  }
  const fingerprint = watchedPathsHashAtHead([
    PRODUCT_MEDIA_MANIFEST_PATH,
    RECORDINGS_MANIFEST_PATH,
    ...entries.flatMap((entry) => entry.watchedPaths),
  ]);
  await writeFile(
    path.join(dest, PRODUCT_MEDIA_MANIFEST_PATH),
    `${JSON.stringify(proposal, null, 2)}\n`,
  );
  await writeFile(
    path.join(dest, RECORDINGS_MANIFEST_PATH),
    `${JSON.stringify({ entries: selected }, null, 2)}\n`,
  );
  await writeFile(
    path.join(dest, "review.md"),
    [
      "Review the updated product recordings. Select a poster to play the clip. Merging updates the landing page media references.",
      "",
      "| Scene | Current | Proposed |",
      "| --- | --- | --- |",
      ...rows,
      "",
      `<!-- recording-inputs ${fingerprint} -->`,
      "",
    ].join("\n"),
  );
};
if (import.meta.main) {
  await prepareProposal(
    process.env["RUNNER_TEMP"] ?? panic("Missing runner directory"),
  );
}
