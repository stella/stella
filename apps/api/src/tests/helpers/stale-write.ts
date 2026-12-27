import { deepStrictEqual, ok, strictEqual } from "node:assert";

import { unwrapStatus } from "@/api/http/status";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";

const codeOf = (value: unknown) =>
  typeof value === "object" && value !== null && "code" in value
    ? value.code
    : undefined;

const isVersionConflict = (answer: ReturnType<typeof unwrapStatus>) =>
  answer.code === 409 && codeOf(answer.value) === VERSION_CONFLICT_ERROR_CODE;

type StaleWriteOptions = {
  read: () => Promise<unknown>;
  write: () => Promise<Parameters<typeof unwrapStatus>[0]>;
};

/** A write on a record that changed since is refused and leaves no trace. */
export const refusesStaleWrite = async ({ read, write }: StaleWriteOptions) => {
  const before = await read();
  const answer = unwrapStatus(await write());
  ok(isVersionConflict(answer), JSON.stringify(answer));
  deepStrictEqual(await read(), before);
};

/** Of two writes sent at once from one reading, exactly one is stored. */
export const storesOneOfTwo = async (
  answers: readonly [
    Promise<Parameters<typeof unwrapStatus>[0]>,
    Promise<Parameters<typeof unwrapStatus>[0]>,
  ],
) => {
  const settled = (await Promise.all(answers)).map((answer) =>
    unwrapStatus(answer),
  );
  strictEqual(
    settled.filter((answer) => isVersionConflict(answer)).length,
    1,
    JSON.stringify(settled),
  );
  ok(settled.some(({ code }) => code === undefined));
};
