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

// expect-clean: no-retained-promise/no-retained-promise
const settled = new Map<string, Answer>();
type Reader = { read: (key: string) => Promise<Answer> };
const readOnce = async (load: () => Promise<Answer>): Promise<Answer> =>
  await load();

export { Cache, flights, readOnce, settled, warmUp };
export type { Entry, Reader };
