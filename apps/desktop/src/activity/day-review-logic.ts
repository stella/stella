import { panic } from "better-result";

import {
  type DesktopDayEntriesResponse,
  type DesktopMatterResolution,
  type DesktopTimeEntryMatterCandidate,
  isDesktopMatterId,
} from "@stll/api-contract/desktop-time-entries";
import { normalizeUnicode } from "@stll/text-normalize";
import { Temporal } from "@stll/time";

import {
  type AppTotal,
  appTotals,
  documentName,
  MINUTE_MS,
  type TimedSegment,
  totalDurationMs,
} from "./activity-logic";
import type { ActivityManualAssignment } from "./activity-types";
import {
  evidenceTokens,
  learnedMatter,
  matchTokens,
  type MatterLearning,
  type MatterRule,
  prepareMatterRuleMatcher,
  type SegmentEvidence,
} from "./matter-learning";

type ActivityRange = { start: string; end: string };
/** How a segment came to its matter, strongest first. */
const MATCH_CONFIDENCES = [
  "manual",
  "strong",
  "rule",
  "likely",
  "unmatched",
] as const;
export type MatchConfidence = (typeof MATCH_CONFIDENCES)[number];
/** Signals that only break a tie between matters the evidence names
 * equally; none assigns a matter alone. In order of precedence. */
const TIE_BREAK_SIGNALS = [
  "lastWorkedAt",
  "upcomingDeadline",
  "newlyAssignedAt",
] as const;
/** Why a segment has its matter, in one line. */
export type MatchReason =
  | { type: "assigned" }
  | { type: "session" }
  | { type: "rule"; rule: MatterRule }
  | { type: "reference"; reference: string }
  /** Words of the matter's name or client the evidence names, first seen
   * first. */
  | { type: "name"; tokens: readonly string[] }
  | { type: "learned"; token: string }
  | { type: "none" };
/**
 * What the day's own records (a stella document session, a manual
 * assignment) say about a segment's matter, as the member's own access
 * resolved it: `none` when no record names one, `open` when the member can
 * open it, `unresolved` while no read has answered for it, `unavailable`
 * when the member cannot open it. An unavailable matter is never named.
 */
type RecordedMatter = "none" | "open" | "unresolved" | "unavailable";
export type MatchedSegment = TimedSegment & {
  matter: DesktopTimeEntryMatterCandidate | null;
  confidence: MatchConfidence;
  reason: MatchReason;
  recordedMatter: RecordedMatter;
  evidence: string[];
  drafted: boolean;
  /** Held out of suggestions without counting as a saved entry. */
  unconfirmed?: boolean;
};
/** What an app's windows showed and for how long, the longest-used title
 * first. */
export type AppEvidence = {
  identifier: string;
  name: string;
  details: {
    title: string;
    durationMs: number;
    /** The matter that holds most of the title's time; `null` when time no
     * matter claimed holds as much or more. */
    matter: DesktopTimeEntryMatterCandidate | null;
  }[];
};
/** What a piece of work no matter claimed is gathered by: a call, a
 * document, a window or a site, else the app. */
export type WorkSessionKind = "call" | "document" | "window" | "site" | "app";

/** The recognizable piece of work a group of unmatched time is: what it is
 * gathered by and the name a person knows it by. */
export type WorkSession = { kind: WorkSessionKind; title: string };

/** The piece of work a segment belongs to, and the key its stretches share. */
const workSession = (segment: TimedSegment): WorkSession & { key: string } => {
  if (segment.call) {
    return {
      key: `call:${segment.appIdentifier}`,
      kind: "call",
      title: segment.appName,
    };
  }
  // Named by its file name, keyed by its whole path: two documents of one
  // name in different folders are different work.
  const document =
    segment.document === null ? "" : documentName(segment.document);
  if (segment.document !== null && document !== "") {
    return {
      key: `document:${segment.document}`,
      kind: "document",
      title: document,
    };
  }
  if (segment.windowTitle !== null && segment.windowTitle.trim() !== "") {
    return {
      key: `window:${segment.appIdentifier}:${segment.windowTitle}`,
      kind: "window",
      title: segment.windowTitle,
    };
  }
  if (segment.browserHost !== null && segment.browserHost !== "") {
    return {
      key: `site:${segment.browserHost}`,
      kind: "site",
      title: segment.browserHost,
    };
  }
  return {
    key: `app:${segment.appIdentifier}`,
    kind: "app",
    title: segment.appName,
  };
};

export type DayReviewGroup = {
  id: string;
  matter: DesktopTimeEntryMatterCandidate | null;
  /** For time no matter claimed, the piece of work it is; `null` for a
   * matter's group, which gathers the matter's time over the day. */
  session: WorkSession | null;
  confidence: MatchConfidence;
  /** The reason holding most of the group's time (see `matchBasis`). */
  reason: MatchReason;
  evidence: AppEvidence[];
  apps: AppTotal[];
  segments: MatchedSegment[];
  ranges: ActivityRange[];
  durationMs: number;
  /** The whole minutes the entry claims, by the day's one rule
   * ({@link segmentMinutes}): together the day's rows claim its recorded
   * minutes, rounded down once. */
  workedMinutes: number;
  /** What each of `segments` adds to `workedMinutes`, in their order. */
  segmentMinutes: readonly number[];
  /** Time no matter claimed that sits between two of this matter's own
   * stretches, each run under {@link BRIEF_MS}: offered on the suggestion,
   * never counted in it unasked. */
  slivers: MatchedSegment[];
};

/** A matter recorded for less than this in a day is a brief touch: listed,
 * not suggested. A run of unclaimed time this short between two stretches
 * of one matter is a sliver that matter's suggestion offers. */
export const BRIEF_MS = 2 * MINUTE_MS;

/** Idle gaps up to this long keep one suggestion's time in one stretch. */
export const SUGGESTION_RUN_GAP_MS = 5 * MINUTE_MS;

type MatchDayOptions = {
  segments: readonly TimedSegment[];
  candidates: readonly DesktopTimeEntryMatterCandidate[];
  /** The day's recorded matters outside the shortlist, resolved by id in
   * the same read. */
  resolved: readonly DesktopMatterResolution[];
  captureDetails: boolean;
  manualAssignments: readonly ActivityManualAssignment[];
  draftedEntries: readonly (ActivityRange & { entryId: string })[];
  closedRanges?: readonly ActivityRange[];
  /** The member's rules and this computer's learned weights. */
  learning: MatterLearning;
  nowMs: number;
};
const hasPhrase = (haystack: readonly string[], phrase: readonly string[]) =>
  phrase.length > 0 &&
  haystack.some((_, index) =>
    phrase.every((token, offset) => haystack.at(index + offset) === token),
  );
const containsRange = (
  range: { startMs: number; endMs: number },
  segment: TimedSegment,
) => range.startMs <= segment.startMs && range.endMs >= segment.endMs;

const distinctiveTokenIndex = (
  candidates: readonly DesktopTimeEntryMatterCandidate[],
) => {
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const index = {
    name: new Map<string, Set<string>>(),
    clientName: new Map<string, Set<string>>(),
    /** Each matter's own words, from its name and its client's. */
    own: new Map<string, Set<string>>(),
  };
  for (const field of ["name", "clientName"] as const) {
    for (const candidate of candidates) {
      for (const token of new Set(matchTokens(candidate[field] ?? ""))) {
        if (Array.from(graphemes.segment(token)).length < 3) {
          continue;
        }
        const owners = index[field].get(token);
        if (owners) {
          owners.add(candidate.id);
        } else {
          index[field].set(token, new Set([candidate.id]));
        }
        const own = index.own.get(candidate.id);
        if (own) {
          own.add(token);
        } else {
          index.own.set(candidate.id, new Set([token]));
        }
      }
    }
  }
  return index;
};

/** The one matter among `tied` a server signal singles out, in signal
 * order; `null` when none does. */
const tieBreak = (tied: readonly DesktopTimeEntryMatterCandidate[]) => {
  let pool = tied;
  for (const signal of TIE_BREAK_SIGNALS) {
    const signalled = pool.filter(({ signals }) => signals[signal] !== null);
    if (signalled.length === 1) {
      return signalled.at(0) ?? null;
    }
    if (signalled.length > 1) {
      pool = signalled;
    }
  }
  return null;
};

type LikelyMatch = {
  matter: DesktopTimeEntryMatterCandidate;
  reason: Extract<MatchReason, { type: "reference" | "name" }>;
};
type LikelyMatterOptions = {
  candidates: readonly DesktopTimeEntryMatterCandidate[];
  evidence: readonly string[];
  distinctiveTokens: ReturnType<typeof distinctiveTokenIndex>;
};
const likelyMatter = ({
  candidates,
  evidence,
  distinctiveTokens,
}: LikelyMatterOptions): LikelyMatch | null => {
  const details = evidence.map(matchTokens);
  const references = candidates.filter(
    ({ reference }) =>
      reference !== null &&
      reference.length > 0 &&
      details.some((detail) => hasPhrase(detail, matchTokens(reference))),
  );
  if (references.length > 0) {
    const matter =
      (references.length === 1 ? references.at(0) : tieBreak(references)) ??
      null;
    return matter?.reference
      ? { matter, reason: { type: "reference", reference: matter.reference } }
      : null;
  }
  const seen = new Set(details.flat());
  // The matters a word of the evidence belongs to alone, and whether one
  // of those words is the client's.
  const hits = new Map<string, { client: boolean }>();
  for (const field of ["name", "clientName"] as const) {
    for (const token of seen) {
      const owners = distinctiveTokens[field].get(token);
      if (owners?.size !== 1) {
        continue;
      }
      for (const id of owners) {
        hits.set(id, {
          client: field === "clientName" || (hits.get(id)?.client ?? false),
        });
      }
    }
  }
  const ownWords = (id: string) =>
    distinctiveTokens.own.get(id) ?? new Set<string>();
  const wordsOf = (id: string) => {
    const own = ownWords(id);
    return [...seen].filter((token) => own.has(token));
  };
  // A client's name is a proper name and names the matter alone. A word of
  // the matter's own name may be an ordinary one ("purchase", "lease"), so
  // it needs a second word of the matter or its client beside it. And the
  // words must single the matter out: when another matter's own words hold
  // them all (a client two matters share, one matter's client in another's
  // name), they name neither, whatever the signals. Only a matter named and
  // singled out this way competes, so a lone ordinary word never blocks or
  // displaces one that is.
  const singledOut = candidates.filter(({ id }) => {
    const hit = hits.get(id);
    const words = wordsOf(id);
    return (
      hit !== undefined &&
      (hit.client || words.length >= 2) &&
      !candidates.some(
        (other) =>
          other.id !== id &&
          words.every((token) => ownWords(other.id).has(token)),
      )
    );
  });
  const matter =
    (singledOut.length === 1 ? singledOut.at(0) : tieBreak(singledOut)) ?? null;
  return matter === null
    ? null
    : {
        matter,
        reason: {
          type: "name",
          tokens: wordsOf(matter.id).map(spelledAs(matter)),
        },
      };
};

/** A matched word as the matter's name or client spells it, which the
 * member recognizes, rather than as matching compares it. Composed first,
 * as matching is, so a decomposed accent stays inside its word. */
const spelledAs =
  ({ clientName, name }: DesktopTimeEntryMatterCandidate) =>
  (token: string) =>
    normalizeUnicode(`${name} ${clientName ?? ""}`, "NFKC")
      .match(/[\p{L}\p{N}]+/gu)
      ?.find((word) => matchTokens(word).some((part) => part === token)) ??
    token;

type MatchSegmentOptions = {
  segment: TimedSegment;
  candidates: readonly DesktopTimeEntryMatterCandidate[];
  access: MatterAccess;
  captureDetails: boolean;
  assignment: ActivityManualAssignment | undefined;
  matchRule: ReturnType<typeof prepareMatterRuleMatcher>;
  drafted: boolean;
  distinctiveTokens: ReturnType<typeof distinctiveTokenIndex>;
  learning: MatterLearning;
  nowMs: number;
};

/** What rules and learning may read of a segment: titles and paths only
 * with the member's consent to record details. */
export const segmentEvidence = (
  segment: TimedSegment,
  captureDetails: boolean,
): SegmentEvidence => ({
  app: segment.appName,
  title: captureDetails ? segment.windowTitle : null,
  documentPath: captureDetails ? segment.document : null,
  browserHost: captureDetails ? segment.browserHost : null,
});
const matchSegment = ({
  segment,
  candidates,
  access,
  captureDetails,
  assignment,
  drafted,
  matchRule,
  distinctiveTokens,
  learning,
  nowMs,
}: MatchSegmentOptions): MatchedSegment => {
  const evidence = captureDetails
    ? [
        ...new Set(
          [
            segment.document ? documentName(segment.document) : null,
            segment.windowTitle,
            segment.browserHost,
          ].filter((detail): detail is string => Boolean(detail)),
        ),
      ]
    : [];
  // A record's own matter outranks any heuristic, and an unavailable one is
  // reported as such rather than replaced by a guess.
  const recordedId = assignment?.matterId ?? segment.matterId;
  if (recordedId) {
    const matter = access.open.get(recordedId) ?? null;
    if (matter === null) {
      return {
        ...segment,
        matter,
        confidence: "unmatched",
        reason: { type: "none" },
        recordedMatter: access.unavailable.has(recordedId)
          ? "unavailable"
          : "unresolved",
        evidence,
        drafted,
      };
    }
    return {
      ...segment,
      matter,
      confidence: assignment ? "manual" : "strong",
      reason: assignment ? { type: "assigned" } : { type: "session" },
      recordedMatter: "open",
      evidence,
      drafted,
    };
  }
  const isOpen = (matterId: string) => access.open.has(matterId);
  const seen = segmentEvidence(segment, captureDetails);
  const match = matchRule(seen);
  const ruleMatter =
    match.type === "matched" ? access.open.get(match.rule.matterId) : undefined;
  if (match.type === "matched" && ruleMatter !== undefined) {
    return {
      ...segment,
      matter: ruleMatter,
      confidence: "rule",
      reason: { type: "rule", rule: match.rule },
      recordedMatter: "none",
      evidence,
      drafted,
    };
  }
  if (captureDetails) {
    const likely = likelyMatter({ candidates, evidence, distinctiveTokens });
    if (likely) {
      return {
        ...segment,
        matter: likely.matter,
        confidence: "likely",
        reason: likely.reason,
        recordedMatter: "none",
        evidence,
        drafted,
      };
    }
    const learned = learnedMatter({
      tokens: evidenceTokens([seen]),
      learned: learning.learned,
      isOpen,
      nowMs,
    });
    const learnedOpen =
      learned === null ? undefined : access.open.get(learned.matterId);
    if (learned !== null && learnedOpen !== undefined) {
      return {
        ...segment,
        matter: learnedOpen,
        confidence: "likely",
        reason: { type: "learned", token: learned.token },
        recordedMatter: "none",
        evidence,
        drafted,
      };
    }
  }
  return {
    ...segment,
    matter: null,
    confidence: "unmatched",
    reason: { type: "none" },
    recordedMatter: "none",
    evidence,
    drafted,
  };
};
/** A reason's identity: segments with equal keys came to their matter the
 * same way. */
export const reasonKey = (reason: MatchReason) => {
  switch (reason.type) {
    case "assigned":
    case "none":
    case "session":
      return reason.type;
    case "rule":
      return `rule:${reason.rule.id}`;
    case "reference":
      return `reference:${reason.reference}`;
    case "name":
      // The same words in another order came the same way.
      return `name:${[...reason.tokens].sort().join(" ")}`;
    case "learned":
      return `learned:${reason.token}`;
    default:
      reason satisfies never;
      return panic("Unknown match reason");
  }
};

/** One way some of a group's time came to its matter, and how much. */
export type MatchBasis = {
  confidence: MatchConfidence;
  reason: MatchReason;
  durationMs: number;
};

/**
 * How a group's time came to its matter, each way once with the time it
 * holds: most time first, the stronger way first among equals, then the
 * way seen first. A group is as sure as most of its time, not as its
 * surest minute.
 */
export const matchBasis = (
  segments: readonly MatchedSegment[],
): MatchBasis[] => {
  const byReason = new Map<string, MatchBasis & { firstMs: number }>();
  for (const segment of segments) {
    const key = reasonKey(segment.reason);
    const durationMs = segment.endMs - segment.startMs;
    const known = byReason.get(key);
    byReason.set(
      key,
      known === undefined
        ? {
            confidence: segment.confidence,
            reason: segment.reason,
            durationMs,
            firstMs: segment.startMs,
          }
        : {
            ...known,
            // The earliest segment speaks for the way, in any order.
            ...(segment.startMs < known.firstMs
              ? { reason: segment.reason, firstMs: segment.startMs }
              : {}),
            durationMs: known.durationMs + durationMs,
          },
    );
  }
  return [...byReason.values()]
    .sort(
      (left, right) =>
        right.durationMs - left.durationMs ||
        MATCH_CONFIDENCES.indexOf(left.confidence) -
          MATCH_CONFIDENCES.indexOf(right.confidence) ||
        left.firstMs - right.firstMs,
    )
    .map(({ confidence, reason, durationMs }) => ({
      confidence,
      reason,
      durationMs,
    }));
};

/** How the time recorded on `matterId` came to it (see `matchBasis`);
 * none without a matter. A range or a combined entry can hold time other
 * matters claimed, and their reasons are not this matter's. */
export const matchBasisFor = (
  matterId: string | null,
  segments: readonly MatchedSegment[],
): MatchBasis[] =>
  matterId === null
    ? []
    : matchBasis(segments.filter(({ matter }) => matter?.id === matterId));

/** The confidence and reason holding most of the group's time. */
const groupMatch = (
  segments: readonly MatchedSegment[],
): { confidence: MatchConfidence; reason: MatchReason } => {
  const [most] = matchBasis(segments);
  return most === undefined
    ? { confidence: "unmatched", reason: { type: "none" } }
    : { confidence: most.confidence, reason: most.reason };
};

// `host: name` from terminals and remote sessions; `page · site` and
// `page - site` from web pages.
const SHARED_CONTEXT = [
  { pattern: /^([^\s:]+): (.+)$/u, context: 1, own: 2 },
  // A site may contain hyphens (`my-site.com`); only a spaced hyphen separates.
  {
    pattern: /^(.+?) (?:·|\||-|–|—) ((?:(?! - )[^·|–—])+)$/u,
    context: 2,
    own: 1,
  },
] as const;

/** Context that several titles share says nothing about any of them, so it
 * is dropped: each title maps to its own part. */
export const cleanSharedContext = (evidence: readonly string[]) => {
  const cleaned = new Map(evidence.map((title) => [title, title]));
  let titles = [...evidence];
  for (const { pattern, context, own } of SHARED_CONTEXT) {
    const counts = new Map<string, number>();
    for (const title of titles) {
      const key = pattern.exec(title)?.at(context);
      if (key) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
    const strip = (title: string) => {
      const match = pattern.exec(title);
      const key = match?.at(context);
      const rest = match?.at(own);
      return key && rest && (counts.get(key) ?? 0) > 1 ? rest : title;
    };
    for (const [original, current] of cleaned) {
      cleaned.set(original, strip(current));
    }
    titles = [...new Set(titles.map(strip))];
  }
  return cleaned;
};

/** Titles a narrative template names per app before it stops. */
export const EVIDENCE_DETAIL_LIMIT = 3;

const TITLE_SEPARATORS = [" - ", " – ", " \u2014 "] as const;

/** Browsers title a window `page - Browser - Profile`; the app icon already
 * names the browser, so the title keeps only the page. */
export const withoutAppSuffix = (title: string, appName: string) => {
  let cut = title.length;
  for (const separator of TITLE_SEPARATORS) {
    const needle = `${separator}${appName}`;
    for (
      let index = title.indexOf(needle);
      index > 0;
      index = title.indexOf(needle, index + 1)
    ) {
      const rest = title.slice(index + needle.length);
      if (
        rest === "" ||
        TITLE_SEPARATORS.some((next) => rest.startsWith(next))
      ) {
        cut = Math.min(cut, index);
        break;
      }
    }
  }
  return title.slice(0, cut);
};

export const appEvidence = (
  segments: readonly MatchedSegment[],
): AppEvidence[] =>
  appTotals(segments).flatMap(({ identifier, name }) => {
    // A segment counts once per title, however many of its details name it.
    const byTitle = new Map<string, Set<MatchedSegment>>();
    for (const segment of segments) {
      if (segment.appIdentifier !== identifier) {
        continue;
      }
      for (const detail of segment.evidence) {
        const title = withoutAppSuffix(detail, name);
        const titled = byTitle.get(title) ?? new Set();
        titled.add(segment);
        byTitle.set(title, titled);
      }
    }
    const cleaned = cleanSharedContext([...byTitle.keys()]);
    const merged = new Map<string, Set<MatchedSegment>>();
    for (const [title, titled] of byTitle) {
      const own = cleaned.get(title) ?? title;
      merged.set(own, new Set([...(merged.get(own) ?? []), ...titled]));
    }
    const details = [...merged]
      .filter(([title]) => title.toLowerCase() !== name.toLowerCase())
      .map(([title, titled]) => ({
        title,
        durationMs: totalDurationMs([...titled]),
        matter: leadingMatter([...titled]),
      }))
      .sort(
        (left, right) =>
          right.durationMs - left.durationMs ||
          left.title.localeCompare(right.title),
      );
    return details.length > 0 ? [{ identifier, name, details }] : [];
  });

/** How some segments' time splits: the matter holding the most of it, and
 * the time no matter claimed. */
export const matterShare = (segments: readonly MatchedSegment[]) => {
  const totals = new Map<
    string,
    { durationMs: number; matter: DesktopTimeEntryMatterCandidate }
  >();
  let unmatchedMs = 0;
  for (const segment of segments) {
    const durationMs = segment.endMs - segment.startMs;
    if (segment.matter === null) {
      unmatchedMs += durationMs;
      continue;
    }
    const total = totals.get(segment.matter.id);
    totals.set(segment.matter.id, {
      durationMs: (total?.durationMs ?? 0) + durationMs,
      matter: segment.matter,
    });
  }
  const [leading = null] = [...totals.values()].sort(
    (left, right) =>
      right.durationMs - left.durationMs ||
      left.matter.id.localeCompare(right.matter.id),
  );
  return { leading, unmatchedMs };
};

/** The matter holding the most of some segments' time, or `null` when time
 * no matter claimed holds as much or more. */
export const leadingMatter = (
  segments: readonly MatchedSegment[],
): DesktopTimeEntryMatterCandidate | null => {
  const { leading, unmatchedMs } = matterShare(segments);
  return leading !== null && leading.durationMs > unmatchedMs
    ? leading.matter
    : null;
};

/** The matters one read under the member's own access can open, by id, and
 * the ids it answered could not be opened. */
type MatterAccess = {
  open: ReadonlyMap<string, DesktopTimeEntryMatterCandidate>;
  unavailable: ReadonlySet<string>;
};
const matterAccess = (
  candidates: readonly DesktopTimeEntryMatterCandidate[],
  resolved: readonly DesktopMatterResolution[],
): MatterAccess => {
  const open = new Map(candidates.map((matter) => [matter.id, matter]));
  const unavailable = new Set<string>();
  for (const resolution of resolved) {
    switch (resolution.type) {
      case "accessible":
        open.set(resolution.matter.id, resolution.matter);
        break;
      case "inaccessible":
        unavailable.add(resolution.id);
        break;
      default:
        resolution satisfies never;
        panic("Unknown matter access");
    }
  }
  return { open, unavailable };
};

type RecordedMatterIdsOptions = {
  segments: readonly { matterId?: string | null }[];
  manualAssignments: readonly ActivityManualAssignment[];
};
/** Every matter the day's own records name, each once. */
export const recordedMatterIds = ({
  segments,
  manualAssignments,
}: RecordedMatterIdsOptions) => [
  ...new Set([
    ...segments.flatMap(({ matterId }) => (matterId ? [matterId] : [])),
    ...manualAssignments.map(({ matterId }) => matterId),
  ]),
];

type UnresolvedMatterIdsOptions = {
  ids: readonly string[];
  candidates: readonly DesktopTimeEntryMatterCandidate[];
  resolved: readonly DesktopMatterResolution[];
};
/** The recorded ids no read has answered for yet, in a stable order. An id
 * that is not a matter id cannot name one, so it is never asked for. */
export const unresolvedMatterIds = ({
  ids,
  candidates,
  resolved,
}: UnresolvedMatterIdsOptions) => {
  const { open, unavailable } = matterAccess(candidates, resolved);
  return ids
    .filter(
      (id) => !open.has(id) && !unavailable.has(id) && isDesktopMatterId(id),
    )
    .sort();
};

const reviewEdges = (ranges: readonly { startMs: number; endMs: number }[]) =>
  [...new Set(ranges.flatMap(({ startMs, endMs }) => [startMs, endMs]))].sort(
    (left, right) => left - right,
  );

const timedRange = <T extends ActivityRange>(range: T) => ({
  ...range,
  startMs: Temporal.Instant.from(range.start).epochMilliseconds,
  endMs: Temporal.Instant.from(range.end).epochMilliseconds,
});

/** Splitting at every review boundary prevents assignments or receipts from
 * claiming time beyond the exact range the user selected. A matter recorded
 * under {@link BRIEF_MS} is listed among the brief touches instead of the
 * groups. */
export const matchDay = ({
  segments,
  candidates,
  resolved,
  captureDetails,
  manualAssignments,
  draftedEntries,
  closedRanges = [],
  learning,
  nowMs,
}: MatchDayOptions) => {
  const access = matterAccess(candidates, resolved);
  const matchRule = prepareMatterRuleMatcher(learning.rules, (id) =>
    access.open.has(id),
  );
  const orderedCandidates = [...access.open.values()].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
  const distinctiveTokens = distinctiveTokenIndex(orderedCandidates);
  const assignments = manualAssignments.map(timedRange);
  const drafted = draftedEntries.map(timedRange);
  const closed = closedRanges.map(timedRange);
  const edges = reviewEdges([...assignments, ...drafted, ...closed]);
  let edgeIndex = 0;
  const matchedSegments: MatchedSegment[] = [];
  // The recorder normally produces a single timeline. If two samples
  // overlap, retain the first source for their shared minutes and only
  // match the second source's uncovered tail. Saved entries are independent.
  let recordedUntil = Number.NEGATIVE_INFINITY;
  for (const original of segments) {
    const from = Math.max(original.startMs, recordedUntil);
    if (original.endMs <= from) {
      continue;
    }
    recordedUntil = original.endMs;
    while ((edges.at(edgeIndex) ?? Number.POSITIVE_INFINITY) <= from) {
      edgeIndex++;
    }
    const boundaries = [from];
    while ((edges.at(edgeIndex) ?? Number.POSITIVE_INFINITY) < original.endMs) {
      const edge = edges.at(edgeIndex);
      if (edge !== undefined) {
        boundaries.push(edge);
      }
      edgeIndex++;
    }
    boundaries.push(original.endMs);
    for (let index = 1; index < boundaries.length; index++) {
      const startMs = boundaries.at(index - 1);
      const endMs = boundaries.at(index);
      if (startMs === undefined || endMs === undefined || endMs <= startMs) {
        continue;
      }
      const segment = { ...original, startMs, endMs };
      let assignment: (typeof assignments)[number] | undefined;
      for (const range of assignments) {
        if (containsRange(range, segment)) {
          assignment = range;
        }
      }
      const matched = matchSegment({
        segment,
        candidates: orderedCandidates,
        access,
        distinctiveTokens,
        learning,
        nowMs,
        captureDetails,
        assignment,
        matchRule,
        drafted: drafted.some((range) => containsRange(range, segment)),
      });
      if (closed.some((range) => containsRange(range, segment))) {
        matched.unconfirmed = true;
      }
      matchedSegments.push(matched);
    }
  }
  const grouped = new Map<string, MatchedSegment[]>();
  for (const segment of matchedSegments) {
    if (segment.drafted || segment.unconfirmed || segment.matter === null) {
      continue;
    }
    const group = grouped.get(segment.matter.id);
    if (group) {
      group.push(segment);
    } else {
      grouped.set(segment.matter.id, [segment]);
    }
  }
  const toGroup = (
    id: string,
    group: MatchedSegment[],
    session: WorkSession | null,
  ): Omit<
    DayReviewGroup,
    "segmentMinutes" | "slivers" | "workedMinutes"
  > | null => {
    const first = group.at(0);
    if (!first) {
      return null;
    }
    const { confidence, reason } = groupMatch(group);
    return {
      id,
      matter: first.matter,
      session,
      confidence,
      reason,
      evidence: appEvidence(group),
      apps: appTotals(group),
      segments: group,
      ranges: segmentRanges(group),
      durationMs: totalDurationMs(group),
    };
  };
  const openSessions = unmatchedSessions(
    matchedSegments.filter(
      (segment) =>
        !segment.drafted && !segment.unconfirmed && segment.matter === null,
    ),
  );
  const groups = [
    ...[...grouped].map(([id, group]) => toGroup(id, group, null)),
    ...openSessions.map(({ id, segments: session, work }) =>
      toGroup(id, session, work),
    ),
  ].filter((group) => group !== null);
  // A member's own assignment is never a brief touch, however short, even
  // when most of the group's time came to the matter another way.
  const briefTouches = groups.filter(
    (group) =>
      group.matter !== null &&
      group.durationMs < BRIEF_MS &&
      !group.segments.some(({ confidence }) => confidence === "manual"),
  );
  const suggested = groups.filter(
    (group) => group.matter !== null && !briefTouches.includes(group),
  );
  const minutes = segmentMinutes(matchedSegments, dayRow);
  const claimedMinutes = (
    rowSegments: readonly MatchedSegment[],
  ): Pick<DayReviewGroup, "segmentMinutes" | "workedMinutes"> => {
    const claimed = rowSegments.map(
      (segment) =>
        minutes.get(segment) ??
        panic("A row's segment is one of the day's segments"),
    );
    return {
      segmentMinutes: claimed,
      workedMinutes: claimed.reduce((sum, value) => sum + value, 0),
    };
  };
  const slivers = sliversByMatter(matchedSegments);
  const offeredSlivers = (id: string) => {
    const offered = slivers.get(id) ?? [];
    return offered.length > 0 &&
      keepsOtherMinutes(matchedSegments, minutes, id, offered)
      ? offered
      : [];
  };
  const sessions = groups
    .filter((group) => group.matter === null)
    .map((group) => ({
      ...group,
      ...claimedMinutes(group.segments),
      slivers: [],
    }));
  // Work no matter claimed is never a brief touch of a matter: a session too
  // short to review alone waits in the day's short activities.
  const unmatched = sessions.filter(({ durationMs }) => durationMs >= BRIEF_MS);
  return {
    /** Every matter this read can open, by id. */
    openMatters: access.open,
    segments: matchedSegments,
    groups: [
      ...suggested.map((group) => ({
        ...group,
        ...claimedMinutes(group.segments),
        slivers: offeredSlivers(group.id),
      })),
      ...unmatched,
    ].sort(
      (left, right) =>
        Number(left.matter === null) - Number(right.matter === null) ||
        right.durationMs - left.durationMs ||
        left.id.localeCompare(right.id),
    ),
    /** Work no matter claimed, recorded too briefly to review alone,
     * longest first. */
    briefSessions: sessions
      .filter(({ durationMs }) => durationMs < BRIEF_MS)
      .sort(
        (left, right) =>
          right.durationMs - left.durationMs || left.id.localeCompare(right.id),
      ),
    /** Matters recorded too briefly to suggest, longest first; one that
     * claims no whole minute of the day is no brief touch. */
    briefTouches: briefTouches
      .map((group) => ({
        ...group,
        ...claimedMinutes(group.segments),
        slivers: [],
      }))
      .filter(({ workedMinutes: claimed }) => claimed > 0)
      .sort(
        (left, right) =>
          right.durationMs - left.durationMs || left.id.localeCompare(right.id),
      ),
  };
};

/**
 * Time no matter claimed, as pieces of work: each recognizable document,
 * window, call, site or app, its stretches no more than
 * {@link SUGGESTION_RUN_GAP_MS} apart. A session is named by its piece of
 * work and its first start, so it keeps its identity while recording adds to
 * it.
 */
const unmatchedSessions = (segments: readonly MatchedSegment[]) => {
  const open = new Map<
    string,
    { id: string; endMs: number; segments: MatchedSegment[]; work: WorkSession }
  >();
  const sessions: {
    id: string;
    segments: MatchedSegment[];
    work: WorkSession;
  }[] = [];
  for (const segment of [...segments].sort(
    (left, right) => left.startMs - right.startMs,
  )) {
    const { key, ...work } = workSession(segment);
    const current = open.get(key);
    if (
      current !== undefined &&
      segment.startMs - current.endMs <= SUGGESTION_RUN_GAP_MS
    ) {
      current.segments.push(segment);
      current.endMs = Math.max(current.endMs, segment.endMs);
      continue;
    }
    const session = {
      id: `unmatched:${key}@${segment.startMs}`,
      endMs: segment.endMs,
      segments: [segment],
      work,
    };
    open.set(key, session);
    sessions.push(session);
  }
  return sessions;
};

/**
 * The row each of the day's segments counts in for its minutes: its
 * matter's, or for time no matter claimed, its piece of work's over the
 * whole day, however far apart its stretches are. Only an assignment moves
 * a segment to another row; creating an entry never does.
 */
const dayRow = (segment: MatchedSegment) =>
  segment.matter === null
    ? `work:${workSession(segment).key}`
    : `matter:${segment.matter.id}`;

/**
 * The whole minutes each of the day's segments claims, by one rule for every
 * row. The day's rows take turns in the order they began, each segment of a
 * row in time order, and each segment takes the whole minutes it adds to
 * the running total. So the rows together claim the day's recorded minutes
 * rounded down once, no remainder is lost between rows, a run of a row's
 * time claims within a minute of itself, and creating an entry changes no
 * segment's minutes.
 */
const segmentMinutes = (
  segments: readonly MatchedSegment[],
  rowOf: (segment: MatchedSegment) => string,
) => {
  const rows = new Map<string, MatchedSegment[]>();
  for (const segment of [...segments].sort(
    (left, right) => left.startMs - right.startMs || left.endMs - right.endMs,
  )) {
    const key = rowOf(segment);
    rows.set(key, [...(rows.get(key) ?? []), segment]);
  }
  // A map keeps its keys in insertion order: the order the rows began.
  const minutes = new Map<MatchedSegment, number>();
  let recordedMs = 0;
  for (const segment of [...rows.values()].flat()) {
    const before = Math.floor(recordedMs / MINUTE_MS);
    recordedMs += segment.endMs - segment.startMs;
    minutes.set(segment, Math.floor(recordedMs / MINUTE_MS) - before);
  }
  return minutes;
};

/**
 * Whether taking a matter's slivers in leaves the minutes of every other
 * segment as they are: of every other row, and of the entries the matter's
 * row already holds. An entry keeps the minutes it was created with, so a
 * minute that moved away from it afterwards would be claimed twice; slivers
 * that would move one are not offered.
 */
const keepsOtherMinutes = (
  segments: readonly MatchedSegment[],
  before: ReadonlyMap<MatchedSegment, number>,
  matterId: string,
  slivers: readonly MatchedSegment[],
) => {
  const taken = new Set(slivers);
  const row = `matter:${matterId}`;
  const after = segmentMinutes(segments, (segment) =>
    taken.has(segment) ? row : dayRow(segment),
  );
  return segments.every(
    (segment) =>
      taken.has(segment) ||
      (dayRow(segment) === row && !segment.drafted && !segment.unconfirmed) ||
      after.get(segment) === before.get(segment),
  );
};

/** The exact ranges an entry made of these segments covers. */
export const segmentRanges = (
  segments: readonly MatchedSegment[],
): ActivityRange[] =>
  segments.map(({ startMs, endMs }) => ({
    start: Temporal.Instant.fromEpochMilliseconds(startMs).toString(),
    end: Temporal.Instant.fromEpochMilliseconds(endMs).toString(),
  }));

/** Where a segment's time stands for slivers: a matter's; recorded with no
 * matter at all; or taken, because an entry already holds it or it was
 * recorded with a matter the review did not offer, which is that matter's
 * and never another's. */
type SliverRole =
  { matterId: string; type: "matter" } | { type: "free" } | { type: "taken" };

const sliverRole = (segment: MatchedSegment | undefined): SliverRole => {
  if (segment === undefined || segment.drafted || segment.unconfirmed) {
    return { type: "taken" };
  }
  if (segment.matter !== null) {
    return { matterId: segment.matter.id, type: "matter" };
  }
  return segment.matterId === null ? { type: "free" } : { type: "taken" };
};

/**
 * Each matter's slivers: a run of time recorded with no matter, under
 * {@link BRIEF_MS} in all, whose neighbours on both sides are that one
 * matter's own time no more than {@link SUGGESTION_RUN_GAP_MS} away. Time
 * recorded on another matter, or already in an entry, never is one: offering
 * it would count one instant twice.
 */
const sliversByMatter = (segments: readonly MatchedSegment[]) => {
  const ordered = [...segments].sort(
    (left, right) => left.startMs - right.startMs,
  );
  const slivers = new Map<string, MatchedSegment[]>();
  for (let start = 0; start < ordered.length;) {
    let end = start;
    while (
      end < ordered.length &&
      sliverRole(ordered.at(end)).type === "free"
    ) {
      end++;
    }
    if (end === start) {
      start++;
      continue;
    }
    const run = ordered.slice(start, end);
    const before = start > 0 ? ordered.at(start - 1) : undefined;
    const after = ordered.at(end);
    start = end;
    const beforeRole = sliverRole(before);
    const afterRole = sliverRole(after);
    const first = run.at(0);
    const last = run.at(-1);
    if (
      beforeRole.type !== "matter" ||
      afterRole.type !== "matter" ||
      beforeRole.matterId !== afterRole.matterId ||
      before === undefined ||
      after === undefined ||
      first === undefined ||
      last === undefined ||
      totalDurationMs(run) >= BRIEF_MS ||
      first.startMs - before.endMs > SUGGESTION_RUN_GAP_MS ||
      after.startMs - last.endMs > SUGGESTION_RUN_GAP_MS
    ) {
      continue;
    }
    slivers.set(beforeRole.matterId, [
      ...(slivers.get(beforeRole.matterId) ?? []),
      ...run,
    ]);
  }
  return slivers;
};

/** The member's own entries on the reviewed day, as far as they were read. */
export type DayEntriesRead =
  | { type: "loading" }
  | { entries: DesktopDayEntriesResponse["entries"]; type: "ready" }
  | { type: "failed" };

/** What a suggestion says about its matter's time recorded elsewhere. */
export type RecordedElsewhere =
  | { type: "none" }
  | { minutes: number; type: "recorded" }
  /** The day's entries could not be read, so a duplicate cannot be ruled
   * out. */
  | { type: "unknown" };

type RecordedElsewhereOptions = {
  dayEntries: DayEntriesRead;
  /** The entries this computer created for the day. */
  draftedEntries: MatchDayOptions["draftedEntries"];
  /** The suggestion's matter, `null` before one is chosen. */
  matterId: string | null;
};

/**
 * The time already on a suggestion's matter for the reviewed day that this
 * computer did not submit: from another computer or the web. An entry this
 * computer created stays its own wherever it was edited later, and so do the
 * parts it was split into.
 */
export const recordedElsewhere = ({
  dayEntries,
  draftedEntries,
  matterId,
}: RecordedElsewhereOptions): RecordedElsewhere => {
  if (matterId === null) {
    return { type: "none" };
  }
  switch (dayEntries.type) {
    case "loading":
      return { type: "none" };
    case "failed":
      return { type: "unknown" };
    case "ready": {
      const ownEntryIds = new Set(draftedEntries.map(({ entryId }) => entryId));
      let minutes = 0;
      for (const entry of dayEntries.entries) {
        const own =
          ownEntryIds.has(entry.id) ||
          (entry.splitFrom !== null && ownEntryIds.has(entry.splitFrom));
        if (entry.matterId === matterId && !own) {
          minutes += entry.durationMinutes;
        }
      }
      return minutes > 0 ? { type: "recorded", minutes } : { type: "none" };
    }
    default:
      dayEntries satisfies never;
      return panic("Unknown day entries read");
  }
};

type DayEntry = DesktopDayEntriesResponse["entries"][number];

/**
 * The day's entries in day order, as the calendar shows them. An entry this
 * computer created, and each part split from one, sits at the start of its
 * earliest drafted time. An entry from another computer or the web holds no
 * time of day, so those follow, in the order they were made.
 */
export const entriesInDayOrder = (
  entries: readonly DayEntry[],
  draftedEntries: MatchDayOptions["draftedEntries"],
): DayEntry[] => {
  const startMs = new Map<string, number>();
  for (const { entryId, start } of draftedEntries) {
    const ms = Temporal.Instant.from(start).epochMilliseconds;
    startMs.set(entryId, Math.min(ms, startMs.get(entryId) ?? ms));
  }
  const startOf = ({ id, splitFrom }: DayEntry) =>
    startMs.get(id) ??
    (splitFrom === null ? undefined : startMs.get(splitFrom)) ??
    Number.POSITIVE_INFINITY;
  // `map` gives a fresh array to sort in place: older WebViews lack
  // `toSorted`. The sort is stable, so entries without a time keep the
  // order they came in.
  return entries
    .map((entry) => ({ entry, startMs: startOf(entry) }))
    .sort((left, right) =>
      left.startMs === right.startMs ? 0 : left.startMs - right.startMs,
    )
    .map(({ entry }) => entry);
};

/** The timesheet's side of the day, as far as it was read. */
export type DayLineTimesheet =
  | { type: "loading" }
  | { type: "failed" }
  | { type: "ready"; enteredMinutes: number; billedMinutes: number };

/**
 * The day reconciled with the timesheet: what Activity recorded, what the
 * timesheet holds, the recorded time no entry holds yet, the time Activity
 * could not record, and what the timesheet bills. `null` where it is not
 * known.
 */
export type DayLine = {
  recordedMs: number;
  /** Recorded time no entry holds yet, skipped rows included. */
  unassignedMs: number;
  /** Of that, the time in rows the member skipped. */
  skippedMs: number;
  /** Time Activity could not record; `null` when its outages are
   * unreadable. */
  missingMs: number | null;
  timesheet: DayLineTimesheet;
};

type DayLineOptions = {
  segments: readonly Pick<MatchedSegment, "drafted" | "endMs" | "startMs">[];
  skippedMs: number;
  /** The day's outages, `null` when they are unreadable. */
  outages: readonly { startMs: number; endMs: number }[] | null;
  dayEntries: DayEntriesRead;
};

/** The length of the union of `ranges`: overlapping time counts once. */
const coveredMs = (ranges: readonly { startMs: number; endMs: number }[]) => {
  let total = 0;
  let reachedMs = Number.NEGATIVE_INFINITY;
  // A copy sorted in place: older WebViews lack `toSorted`.
  for (const { startMs, endMs } of [...ranges].sort(
    (left, right) => left.startMs - right.startMs,
  )) {
    const from = Math.max(startMs, reachedMs);
    if (endMs > from) {
      total += endMs - from;
      reachedMs = endMs;
    }
  }
  return total;
};

export const dayLine = ({
  segments,
  skippedMs,
  outages,
  dayEntries,
}: DayLineOptions): DayLine => {
  const recordedMs = coveredMs(segments);
  const unassignedMs =
    recordedMs - coveredMs(segments.filter((segment) => segment.drafted));
  let timesheet: DayLineTimesheet;
  switch (dayEntries.type) {
    case "loading":
    case "failed":
      timesheet = { type: dayEntries.type };
      break;
    case "ready":
      timesheet = {
        type: "ready",
        enteredMinutes: dayEntries.entries.reduce(
          (total, entry) => total + entry.durationMinutes,
          0,
        ),
        billedMinutes: dayEntries.entries.reduce(
          (total, entry) => total + entry.billedMinutes,
          0,
        ),
      };
      break;
    default:
      dayEntries satisfies never;
      return panic("Unknown day entries read");
  }
  return {
    recordedMs,
    unassignedMs,
    skippedMs: Math.min(unassignedMs, skippedMs),
    missingMs: outages === null ? null : coveredMs(outages),
    timesheet,
  };
};
