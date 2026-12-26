import type { MemberCallsStart } from "@/api/lib/ai-execution/member-action";

/**
 * How many exports of each kind one process works on. An export on a member's
 * computer mostly waits for it, for as long as an hour, so it never takes a
 * place of the exports that end in minutes.
 */
export const REPORT_EXPORT_PLACES = {
  cloud: 2,
  computer: 4,
} as const satisfies Record<MemberCallsStart, number>;

/** What the worker takes from its queue at once, over both kinds. */
export const REPORT_EXPORT_CONCURRENCY =
  REPORT_EXPORT_PLACES.cloud + REPORT_EXPORT_PLACES.computer;

type RunPlacedExportOptions = {
  /** Read only while a place of some kind is free. */
  startsOn: () => Promise<MemberCallsStart>;
  run: (place: MemberCallsStart) => Promise<void>;
};

/** The places of one process. An export without one is left untouched. */
export const createReportExportPlaces = () => {
  const running = {
    cloud: new Set<symbol>(),
    computer: new Set<symbol>(),
  } satisfies Record<MemberCallsStart, Set<symbol>>;
  const isFull = (place: MemberCallsStart) =>
    running[place].size >= REPORT_EXPORT_PLACES[place];
  return {
    run: async ({
      startsOn,
      run,
    }: RunPlacedExportOptions): Promise<"ran" | "no_place"> => {
      if (isFull("cloud") && isFull("computer")) {
        return "no_place";
      }
      const place = await startsOn();
      if (isFull(place)) {
        return "no_place";
      }
      const own = Symbol(place);
      running[place].add(own);
      try {
        await run(place);
        return "ran";
      } finally {
        running[place].delete(own);
      }
    },
  };
};
