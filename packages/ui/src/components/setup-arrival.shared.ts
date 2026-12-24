// The picture a narrow surface opens with, shared by its web renderer
// (./setup-arrival.tsx, an add-in's pane) and React Native's
// (./setup-arrival.native.tsx, a phone): something a person holds (an email,
// a scan) drops into its matter, and the matter says so. One film, one set
// of distances and times, so both surfaces show the same thing happening.

/** What arrives, which decides the mark it carries. */
export type SetupArrivalKind = "email" | "scan";

export type SetupArrivalContract<Kind extends string = SetupArrivalKind> = {
  /** What arrived, in the words the product says it with afterwards. */
  done: string;
  item: {
    /** Under its name: who sent it, or what it is. */
    detail: string;
    kind: Kind;
    title: string;
  };
  /** The made-up matter, whose document is already there. */
  matter: string;
};

/**
 * The film, in milliseconds and pixels. It plays once: the item waits above
 * its matter, drops, its row in the matter comes up as it lands, and the
 * notice follows. Without motion, only the last moment shows.
 */
export const SETUP_ARRIVAL_FILM = {
  drop: { delay: 1400, duration: 700 },
  land: { delay: 1850, duration: 420 },
  notice: { delay: 2300, duration: 420 },
} as const;

/** What the picture stands on may be as light as its pieces, as a sign-in's
 *  sky is, so each piece draws its own edge. */
export const SETUP_ARRIVAL_EDGE_CLASS_NAME = "border-border border";

/** How far above the matter the item waits, where there is room for it. */
export const SETUP_ARRIVAL_WAIT_PX = 68;
/** Where the item's row starts in the matter: under the matter's header. */
export const SETUP_ARRIVAL_ROW_PX = 49;
/** How far the notice hangs under the matter. It covers the last row's
 *  padding and stays clear of its words. */
export const SETUP_ARRIVAL_NOTICE_PX = 44;
