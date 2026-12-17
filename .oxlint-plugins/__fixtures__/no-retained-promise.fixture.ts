// Passive regression fixture for `no-retained-promise/no-retained-promise`:
// every promise kept beyond the call that made it is reported once.

type Answer = { value: number };

// oxlint-disable-next-line no-retained-promise/no-retained-promise -- promise map
const flights = new Map<string, Promise<Answer>>();

// oxlint-disable-next-line no-retained-promise/no-retained-promise -- module promise
const warmUp: Promise<void> = Promise.resolve();

type Entry = {
  expiresAt: number;
  // oxlint-disable-next-line no-retained-promise/no-retained-promise -- entry field
  load: Promise<Answer>;
};

class Cache {
  // oxlint-disable-next-line no-retained-promise/no-retained-promise -- class field
  pending: Promise<Answer> | null = null;
}

type Load = Promise<Answer>;

// oxlint-disable-next-line no-retained-promise/no-retained-promise -- alias to a promise
const loads = new Map<string, Load>();

type Pending = {
  size: number;
  // oxlint-disable-next-line no-retained-promise/no-retained-promise -- index signature
  [key: string]: Promise<Answer> | number;
};

const fetchAnswer = async (key: string): Promise<Answer> =>
  await Promise.resolve({ value: key.length });

// oxlint-disable-next-line no-retained-promise/no-retained-promise -- untyped container fed a promise
const calls = new Map();
calls.set("a", fetchAnswer("a"));

const memo = () => {
  // oxlint-disable-next-line no-retained-promise/no-retained-promise -- closure memo
  let answer: Promise<Answer> | undefined;
  return async () => await (answer ??= fetchAnswer("b"));
};

// expect-clean: no-retained-promise/no-retained-promise
const settled = new Map<string, Answer>();
type Reader = { read: (key: string) => Promise<Answer> };
const readOnce = async (load: () => Promise<Answer>): Promise<Answer> =>
  await load();

export { Cache, calls, flights, loads, memo, readOnce, settled, warmUp };
export type { Entry, Pending, Reader };
