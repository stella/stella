import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { logExportStart, runLogExport } from "@/lib/files/log-export";
import type { LogExportProgress } from "@/lib/files/log-export";

const START = logExportStart({ rowCount: 5, cursor: "counted" });

const FILES = [
  {
    downloadUrl: "/first",
    fileName: "log-1.csv",
    rowCount: 3,
    nextCursor: "after-first",
  },
  {
    downloadUrl: "/second",
    fileName: "log-2.csv",
    rowCount: 2,
    nextCursor: null,
  },
];

/** Answers with the files in turn; `failing` parts fail the first time. */
const createSource = (failing: ReadonlySet<number> = new Set()) => {
  const asked: { cursor: string; part: number }[] = [];
  return {
    asked,
    exportPart: async ({ cursor, part }: { cursor: string; part: number }) => {
      const isFirstTry = !asked.some((request) => request.part === part);
      asked.push({ cursor, part });
      const file = FILES.at(part - 1);
      if (file === undefined || (isFirstTry && failing.has(part))) {
        throw new TypeError("No file");
      }
      return await Promise.resolve(file);
    },
  };
};

describe("running a log export", () => {
  test("asks for each file once and counts every row", async () => {
    const source = createSource();
    const saved: string[] = [];
    let last: LogExportProgress = START;
    await runLogExport({
      exportPart: source.exportPart,
      from: START,
      signal: new AbortController().signal,
      onPart: ({ downloadUrl }, progress) => {
        saved.push(downloadUrl);
        last = progress;
      },
    });

    expect(saved).toEqual(["/first", "/second"]);
    expect(source.asked).toEqual([
      { cursor: "counted", part: 1 },
      { cursor: "after-first", part: 2 },
    ]);
    expect(last).toEqual({
      rowCount: 5,
      files: [
        { downloadUrl: "/first", fileName: "log-1.csv" },
        { downloadUrl: "/second", fileName: "log-2.csv" },
      ],
      cursor: null,
    });
  });

  test("goes on after a failure without repeating a delivered file", async () => {
    const source = createSource(new Set([2]));
    const saved: string[] = [];
    let last: LogExportProgress = START;
    const run = async () =>
      await runLogExport({
        exportPart: source.exportPart,
        from: last,
        signal: new AbortController().signal,
        onPart: ({ downloadUrl }, progress) => {
          saved.push(downloadUrl);
          last = progress;
        },
      });

    const failed = await Result.tryPromise(run);
    expect(failed.isErr()).toBe(true);
    expect(last).toEqual({
      rowCount: 3,
      files: [{ downloadUrl: "/first", fileName: "log-1.csv" }],
      cursor: "after-first",
    });
    await run();
    expect(saved).toEqual(["/first", "/second"]);
  });

  test("a closed export asks for nothing more", async () => {
    const source = createSource();
    const controller = new AbortController();
    await runLogExport({
      exportPart: source.exportPart,
      from: START,
      signal: controller.signal,
      onPart: () => controller.abort(),
    });
    expect(source.asked).toEqual([{ cursor: "counted", part: 1 }]);
  });
});
