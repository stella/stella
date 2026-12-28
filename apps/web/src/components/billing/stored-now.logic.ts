type StoredChangeOptions<Value> = {
  /** What someone else stored meanwhile; undefined when they did not. */
  stored: Value | undefined;
  /** What this person had typed by then; undefined when they had not. */
  edited: Value | undefined;
  /** What the field holds now. */
  current: Value | undefined;
  text: (value: Value) => string;
  take: (value: Value) => void;
  same?: (a: Value, b: Value) => boolean;
};

/** Someone else's change to a field this person changed too. */
export type StoredChange = {
  /** Their value, as the page writes it. */
  text: string;
  /** Puts their value in the field. */
  take: () => void;
};

/** Undefined when only one of them changed the field, or both alike. */
export const storedChange = <Value>({
  stored,
  edited,
  current,
  text,
  take,
  same = Object.is,
}: StoredChangeOptions<Value>): StoredChange | undefined =>
  stored === undefined ||
  edited === undefined ||
  (current !== undefined && same(stored, current))
    ? undefined
    : { text: text(stored), take: () => take(stored) };
