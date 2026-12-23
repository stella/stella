import * as v from "valibot";

/** What a check may know about the resource the journey changed. */
type ObservedRead = {
  value: unknown;
  query: URLSearchParams;
  targets: ReadonlyMap<string, string>;
};

type WriteKind = {
  /** Named captures bind the resource; use the same names on its reads. */
  pattern: RegExp;
  /**
   * The capability domain the write saves in, as docs/capability-coverage.md
   * names it. Sign-in state and personal acknowledgements belong to none.
   */
  domain: string | null;
  /** Identifiers that only the request body carries. */
  body?: v.GenericSchema<unknown, Record<string, string | undefined>>;
  /** The new object's identifier, taken from the response. */
  creates?: { target: string; id: v.GenericSchema<unknown, string> };
  /**
   * A batch answers 200 even when it refuses an entry. The write counts only
   * when `results` gives the bound entry this status.
   */
  moves?: { target: string; status: string };
};

type ReadKind = {
  pattern: RegExp;
  /** Refuses a response that does not show the changed resource. */
  accepts?: (read: ObservedRead) => boolean;
};

export type WriteKinds = Readonly<Record<string, WriteKind>>;
export type ReadKinds = Readonly<Record<string, ReadKind>>;

export type JourneyCover = {
  /** Screens the journey opens, as `core/screens.ts` names them. */
  screens?: readonly string[];
  /**
   * Queues whose finished work the journey reads back. The browser cannot see
   * a queue, so only the read-back assertion in the spec proves this.
   */
  queues?: readonly string[];
};

/**
 * The journeys of one area and the evidence only they need. The order of
 * `required` is checked where the areas meet, in `workflows.ts`, so a journey
 * may use a kind that another area registers.
 */
export type WorkflowArea = {
  /** What a journey covers beyond the writes in its evidence, by tag. */
  covers?: Readonly<Record<string, JourneyCover>>;
  tags: Readonly<Record<string, `@core-${string}`>>;
  required: Readonly<Record<string, readonly string[]>>;
  writes: WriteKinds;
  reads: ReadKinds;
};

export const identifier = v.pipe(v.string(), v.nonEmpty());

/** Reads a new object's identifier from a top-level key of the response. */
export const responseId = (key: string) =>
  v.pipe(
    v.record(v.string(), v.unknown()),
    v.transform((body) => body[key]),
    identifier,
  );
