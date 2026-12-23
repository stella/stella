import { TaggedError } from "better-result";
import { mkdir, rename } from "node:fs/promises";
import path from "node:path";

import { envBase } from "@/api/env-base";
import {
  readSavedSkCourtIndexRun,
  startSkCourtIndexRun,
} from "@/api/handlers/case-law/ingestion/adapters/sk-court-index";
import type { SkCourtIndexRun } from "@/api/lib/legal-search/sk-collection-enrichment";
import {
  putCorpusS3ObjectWithSignal,
  readBucketObjectBoundedIfPresent,
} from "@/api/lib/s3";

export class SkCourtIndexRunError extends TaggedError("SkCourtIndexRunError")<{
  message: string;
}> {}

/** The files of one walk: the run itself and what was made of it. */
export const SK_COURT_INDEX_RUN_FILES = {
  RUN: "run.json",
  REPORT: "report.json",
  LOAD_PLAN: "load-plan.json",
  LOAD: "load.json",
} as const;

type RunFile =
  (typeof SK_COURT_INDEX_RUN_FILES)[keyof typeof SK_COURT_INDEX_RUN_FILES];

/**
 * Where a walk is kept between the scripts: a folder, or a prefix of the
 * legal-corpus bucket for tasks whose disk ends with them.
 */
export type SkCourtIndexRunStore = {
  /** Null only when the file is confirmed absent; a failed read throws. */
  readJson: (file: RunFile) => Promise<unknown>;
  /** Replaces the file whole, so a stopped process leaves the previous one. */
  writeJson: (file: RunFile, value: unknown) => Promise<void>;
};

/** One line per file: a run holds every row of the index as served. */
const encoded = (value: unknown) => `${JSON.stringify(value)}\n`;

const folderStore = (directory: string): SkCourtIndexRunStore => ({
  readJson: async (name) => {
    const file = Bun.file(path.join(directory, name));
    if (!(await file.exists())) {
      return null;
    }
    const stored: unknown = await file.json();
    return stored;
  },
  writeJson: async (name, value) => {
    await mkdir(directory, { recursive: true });
    const target = path.join(directory, name);
    await Bun.write(`${target}.partial`, encoded(value));
    await rename(`${target}.partial`, target);
  },
});

const RUN_FILE_DEADLINE_MS = 2 * 60_000;

/** The corpus-bucket operations a stored walk uses. */
export type SkCourtIndexRunObjects = {
  /** Null only when the store confirms it holds no such key. */
  read: typeof readBucketObjectBoundedIfPresent;
  put: typeof putCorpusS3ObjectWithSignal;
  /** The largest file read, and so the largest written. */
  maxBytes: number;
};

const corpusObjects: SkCourtIndexRunObjects = {
  read: readBucketObjectBoundedIfPresent,
  put: putCorpusS3ObjectWithSignal,
  maxBytes: 256 * 1024 * 1024,
};

const strictPolicy = () => {
  const signal = AbortSignal.timeout(RUN_FILE_DEADLINE_MS);
  return { signal, s3Policy: { mode: "maintenance-strict", signal } } as const;
};

const prefixStore = (
  prefix: string,
  { maxBytes, put, read }: SkCourtIndexRunObjects,
): SkCourtIndexRunStore => ({
  readJson: async (name) => {
    const bytes = await read({
      bucket: envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET,
      key: `${prefix}${name}`,
      maxBytes,
      ...strictPolicy(),
    });
    if (bytes === null) {
      return null;
    }
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return value;
  },
  writeJson: async (name, value) => {
    const bytes = new TextEncoder().encode(encoded(value));
    if (bytes.byteLength > maxBytes) {
      throw new SkCourtIndexRunError({
        message: `${name} is larger than the ${String(maxBytes)} bytes a later task can read`,
      });
    }
    await put({
      key: `${prefix}${name}`,
      bytes,
      mimeType: "application/json",
      ...strictPolicy(),
    });
  },
});

/** Operator output is kept apart from every key the corpus itself uses. */
const OPERATOR_PREFIX = /^operator-output\/(?:[\w-][\w.-]*\/)+$/u;

type RunLocation = { dir?: string | undefined; prefix?: string | undefined };

/** The store `--dir` or `--prefix` names; exactly one of them is given. */
export const openSkCourtIndexRunStore = (
  { dir, prefix }: RunLocation,
  objects: SkCourtIndexRunObjects = corpusObjects,
): SkCourtIndexRunStore => {
  if (dir !== undefined && dir !== "" && prefix === undefined) {
    return folderStore(dir);
  }
  if (dir === undefined && prefix !== undefined) {
    if (!OPERATOR_PREFIX.test(prefix)) {
      throw new SkCourtIndexRunError({
        message: "--prefix must look like operator-output/<folder>/",
      });
    }
    return prefixStore(prefix, objects);
  }
  throw new SkCourtIndexRunError({
    message: "Pass --dir <folder> or --prefix operator-output/<folder>/",
  });
};

export const loadSkCourtIndexRun = async (
  store: SkCourtIndexRunStore,
): Promise<SkCourtIndexRun> => {
  const saved = await store.readJson(SK_COURT_INDEX_RUN_FILES.RUN);
  if (saved === null) {
    return startSkCourtIndexRun();
  }
  const run = readSavedSkCourtIndexRun(saved);
  if (run === undefined) {
    throw new SkCourtIndexRunError({
      message: `${SK_COURT_INDEX_RUN_FILES.RUN} is not a consistent saved run; remove it to start again`,
    });
  }
  return run;
};

/** The run every report and load reads: finished, or refused with the reason. */
export const requireCompleteSkCourtIndexRun = (
  run: SkCourtIndexRun,
): Extract<SkCourtIndexRun, { status: "complete" }> => {
  if (run.status === "complete") {
    return run;
  }
  throw new SkCourtIndexRunError({
    message:
      run.status === "incomplete"
        ? `The run is incomplete: ${run.defect} on page ${run.page} (${run.pass})`
        : `The run is ${run.status}; walk the index with sk-court-index-report.ts --walk`,
  });
};
