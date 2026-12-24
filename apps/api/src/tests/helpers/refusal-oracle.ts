import { currentTestDatabase } from "@/api/tests/helpers/observed-database";

import { watchCommittedWrites } from "./committed-writes";

let label: { file: string; title: string } = { file: "?", title: "?" };

const testFile = () =>
  new Error("caller").stack
    ?.split("\n")
    .find((line) => line.includes(".test.ts"))
    ?.trim() ?? "?";

/** Names the registering test; its body runs later, without that stack. */
export const labelled = (title: string) => {
  const own = { file: testFile(), title };
  return () => {
    label = own;
  };
};

type Watch = Awaited<ReturnType<typeof watchCommittedWrites>>;
let running: Watch | null = null;

/** Runs what a rival commits while a watched request is under way. */
export const besideRefusal = async (work: () => Promise<void>) =>
  await (running === null ? work() : running.aside(work));

/** EXPLORATION ONLY: logs what a refused request left behind. */
export const observedRefusal = async <T>(
  attempt: "refused" | "replayed" | "chat",
  run: () => Promise<T>,
  isRefusal: (answer: T) => boolean = () => true,
): Promise<T> => {
  const record = async (entry: object) => {
    const line = JSON.stringify({ attempt, ...label, ...entry });
    const log = process.env["REFUSAL_TRACE_LOG"];
    if (log === undefined) {
      process.stderr.write(`REFUSAL-TRACE ${line}\n`);
      return;
    }
    const { appendFile } = await import("node:fs/promises");
    await appendFile(log, `${line}\n`);
  };
  const database = await currentTestDatabase();
  if (database === null) {
    await record({ type: "no-database" });
    return await run();
  }
  try {
    const startedAt = performance.now();
    const watch = await watchCommittedWrites(database.observe);
    const startMs = performance.now() - startedAt;
    running = watch;
    const answer = await run();
    running = null;
    if (!isRefusal(answer)) {
      return answer;
    }
    const checkedAt = performance.now();
    const writes = await watch.writes();
    const checkMs = performance.now() - checkedAt;
    await Bun.sleep(150);
    const late = await watch.writes();
    await record({
      type: "observed",
      checkMs,
      startMs,
      writes,
      late: JSON.stringify(late) === JSON.stringify(writes) ? "same" : late,
      ...(attempt === "chat" ? { answer: String(JSON.stringify(answer)) } : {}),
    });
    return answer;
  } finally {
    running = null;
    await database.close();
  }
};
