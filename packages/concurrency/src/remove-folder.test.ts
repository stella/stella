import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { removeFolder } from "./remove-folder";

const refusal = (code: string) =>
  Object.assign(new Error(`${code}: refused`), { code });

/** A disk that answers as `answer` says and a clock that only waits move. */
const standIn = (answer: (nowMs: number) => Error | null) => {
  let nowMs = 0;
  const tries: number[] = [];
  return {
    tries,
    system: {
      remove: async () => {
        tries.push(nowMs);
        const refused = answer(nowMs);
        if (refused !== null) {
          throw refused;
        }
      },
      now: () => nowMs,
      wait: async (milliseconds: number) => {
        nowMs += milliseconds;
      },
    },
  };
};

describe("removeFolder", () => {
  test.each(["EBUSY", "EMFILE", "ENFILE", "ENOTEMPTY", "EPERM"])(
    "removes a folder that is released after a moment (%s)",
    async (code) => {
      const { system, tries } = standIn((nowMs) =>
        nowMs < 300 ? refusal(code) : null,
      );
      expect(Result.isOk(await removeFolder("held", { system }))).toBe(true);
      expect(tries).toEqual([0, 50, 150, 350]);
    },
  );

  test("ends at its limit when the folder is never released", async () => {
    const { system, tries } = standIn(() => refusal("EBUSY"));
    const removed = await removeFolder("held", { limitMs: 2000, system });
    expect(Result.isError(removed) && removed.error.code).toBe("EBUSY");
    // Once more at the limit itself, and never after it.
    expect(tries).toEqual([0, 50, 150, 350, 750, 1550, 2000]);
  });

  test("tries once without a limit to wait for", async () => {
    const { system, tries } = standIn(() => refusal("EBUSY"));
    const removed = await removeFolder("held", { limitMs: 0, system });
    expect(Result.isError(removed)).toBe(true);
    expect(tries).toEqual([0]);
  });

  test.each([refusal("EACCES"), refusal("EROFS"), new Error("no code")])(
    "ends at once on any other refusal: %s",
    async (refused) => {
      const { system, tries } = standIn(() => refused);
      const removed = await removeFolder("refused", { system });
      expect(Result.isError(removed) && removed.error.cause).toBe(refused);
      expect(tries).toEqual([0]);
    },
  );

  // Only Windows holds the folder a program runs in.
  // timeout: the first start of a program on a computer can take seconds.
  test("removes a real folder once the program in it has ended", async () => {
    const folder = mkdtempSync(path.join(tmpdir(), "stella-remove-folder-"));
    mkdirSync(path.join(folder, "inside"));
    writeFileSync(path.join(folder, "inside", "file.txt"), "text");
    await using program = Bun.spawn(
      [
        process.execPath,
        "-e",
        'process.stdout.write("runs"); await Bun.stdin.text();',
      ],
      { cwd: folder, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
    );
    await program.stdout.getReader().read();

    let refusals = 0;
    const removed = await removeFolder(folder, {
      system: {
        remove: async (held) => {
          try {
            await rm(held, { recursive: true, force: true });
          } catch (error) {
            refusals += 1;
            await program.stdin.end();
            throw error;
          }
        },
      },
    });
    await program.stdin.end();
    await program.exited;

    expect(Result.isOk(removed)).toBe(true);
    expect(existsSync(folder)).toBe(false);
    expect(refusals > 0).toBe(process.platform === "win32");
    expect(Result.isOk(await removeFolder(folder))).toBe(true);
  }, 30_000);
});
