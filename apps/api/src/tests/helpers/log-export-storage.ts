import { panic, Result } from "better-result";

import { Temporal } from "@stll/time";

import type { LogExportDependencies } from "@/api/lib/log-export/deliver";

type StoredExport = { key: string; contentType: string; text: string };

/**
 * Storage for the files of a log export: an object is there only once its
 * upload ended, as in the real one, and a link names the object it opens.
 * Every export has its turn at once; `turn.valkey.test.ts` covers the real one.
 */
export const createLogExportStorage = ({
  monotonic,
}: Pick<LogExportDependencies, "monotonic"> = {}) => {
  const files: StoredExport[] = [];
  const dependencies: LogExportDependencies = {
    openUpload: ({ key, contentType }) => {
      const decoder = new TextDecoder();
      let text = "";
      return {
        write: async (chunk) => {
          text += decoder.decode(chunk, { stream: true });
          await Promise.resolve();
        },
        end: async () => {
          files.push({ key, contentType, text });
          await Promise.resolve();
        },
      };
    },
    signDownload: async (key) =>
      await Promise.resolve({
        url: `https://storage.example.test/${key}`,
        expiresAt: Temporal.Instant.fromEpochMilliseconds(0),
      }),
    withTurn: async ({ run }) =>
      Result.ok(await run(new AbortController().signal)),
    ...(monotonic === undefined ? {} : { monotonic }),
  };
  return {
    dependencies,
    files,
    /** The one file an export stored. */
    onlyFile: (): StoredExport => {
      const [file, ...others] = files;
      return file === undefined || others.length > 0
        ? panic(`Expected one stored file, found ${String(files.length)}`)
        : file;
    },
  };
};
