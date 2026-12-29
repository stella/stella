import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import type { DesktopTimeEntryMatterCandidate } from "@stll/api-contract/desktop-time-entries";
import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { Temporal } from "@stll/time";

import {
  activityBlocks,
  appRows,
  BLOCK_DETAIL_APP_LIMIT,
  blockDetails,
  calendarHours,
  combinedSuggestion,
  combinedSuggestionId,
  contiguousRuns,
  draftedBillable,
  draftedBlocks,
  entryBillable,
  hourRowAt,
  manualDefaultRange,
  manualSuggestion,
  matchedSuggestions,
  nextSuggestion,
  rangeBreakdown,
  reviewSuggestions,
  segmentTitles,
  shortSegmentThresholdMs,
  suggestionPieces,
  suggestionSummary,
  titleRows,
  TOPIC_BRIDGE_GAP_MS,
  wallClockTime,
  withMovedEdge,
} from "../src/activity/activity-calendar-logic";
import type { BillableState } from "../src/activity/activity-calendar-logic";
import { timedSegments } from "../src/activity/activity-logic";
import type { ActivitySegment } from "../src/activity/activity-types";
import { BRIEF_MS, dayLine, matchDay } from "../src/activity/day-review-logic";
import { EMPTY_MATTER_LEARNING } from "../src/activity/matter-learning";

const MINUTE = 60_000;
const DAY_START = Date.UTC(2026, 9, 9, 8, 0);
const NOW_MS = Date.UTC(2026, 9, 10);
const at = (minute: number) =>
  new Date(DAY_START + minute * MINUTE).toISOString();
const ms = (minute: number) => DAY_START + minute * MINUTE;
const instantPairs = (ranges: readonly { start: string; end: string }[]) =>
  ranges.map(({ start, end }) => [
    Temporal.Instant.from(start).epochMilliseconds,
    Temporal.Instant.from(end).epochMilliseconds,
  ]);

const matter = (id: string, name: string) =>
  ({
    id,
    name,
    reference: null,
    color: null,
    clientName: null,
    signals: {
      lastWorkedAt: null,
      newlyAssignedAt: null,
      upcomingDeadline: null,
    },
    billableByDefault: true,
  }) satisfies DesktopTimeEntryMatterCandidate;
const LEASE = matter("lease", "Beta lease");
const SERVICES = matter("services", "Service agreement");

type SegmentOptions = {
  from: number;
  to: number;
  app?: string | undefined;
  title?: string | undefined;
  matterId?: string | undefined;
  call?: boolean | undefined;
};
const APP_NAMES: Record<string, string> = {
  browser: "Example Browser",
  editor: "Example Editor",
  meetings: "Example Meetings",
};
const segment = ({
  from,
  to,
  app = "editor",
  title,
  matterId,
  call,
}: SegmentOptions): ActivitySegment => ({
  appIdentifier: `com.example.${app}`,
  appName: APP_NAMES[app] ?? app,
  ...(call === undefined ? {} : { call }),
  start: at(from),
  end: at(to),
  matterId: matterId ?? null,
  windowTitle: title ?? null,
  browserHost: null,
});

const day = (
  segments: ActivitySegment[],
  draftedEntries: { start: string; end: string; entryId: string }[] = [],
) =>
  matchDay({
    segments: timedSegments(segments),
    candidates: [LEASE, SERVICES],
    resolved: [],
    learning: EMPTY_MATTER_LEARNING,
    nowMs: NOW_MS,
    captureDetails: true,
    manualAssignments: [],
    draftedEntries,
  });

describe("activity blocks", () => {
  test("quick switching between apps with no matter is one block, and no segment is lost", () => {
    // Ten-second pauses between switches, as the recorder leaves them.
    const pause = 10_000;
    const switches = Array.from({ length: 12 }, (_, index) =>
      segment({
        from: index * 2,
        to: index * 2 + 2 - pause / MINUTE,
        app: index % 2 === 0 ? "editor" : "browser",
        title: `Window ${String(index % 3)}`,
      }),
    );
    const { segments } = day(switches);
    for (const granularity of [15, 30, 60] as const) {
      const blocks = activityBlocks(segments, granularity);
      expect(blocks).toHaveLength(1);
      expect(blocks.flatMap(({ sources }) => sources)).toHaveLength(
        segments.length,
      );
      expect(blocks.at(0)).toMatchObject({ matter: null, startMs: ms(0) });
      // Both apps had the same time, so their order is not part of this.
      expect(
        blocks
          .at(0)
          ?.apps.map(({ identifier }) => identifier)
          .toSorted((left, right) => left.localeCompare(right)),
      ).toEqual(["com.example.browser", "com.example.editor"]);
    }
  });

  test("a matter's time is one block through other apps and short pauses", () => {
    const { segments } = day([
      segment({ from: 0, to: 12, matterId: "lease", title: "Lease.docx" }),
      // A quick look at mail, then back after a pause under two minutes.
      segment({ from: 12, to: 13, app: "browser", title: "Inbox" }),
      segment({ from: 14.5, to: 30, matterId: "lease", title: "Lease.docx" }),
      segment({
        from: 30,
        to: 41,
        app: "browser",
        matterId: "lease",
        title: "Land registry",
      }),
    ]);
    const blocks = activityBlocks(segments, 30);
    expect(blocks).toHaveLength(1);
    expect(blocks.at(0)).toMatchObject({
      matter: { id: "lease" },
      startMs: ms(0),
      endMs: ms(41),
      title: "Lease.docx",
    });
    expect(blocks.at(0)?.apps.map(({ identifier }) => identifier)).toEqual([
      "com.example.editor",
      "com.example.browser",
    ]);
  });

  test("a pause longer than the bridge splits a topic, and a short matter stretch keeps its block", () => {
    const resume = 40 + TOPIC_BRIDGE_GAP_MS / MINUTE + 1;
    const { segments } = day([
      segment({ from: 0, to: 20, matterId: "lease" }),
      // Three minutes on another matter between two stretches of the lease.
      segment({ from: 20, to: 23, matterId: "services" }),
      segment({ from: 23, to: 40, matterId: "lease" }),
      // Back on the lease after a pause longer than the bridge.
      segment({ from: resume, to: 70, matterId: "lease" }),
    ]);
    expect(
      activityBlocks(segments, 60).map((block) => [
        block.matter?.id,
        block.startMs,
        block.endMs,
      ]),
    ).toEqual([
      ["lease", ms(0), ms(20)],
      ["services", ms(20), ms(23)],
      ["lease", ms(23), ms(40)],
      ["lease", ms(resume), ms(70)],
    ]);
  });

  test("a quick look at another app between two short pauses keeps a matter in one block", () => {
    const { segments } = day([
      segment({ from: 0, to: 10, matterId: "lease" }),
      // A minute's pause, a minute in the inbox, a minute and a half's pause.
      segment({ from: 11, to: 12, app: "browser", title: "Inbox" }),
      segment({ from: 13.5, to: 25, matterId: "lease" }),
    ]);
    expect(
      activityBlocks(segments, 30).map((block) => [
        block.matter?.id,
        block.startMs,
        block.endMs,
        block.sources.length,
      ]),
    ).toEqual([["lease", ms(0), ms(25), 3]]);
  });

  test("a pause longer than the bridge on either side of a quick look splits the matter", () => {
    const { segments } = day([
      segment({ from: 0, to: 10, matterId: "lease" }),
      segment({ from: 13, to: 14, app: "browser", title: "Inbox" }),
      segment({ from: 15, to: 25, matterId: "lease" }),
    ]);
    expect(
      activityBlocks(segments, 30).map((block) => [
        block.matter?.id,
        block.startMs,
        block.endMs,
      ]),
    ).toEqual([
      ["lease", ms(0), ms(10)],
      ["lease", ms(13), ms(25)],
    ]);
  });

  test("time no matter claimed splits by the document it was on", () => {
    const { segments } = day([
      segment({ from: 0, to: 25, title: "Board minutes.docx" }),
      segment({ from: 25, to: 26, app: "browser", title: "Inbox" }),
      segment({ from: 26, to: 50, title: "Engagement letter.docx" }),
    ]);
    const blocks = activityBlocks(segments, 30);
    expect(blocks.map(({ title }) => title)).toEqual([
      "Board minutes.docx",
      "Engagement letter.docx",
    ]);
    // The minute in the inbox joins a neighbour instead of drawing a sliver.
    expect(blocks.flatMap(({ sources }) => sources)).toHaveLength(3);
  });

  test("blocks keep every segment once, and only an isolated stretch with no matter is shorter than a label", () => {
    // Deterministic pseudo-random days: segments of 10 s to 25 min, pauses of
    // 0 to 4 min, on two matters or none, three apps and four titles.
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const apps = ["editor", "browser", "mail"] as const;
    const matterFor = (pick: number) => {
      if (pick < 0.3) {
        return "lease";
      }
      return pick < 0.45 ? "services" : undefined;
    };
    for (let round = 0; round < 40; round += 1) {
      const generated: ActivitySegment[] = [];
      let minute = 0;
      for (let index = 0; index < 60; index += 1) {
        minute += random() < 0.5 ? 0 : random() * 4;
        const length = 1 / 6 + random() * 25 * (random() < 0.7 ? 0.1 : 1);
        const pick = random();
        generated.push(
          segment({
            from: minute,
            to: minute + length,
            app: apps[Math.floor(random() * apps.length)],
            title: `Title ${String(Math.floor(random() * 4))}`,
            matterId: matterFor(pick),
          }),
        );
        minute += length;
      }
      const { segments } = day(generated);
      for (const granularity of [15, 30, 60] as const) {
        const blocks = activityBlocks(segments, granularity);
        const placed = blocks.flatMap(({ sources }) => sources);
        expect(placed).toHaveLength(segments.length);
        expect(new Set(placed).size).toBe(segments.length);
        const threshold = shortSegmentThresholdMs(granularity);
        for (const [index, block] of blocks.entries()) {
          for (const source of block.sources) {
            expect(source.startMs).toBeGreaterThanOrEqual(block.startMs);
            expect(source.endMs).toBeLessThanOrEqual(block.endMs);
            if (source.matter !== null) {
              // A matter's own time is never drawn under another matter.
              expect(block.matter?.id).toBe(source.matter.id);
            }
          }
          if (
            block.matter === null &&
            block.endMs - block.startMs < threshold
          ) {
            const before = blocks[index - 1];
            const after = blocks[index + 1];
            // A brief block left alone is a pause from every block, and more
            // than a label line from every other brief block with no matter.
            const apart = (other: (typeof blocks)[number] | undefined) => {
              if (other === undefined) {
                return true;
              }
              const gapMs =
                other.startMs > block.startMs
                  ? other.startMs - block.endMs
                  : block.startMs - other.endMs;
              const otherBrief =
                other.matter === null &&
                other.endMs - other.startMs < threshold;
              return gapMs > (otherBrief ? threshold : TOPIC_BRIDGE_GAP_MS);
            };
            expect(apart(before)).toBe(true);
            expect(apart(after)).toBe(true);
          }
          // Drawn at least a label line tall, never over the next block.
          const next = blocks[index + 1];
          expect(block.drawnEndMs).toBeGreaterThanOrEqual(block.endMs);
          expect(next === undefined || block.drawnEndMs <= next.startMs).toBe(
            true,
          );
          expect(
            block.drawnEndMs - block.startMs >= threshold ||
              block.drawnEndMs === next?.startMs,
          ).toBe(true);
        }
      }
    }
  });

  test("brief stretches a few minutes apart are one block, drawn a label line tall when alone", () => {
    const { segments } = day([
      segment({ from: 0, to: 1, title: "Inbox" }),
      segment({ from: 4, to: 5, app: "browser", title: "News" }),
      segment({ from: 9, to: 10, title: "Calendar" }),
      // Alone: more than a label line from anything.
      segment({ from: 40, to: 41, app: "browser", title: "Weather" }),
    ]);
    const threshold = shortSegmentThresholdMs(15);
    expect(threshold).toBeGreaterThan(9 * MINUTE);
    expect(
      activityBlocks(segments, 15).map((block) => [
        block.startMs,
        block.endMs,
        block.drawnEndMs,
        block.sources.length,
      ]),
    ).toEqual([
      [ms(0), ms(10), ms(0) + threshold, 3],
      [ms(40), ms(41), ms(40) + threshold, 1],
    ]);
  });

  test("a block takes the topic holding half its time, and none when nothing does", () => {
    const { segments } = day([
      // Mostly one document: its topic.
      segment({ from: 0, to: 6, title: "Board minutes.docx" }),
      segment({ from: 6, to: 8, app: "browser", title: "Court calendar" }),
      segment({ from: 8, to: 30, title: "Board minutes.docx" }),
      // Quick switching between four unrelated windows: no topic.
      segment({ from: 60, to: 62, title: "Inbox" }),
      segment({ from: 62, to: 64, app: "browser", title: "News" }),
      segment({ from: 64, to: 66, title: "Calendar" }),
      segment({ from: 66, to: 68, app: "browser", title: "Weather" }),
      // A matter's time: the matter.
      segment({ from: 90, to: 120, matterId: "lease" }),
    ]);
    expect(
      activityBlocks(segments, 15).map(({ startMs, topic }) => [
        startMs,
        topic,
      ]),
    ).toEqual([
      [ms(0), "title:board minutes.docx"],
      [ms(60), null],
      [ms(90), "matter:lease"],
    ]);
  });

  test("a block is named by the topic that sets its colour, never by time it took in", () => {
    const { segments } = day([
      // Brief stretches joined into one: mostly an untitled call, with a
      // titled document in between.
      segment({ from: 0, to: 3, app: "meetings", call: true }),
      segment({ from: 3, to: 5, title: "Draft.docx" }),
      segment({ from: 5, to: 8, app: "meetings", call: true }),
      // Quick switching between four unrelated windows: no topic, no name.
      segment({ from: 60, to: 62, title: "Inbox" }),
      segment({ from: 62, to: 64, app: "browser", title: "News" }),
      segment({ from: 64, to: 66, title: "Calendar" }),
      segment({ from: 66, to: 68, app: "browser", title: "Weather" }),
    ]);
    expect(
      activityBlocks(segments, 15).map(
        ({ topic, title, topicApp, sources }) => ({
          topic,
          title,
          topicApp,
          sources: sources.length,
        }),
      ),
    ).toEqual([
      {
        topic: "call:com.example.meetings",
        title: null,
        topicApp: {
          appIdentifier: "com.example.meetings",
          appName: "Example Meetings",
          call: true,
        },
        sources: 3,
      },
      { topic: null, title: null, topicApp: null, sources: 4 },
    ]);
  });

  test("a block's details list its apps longest first with their longest title", () => {
    const { segments } = day([
      segment({ from: 0, to: 4, title: "Lease draft.docx" }),
      segment({ from: 4, to: 7, app: "browser", title: "Court calendar" }),
      segment({ from: 7, to: 9, title: "Engagement letter.docx" }),
      segment({ from: 9, to: 10, app: "browser" }),
      segment({ from: 10, to: 13, title: "Engagement letter.docx" }),
    ]);
    const details = blockDetails(segments, segmentTitles(segments));
    expect(details).toEqual({
      hiddenCount: 0,
      rows: [
        {
          durationMs: 9 * MINUTE,
          identifier: "com.example.editor",
          name: "Example Editor",
          title: "Engagement letter.docx",
        },
        {
          durationMs: 4 * MINUTE,
          identifier: "com.example.browser",
          name: "Example Browser",
          title: "Court calendar",
        },
      ],
    });
  });

  test("a block's details stop at the app limit, count the rest and lose no time", () => {
    const appCount = BLOCK_DETAIL_APP_LIMIT + 3;
    const { segments } = day(
      Array.from({ length: appCount }, (_, index) =>
        segment({
          from: index * 2,
          to: index * 2 + 2,
          app: `app-${String(index)}`,
        }),
      ),
    );
    const details = blockDetails(segments, segmentTitles(segments));
    expect(details.rows).toHaveLength(BLOCK_DETAIL_APP_LIMIT);
    expect(details.hiddenCount).toBe(appCount - BLOCK_DETAIL_APP_LIMIT);
    expect(
      details.rows.reduce((sum, row) => sum + row.durationMs, 0) +
        details.hiddenCount * 2 * MINUTE,
    ).toBe(appCount * 2 * MINUTE);
  });

  test("a stretch one label line tall stays its own block at every grid", () => {
    for (const granularity of [15, 30, 60] as const) {
      const threshold = shortSegmentThresholdMs(granularity);
      expect(threshold).toBeLessThan(granularity * MINUTE);
      const { segments } = day([
        segment({ from: 0, to: 30 }),
        segment({
          from: 30,
          to: 30 + Math.ceil(threshold / MINUTE),
          app: "browser",
        }),
        segment({ from: 30 + Math.ceil(threshold / MINUTE), to: 90 }),
      ]);
      expect(
        activityBlocks(segments, granularity).map(({ apps }) =>
          apps.map(({ identifier }) => identifier),
        ),
      ).toEqual([
        ["com.example.editor"],
        ["com.example.browser"],
        ["com.example.editor"],
      ]);
    }
  });

  test("titles lose the app suffix and the context the app's titles share", () => {
    const { segments } = day([
      segment({
        from: 0,
        to: 10,
        app: "browser",
        title: "Inbox · mail.example - Example Browser",
      }),
      segment({
        from: 10,
        to: 20,
        app: "browser",
        title: "Draft · mail.example - Example Browser",
      }),
      segment({ from: 20, to: 30, title: "Example Editor" }),
    ]);
    const titleOf = segmentTitles(segments);
    expect(segments.map(titleOf)).toEqual(["Inbox", "Draft", null]);
  });
});

describe("an activity block's stated time", () => {
  const recordedMs = (
    segments: readonly { endMs: number; startMs: number }[],
  ) => segments.reduce((sum, { endMs, startMs }) => sum + endMs - startMs, 0);
  const generatedSegment = fc.record({
    // Back to back, or a pause on either side of the two-minute bridge.
    gapMinutes: fc.oneof(
      fc.constant(0),
      fc.double({ max: 6, min: 0, noNaN: true }),
    ),
    // Many brief stretches, so short unmatched ones join matter blocks.
    lengthMinutes: fc.oneof(
      fc.double({ max: 3, min: 1 / 6, noNaN: true }),
      fc.double({ max: 45, min: 1 / 6, noNaN: true }),
    ),
    app: fc.constantFrom("editor", "browser", "mail"),
    title: fc.integer({ max: 3, min: 0 }),
    matterId: fc.constantFrom("lease", "services", undefined),
  });

  test(
    "a matter block states only its matter's own time, the time its suggestion counts",
    async () => {
      await assertProperty(
        "a matter block states only its matter's own time, the time its suggestion counts",
        fc.property(
          fc.array(generatedSegment, { maxLength: 40, minLength: 1 }),
          fc.constantFrom(15, 30, 60),
          (parts, granularity) => {
            let minute = 0;
            const generated = parts.map(
              ({ app, gapMinutes, lengthMinutes, matterId, title }) => {
                minute += gapMinutes;
                const generatedPart = segment({
                  app,
                  from: minute,
                  matterId,
                  title: `Title ${String(title)}`,
                  to: minute + lengthMinutes,
                });
                minute += lengthMinutes;
                return generatedPart;
              },
            );
            const { groups, segments } = day(generated);
            const blocks = activityBlocks(segments, granularity);
            for (const block of blocks) {
              const { matter: blockMatter } = block;
              const own =
                blockMatter === null
                  ? block.sources
                  : block.sources.filter(
                      (source) => source.matter?.id === blockMatter.id,
                    );
              expect(block.durationMs).toBe(recordedMs(own));
              // What a matter block took in is listed, never lost.
              expect(block.durationMs + recordedMs(block.joined)).toBe(
                recordedMs(block.sources),
              );
              expect(
                block.joined.every((source) => source.matter === null),
              ).toBe(true);
              if (blockMatter === null) {
                expect(block.joined).toEqual([]);
              }
            }
            for (const suggestion of matchedSuggestions(groups, new Set())) {
              const stated = blocks
                .filter((block) => block.matter?.id === suggestion.matter?.id)
                .reduce((sum, block) => sum + block.durationMs, 0);
              expect(stated).toBe(suggestion.durationMs);
            }
          },
        ),
      );
    },
    propertyTestTimeout(10_000),
  );

  test("a short unmatched look inside a matter's time is listed, not counted", () => {
    const { segments } = day([
      segment({ from: 0, to: 40, matterId: "lease", title: "Lease.docx" }),
      segment({ from: 40, to: 43, app: "browser", title: "News" }),
      segment({ from: 43, to: 90, matterId: "lease", title: "Lease.docx" }),
    ]);
    const [block, ...rest] = activityBlocks(segments, 30);
    expect(rest).toEqual([]);
    expect(block?.matter?.id).toBe("lease");
    expect(block?.durationMs).toBe(87 * MINUTE);
    expect(block?.joined.map(({ startMs }) => startMs)).toEqual([ms(40)]);
  });
});

describe("worked minutes", () => {
  const generatedSegment = fc.record({
    gapMinutes: fc.oneof(
      fc.constant(0),
      fc.double({ max: 6, min: 0, noNaN: true }),
    ),
    // Glances of seconds next to longer work, so brief touches and slivers
    // both occur.
    lengthMinutes: fc.oneof(
      fc.double({ max: 3, min: 1 / 12, noNaN: true }),
      fc.double({ max: 45, min: 1 / 12, noNaN: true }),
    ),
    app: fc.constantFrom("editor", "browser", "mail"),
    matterId: fc.constantFrom("lease", "services", "elsewhere", undefined),
  });
  type Range = { endMs: number; startMs: number };
  const overlapMs = (left: Range, right: Range) =>
    Math.max(
      0,
      Math.min(left.endMs, right.endMs) - Math.max(left.startMs, right.startMs),
    );
  const rangesOf = (ranges: readonly { start: string; end: string }[]) =>
    ranges.map(({ start, end }) => ({
      endMs: Temporal.Instant.from(end).epochMilliseconds,
      startMs: Temporal.Instant.from(start).epochMilliseconds,
    }));

  test(
    "suggestions never claim more than was recorded, each is its own segments' time, and no instant is in two entries",
    async () => {
      await assertProperty(
        "suggestions never claim more than was recorded, each is its own segments' time, and no instant is in two entries",
        fc.property(
          fc.array(generatedSegment, { maxLength: 40, minLength: 1 }),
          fc.array(
            fc.tuple(
              fc.integer({ min: 0, max: 600 }),
              fc.integer({ min: 1, max: 30 }),
            ),
            {
              maxLength: 3,
            },
          ),
          fc.constantFrom("none", "first", "afterAnEntry"),
          (parts, draftedSpans, slivers) => {
            let minute = 0;
            const generated = parts.map(
              ({ app, gapMinutes, lengthMinutes, matterId }) => {
                minute += gapMinutes;
                const part = segment({
                  app,
                  from: minute,
                  matterId,
                  title: "Inbox",
                  to: minute + lengthMinutes,
                });
                minute += lengthMinutes;
                return part;
              },
            );
            const draftedEntries = draftedSpans.map(
              ([from, length], index) => ({
                start: at(from),
                end: at(from + length),
                entryId: `entry-${String(index)}`,
              }),
            );
            type Options = Parameters<typeof matchDay>[0];
            const review = (
              manualAssignments: Options["manualAssignments"],
              entries: Options["draftedEntries"] = draftedEntries,
            ) =>
              matchDay({
                segments: timedSegments(generated),
                candidates: [LEASE, SERVICES],
                resolved: [],
                learning: EMPTY_MATTER_LEARNING,
                nowMs: NOW_MS,
                captureDetails: true,
                manualAssignments,
                draftedEntries: entries,
              });
            // Taking in offered slivers is the member's choice, one
            // suggestion at a time as the card does; the invariants hold
            // after it too.
            const takeSlivers = (
              before: Options["manualAssignments"],
              entries: Options["draftedEntries"],
            ) => {
              const assigned = [...before];
              const owners = matchedSuggestions(
                review(assigned, entries).groups,
                new Set(),
              ).map(({ id }) => id);
              for (const owner of owners) {
                const offered = matchedSuggestions(
                  review(assigned, entries).groups,
                  new Set(),
                ).find(({ id }) => id === owner);
                assigned.push(
                  ...(offered?.slivers ?? []).map(({ startMs, endMs }) => ({
                    start: new Date(startMs).toISOString(),
                    end: new Date(endMs).toISOString(),
                    matterId:
                      offered?.matter?.id ?? panic("A suggestion has a matter"),
                  })),
                );
              }
              return assigned;
            };
            const assignments =
              slivers === "first" ? takeSlivers([], draftedEntries) : [];
            const result = review(assignments);
            const suggestions = matchedSuggestions(result.groups, new Set());
            // Creating entries one suggestion at a time: what they claimed
            // and what is still suggested never exceed the time the day
            // recorded, as the day's rows share its minutes by one rule.
            const recordedMs = result.segments.reduce(
              (sum, { endMs, startMs }) => sum + endMs - startMs,
              0,
            );
            const entries = [...draftedEntries];
            let current = result;
            let assignedNow = assignments;
            let acceptedMinutes = 0;
            for (let step = 0; ; step++) {
              // Every row of the day claims minutes: suggestions, work no
              // matter claimed and the short activities.
              const claimedMinutes = [
                ...current.groups,
                ...current.briefSessions,
                ...current.briefTouches,
              ].reduce((sum, { workedMinutes }) => sum + workedMinutes, 0);
              expect(
                (acceptedMinutes + claimedMinutes) * MINUTE,
              ).toBeLessThanOrEqual(recordedMs);
              // Entries are made from matched and unmatched rows alike.
              const next = reviewSuggestions(current.groups, new Set()).at(0);
              if (next === undefined) {
                break;
              }
              acceptedMinutes += next.workedMinutes;
              entries.push(
                ...next.ranges.map((range) => ({
                  ...range,
                  entryId: `accepted-${String(step)}`,
                })),
              );
              current = review(assignedNow, entries);
              // Slivers taken in after an entry was made move no minute
              // away from it.
              if (slivers === "afterAnEntry" && step === 0) {
                assignedNow = takeSlivers(assignedNow, entries);
                current = review(assignedNow, entries);
              }
            }
            const drafted = rangesOf(draftedEntries);
            const claimed: Range[] = [];
            for (const suggestion of suggestions) {
              const ownMs = suggestion.segments.reduce(
                (sum, { endMs, startMs }) => sum + endMs - startMs,
                0,
              );
              expect(suggestion.durationMs).toBe(ownMs);
              // Each run of the matter's time between the entries that
              // already hold some of it claims within a minute of itself.
              const matterSegments = result.segments
                .filter(
                  ({ matter: owner }) => owner?.id === suggestion.matter?.id,
                )
                .toSorted((left, right) => left.startMs - right.startMs);
              const runs = matterSegments.filter(
                ({ drafted: held }, index) =>
                  !held && (matterSegments[index - 1]?.drafted ?? true),
              ).length;
              expect(
                Math.abs(suggestion.workedMinutes * MINUTE - ownMs),
              ).toBeLessThan(Math.max(1, runs) * MINUTE);
              // A member's own assignment is never a brief touch.
              expect(ownMs).toBeGreaterThanOrEqual(
                suggestion.segments.some(
                  ({ confidence }) => confidence === "manual",
                )
                  ? 0
                  : BRIEF_MS,
              );
              expect(
                suggestionPieces(suggestion).reduce(
                  (sum, { minutes }) => sum + minutes,
                  0,
                ),
              ).toBe(suggestion.workedMinutes);
              for (const sliver of suggestion.slivers) {
                expect(sliver.matter).toBeNull();
                expect(sliver.matterId).toBeNull();
                expect(sliver.drafted).toBe(false);
              }
              for (const range of rangesOf(suggestion.ranges)) {
                for (const taken of [...claimed, ...drafted]) {
                  expect(overlapMs(range, taken)).toBe(0);
                }
              }
              claimed.push(...rangesOf(suggestion.ranges));
            }
          },
        ),
        {
          examples: [
            // A stretch around an entry already made: the minutes its segments
            // claim are not its own time rounded.
            [
              [
                {
                  app: "editor",
                  gapMinutes: 0,
                  lengthMinutes: 1.0783430923073583,
                  matterId: "lease",
                },
                {
                  app: "editor",
                  gapMinutes: 0,
                  lengthMinutes: 0.636573572324803,
                  matterId: "lease",
                },
                {
                  app: "editor",
                  gapMinutes: 0,
                  lengthMinutes: 0.17114091137362455,
                  matterId: undefined,
                },
                {
                  app: "editor",
                  gapMinutes: 0,
                  lengthMinutes: 0.09361141967055142,
                  matterId: "lease",
                },
                {
                  app: "editor",
                  gapMinutes: 0,
                  lengthMinutes: 0.09637067878297345,
                  matterId: "services",
                },
                {
                  app: "editor",
                  gapMinutes: 0,
                  lengthMinutes: 0.13421032350618337,
                  matterId: "lease",
                },
                {
                  app: "editor",
                  gapMinutes: 0,
                  lengthMinutes: 0.9676993776764944,
                  matterId: "elsewhere",
                },
                {
                  app: "editor",
                  gapMinutes: 0,
                  lengthMinutes: 4.879300622323505,
                  matterId: "lease",
                },
              ],
              [[3, 1]],
              "none",
            ],
          ],
        },
      );
    },
    propertyTestTimeout(10_000),
  );
});

describe("the hour row an instant falls in", () => {
  const zoned = (date: string, time: string) =>
    Temporal.PlainDateTime.from(`${date}T${time}`).toZonedDateTime(
      "Europe/Prague",
    ).epochMilliseconds;
  const hours = { startHour: 1, endHour: 18 };

  test("an ordinary day counts one row per hour from the first", () => {
    expect(
      hourRowAt({
        date: "2026-10-24",
        hours,
        ms: zoned("2026-10-24", "09:00"),
        timeZone: "Europe/Prague",
      }),
    ).toBe(8);
  });

  test("on the day the clocks go back, a time after the repeated hour lands on its own row", () => {
    // 02:00 occurs twice, so the 09:00 row is the ninth after 01:00, not the
    // eighth a wall-clock difference would give.
    expect(
      hourRowAt({
        date: "2026-10-25",
        hours,
        ms: zoned("2026-10-25", "09:00"),
        timeZone: "Europe/Prague",
      }),
    ).toBe(9);
  });

  test("an instant before the grid opens its first row", () => {
    expect(
      hourRowAt({
        date: "2026-10-24",
        hours,
        ms: zoned("2026-10-24", "00:10"),
        timeZone: "Europe/Prague",
      }),
    ).toBe(0);
  });
});

describe("calendar hours", () => {
  const options = { date: "2026-10-09", timeZone: "UTC" };
  test("the working day stays visible and grows to whole hours around activity", () => {
    expect(calendarHours({ ...options, instants: [] })).toEqual({
      startHour: 8,
      endHour: 18,
    });
    expect(
      calendarHours({
        ...options,
        instants: [Date.UTC(2026, 9, 9, 6, 40), Date.UTC(2026, 9, 9, 19, 5)],
      }),
    ).toEqual({ startHour: 6, endHour: 20 });
    expect(
      calendarHours({ ...options, instants: [Date.UTC(2026, 9, 9, 19, 0)] }),
    ).toEqual({
      startHour: 8,
      endHour: 19,
    });
  });

  test("instants on neighbouring days stretch the view to that edge", () => {
    expect(
      calendarHours({
        ...options,
        instants: [Date.UTC(2026, 9, 8, 23, 30), Date.UTC(2026, 9, 10, 0, 30)],
      }),
    ).toEqual({ startHour: 0, endHour: 24 });
  });
});

describe("suggestions", () => {
  const fixture = () =>
    day([
      segment({
        from: 0,
        to: 20,
        matterId: "services",
        title: "Agreement.docx",
      }),
      segment({
        from: 22,
        to: 40,
        matterId: "services",
        title: "Agreement.docx",
      }),
      segment({ from: 60, to: 90, matterId: "lease", title: "Lease review" }),
      segment({ from: 90, to: 100 }),
    ]);

  test("matched groups become suggestions in day order and unmatched time does not", () => {
    const suggestions = matchedSuggestions(fixture().groups, new Set());
    expect(suggestions.map(({ id }) => id)).toEqual(["services", "lease"]);
    expect(suggestions.at(0)?.runs).toEqual([
      { startMs: ms(0), endMs: ms(40) },
    ]);
    expect(
      matchedSuggestions(fixture().groups, new Set(["services"])).map(
        ({ id }) => id,
      ),
    ).toEqual(["lease"]);
  });

  test("rows combined are one entry holding all their time, on a matter only when they share it", () => {
    const rows = reviewSuggestions(fixture().groups, new Set());
    const [services, lease, unmatched] = rows;
    if (
      unmatched === undefined ||
      lease === undefined ||
      services === undefined
    ) {
      panic("Fixture rows missing");
    }
    const combined = combinedSuggestion([lease, unmatched, services]);
    // The same rows in any order are the same entry.
    expect(combined.id).toBe(
      combinedSuggestionId([services.id, lease.id, unmatched.id]),
    );
    expect(combined.matter).toBeNull();
    expect(combined.workedMinutes).toBe(
      lease.workedMinutes + unmatched.workedMinutes + services.workedMinutes,
    );
    expect(combined.durationMs).toBe(
      lease.durationMs + unmatched.durationMs + services.durationMs,
    );
    expect(combined.startMs).toBe(ms(0));
    expect(combined.endMs).toBe(ms(100));
    // Every row's recorded time, in day order.
    expect(instantPairs(combined.ranges)).toEqual(
      instantPairs([...services.ranges, ...lease.ranges, ...unmatched.ranges]),
    );
    expect(combined.segments.map(({ startMs }) => startMs)).toEqual(
      combined.segments.map(({ startMs }) => startMs).toSorted((a, b) => a - b),
    );
    expect(combinedSuggestion([services, services]).matter?.id).toBe(
      "services",
    );
  });

  test("the review lists unmatched work too, in day order, and leaves skipped rows out", () => {
    const { groups } = fixture();
    const rows = reviewSuggestions(groups, new Set());
    expect(rows.map((row) => row.matter?.id ?? null)).toEqual([
      "services",
      "lease",
      null,
    ]);
    // Unmatched work claims exactly what it recorded.
    expect(rows.at(2)?.runs).toEqual([{ startMs: ms(90), endMs: ms(100) }]);
    expect(
      reviewSuggestions(groups, new Set(["lease"])).map(
        (row) => row.matter?.id ?? null,
      ),
    ).toEqual(["services", null]);
  });

  test("review rows read as the calendar does: earliest start first, whatever ended last", () => {
    // A terminal session with a chat inside it, then two more sessions:
    // the chat ends before the session around it, so the latest end first
    // listed the day backwards and the chat after the session it sits in.
    const segments = [
      segment({ from: 0, to: 3, app: "editor", title: "Terminal" }),
      segment({ from: 3, to: 11, app: "meetings", title: "Chat" }),
      segment({ from: 11, to: 20, app: "editor", title: "Terminal" }),
      segment({ from: 30, to: 88, app: "editor", title: "Terminal" }),
      segment({ from: 125, to: 136, app: "editor", title: "Terminal" }),
    ];
    const rows = reviewSuggestions(day(segments).groups, new Set());
    const starts = rows.map(({ startMs }) => startMs);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(starts).toEqual(starts.toSorted((left, right) => left - right));
    // The same rows in any order come out the same.
    expect(
      reviewSuggestions(day(segments).groups.toReversed(), new Set()).map(
        ({ id }) => id,
      ),
    ).toEqual(rows.map(({ id }) => id));
  });

  test("a long idle gap splits a suggestion into separate blocks", () => {
    expect(
      contiguousRuns([
        { startMs: ms(0), endMs: ms(10) },
        { startMs: ms(15), endMs: ms(20) },
        { startMs: ms(26), endMs: ms(30) },
      ]),
    ).toEqual([
      { startMs: ms(0), endMs: ms(20) },
      { startMs: ms(26), endMs: ms(30) },
    ]);
  });

  test("drafted time leaves its suggestion", () => {
    const drafted = day(
      [
        segment({ from: 0, to: 20, matterId: "services" }),
        segment({ from: 60, to: 90, matterId: "lease" }),
      ],
      [{ start: at(0), end: at(20), entryId: "entry-1" }],
    );
    expect(
      matchedSuggestions(drafted.groups, new Set()).map(({ id }) => id),
    ).toEqual(["lease"]);
    expect(
      draftedBlocks(
        [{ start: at(0), end: at(20), entryId: "entry-1" }],
        [
          {
            id: "entry-1",
            matterId: LEASE.id,
            matterName: LEASE.name,
            splitFrom: null,
            durationMinutes: 45,
          },
        ],
        drafted.openMatters,
      ),
    ).toEqual([
      {
        startMs: ms(0),
        endMs: ms(20),
        entryId: "entry-1",
        durationMinutes: 45,
        matter: { id: LEASE.id, name: LEASE.name, color: LEASE.color },
      },
    ]);
  });

  test("an entry in several pieces shows its minutes on none of them", () => {
    const pieces = [
      { start: at(0), end: at(20), entryId: "entry-1" },
      { start: at(40), end: at(60), entryId: "entry-1" },
    ];
    const entry = {
      id: "entry-1",
      matterId: LEASE.id,
      matterName: LEASE.name,
      splitFrom: null,
      durationMinutes: 40,
    };
    const minutesOf = (ranges: typeof pieces) =>
      draftedBlocks(ranges, [entry], new Map([[LEASE.id, LEASE]])).map(
        ({ durationMinutes }) => durationMinutes,
      );
    expect(minutesOf(pieces)).toEqual([null, null]);
    expect(minutesOf(pieces.slice(0, 1))).toEqual([40]);
  });

  test("an entry split elsewhere shows its parts, not what was first saved", () => {
    const marker = {
      start: at(0),
      end: at(45),
      entryId: "whole",
      saved: { matterId: LEASE.id, durationMinutes: 45 },
    };
    const part = (id: string, of: typeof LEASE, durationMinutes: number) => ({
      id,
      matterId: of.id,
      matterName: of.name,
      splitFrom: "whole",
      durationMinutes,
    });
    const shown = (entries: ReturnType<typeof part>[]) =>
      draftedBlocks([marker], entries, new Map([[LEASE.id, LEASE]])).map(
        ({ durationMinutes, matter: shownMatter }) => ({
          durationMinutes,
          matterId: shownMatter?.id ?? null,
        }),
      );
    expect(shown([])).toEqual([{ durationMinutes: 45, matterId: LEASE.id }]);
    expect(shown([part("a", LEASE, 10), part("b", LEASE, 5)])).toEqual([
      { durationMinutes: 15, matterId: LEASE.id },
    ]);
    expect(shown([part("a", SERVICES, 10), part("b", SERVICES, 5)])).toEqual([
      { durationMinutes: 15, matterId: SERVICES.id },
    ]);
    expect(shown([part("a", LEASE, 10), part("b", SERVICES, 5)])).toEqual([
      { durationMinutes: 15, matterId: null },
    ]);
  });

  test("entries sharing a recording show their own saved matters", () => {
    const range = { start: at(0), end: at(20) };
    const markers = [
      { ...range, entryId: "one" },
      { ...range, entryId: "two" },
    ];
    const matters = new Map([[LEASE.id, LEASE]]);
    const entries = [
      {
        id: "two",
        matterId: SERVICES.id,
        matterName: SERVICES.name,
        splitFrom: null,
        durationMinutes: 10,
      },
      {
        id: "one",
        matterId: LEASE.id,
        matterName: LEASE.name,
        splitFrom: null,
        durationMinutes: 25,
      },
    ];
    expect(draftedBlocks(markers, entries, matters)).toEqual([
      {
        startMs: ms(0),
        endMs: ms(20),
        entryId: "one",
        durationMinutes: 25,
        matter: { id: LEASE.id, name: LEASE.name, color: LEASE.color },
      },
      {
        startMs: ms(0),
        endMs: ms(20),
        entryId: "two",
        durationMinutes: 10,
        matter: { id: SERVICES.id, name: SERVICES.name, color: null },
      },
    ]);
    expect(
      draftedBlocks(markers, [], matters).map((block) => block.matter),
    ).toEqual([null, null]);
  });

  test("a selected range is the entry to the minute, whether or not activity was recorded in it", () => {
    const { segments } = day([
      segment({ from: 0, to: 8, matterId: "lease" }),
      segment({ from: 20, to: 40 }),
    ]);
    // 08:03 to 08:15: twelve minutes, five of them recorded.
    const manual = manualSuggestion({
      id: "manual:picked",
      range: { startMs: ms(3), endMs: ms(15) },
      segments,
    });
    expect(manual).toMatchObject({
      durationMs: 12 * MINUTE,
      endMs: ms(15),
      id: "manual:picked",
      matter: { id: "lease" },
      startMs: ms(3),
      type: "manual",
      workedMinutes: 12,
    });
    expect(instantPairs(manual.ranges)).toEqual([[ms(3), ms(15)]]);
    // The recorded part is the evidence, never more than the range holds.
    expect(
      manual.segments.map(({ startMs, endMs }) => [startMs, endMs]),
    ).toEqual([[ms(3), ms(8)]]);
    // The entry claims the range's own minutes; billing rounds on the server.
    const tenMinutes = manualSuggestion({
      id: "manual:ten",
      range: { startMs: ms(5), endMs: ms(15) },
      segments,
    });
    expect(tenMinutes.durationMs).toBe(10 * MINUTE);
    expect(tenMinutes.workedMinutes).toBe(10);
    expect(instantPairs(tenMinutes.ranges)).toEqual([[ms(5), ms(15)]]);

    const unrecorded = manualSuggestion({
      id: "manual:call",
      range: { startMs: ms(200), endMs: ms(215) },
      segments,
    });
    expect(unrecorded).toMatchObject({
      durationMs: 15 * MINUTE,
      matter: null,
      segments: [],
      workedMinutes: 15,
      startMs: ms(200),
      endMs: ms(215),
    });
    expect(instantPairs(unrecorded.ranges)).toEqual([[ms(200), ms(215)]]);
  });

  test("a selected range includes drafted time when choosing the starting matter", () => {
    const drafted = [{ start: at(40), end: at(50), entryId: "entry-1" }];
    const { segments } = day(
      [
        segment({ from: 0, to: 20, matterId: "services" }),
        segment({ from: 20, to: 50, matterId: "lease" }),
        segment({ from: 50, to: 70 }),
      ],
      drafted,
    );
    const manual = manualSuggestion({
      id: "manual:around",
      range: { startMs: ms(10), endMs: ms(60) },
      segments,
    });
    expect(manual.matter?.id).toBe("lease");
    expect(manual.durationMs).toBe(50 * MINUTE);
    expect(manual.workedMinutes).toBe(50);
    expect(instantPairs(manual.ranges)).toEqual([[ms(10), ms(60)]]);
    // The card and the selection keep the range as the user set it.
    expect([manual.startMs, manual.endMs]).toEqual([ms(10), ms(60)]);

    const covered = manualSuggestion({
      id: "manual:covered",
      range: { startMs: ms(42), endMs: ms(48) },
      segments,
    });
    expect(covered.durationMs).toBe(6 * MINUTE);
    expect(covered.workedMinutes).toBe(6);
    expect(instantPairs(covered.ranges)).toEqual([[ms(42), ms(48)]]);
  });

  test("a backwards range claims no time", () => {
    const manual = manualSuggestion({
      id: "manual:backwards",
      range: { startMs: ms(30), endMs: ms(20) },
      segments: day([segment({ from: 0, to: 60 })]).segments,
    });
    expect(manual).toMatchObject({
      durationMs: 0,
      endMs: ms(30),
      ranges: [],
      segments: [],
      startMs: ms(30),
      workedMinutes: 0,
    });
  });

  test("a selected range shows where its minutes were recorded before it is confirmed", () => {
    const { segments } = day([
      segment({ from: 0, to: 31, matterId: "lease" }),
      segment({ from: 31, to: 37, matterId: "services" }),
      segment({ from: 37, to: 40 }),
    ]);
    // 08:00 to 08:45: 31 on the lease, 6 on services, 3 with no matter and
    // 5 not recorded.
    const manual = manualSuggestion({
      id: "manual:breakdown",
      range: { startMs: ms(0), endMs: ms(45) },
      segments,
    });
    const minutes = (matterId: string | null) =>
      Object.fromEntries(
        Object.entries(rangeBreakdown(manual, matterId)).map(
          ([kind, { minutes: whole }]) => [kind, whole],
        ),
      );
    expect(minutes("lease")).toEqual({
      noMatter: 3,
      notRecorded: 5,
      onMatter: 31,
      onOtherMatters: 6,
    });
    // With another matter chosen, the lease's time is another matter's.
    expect(minutes("services")).toEqual({
      noMatter: 3,
      notRecorded: 5,
      onMatter: 6,
      onOtherMatters: 31,
    });
    expect(minutes(null)).toEqual({
      noMatter: 3,
      notRecorded: 5,
      onMatter: 0,
      onOtherMatters: 37,
    });
  });

  test("a kind recorded for under a minute keeps its exact time in the breakdown", () => {
    const { segments } = day([
      segment({ from: 0, to: 40 / 60, matterId: "lease" }),
      segment({ from: 40 / 60, to: 1, matterId: "services" }),
    ]);
    const breakdown = rangeBreakdown(
      manualSuggestion({
        id: "manual:short",
        range: { startMs: ms(0), endMs: ms(1) },
        segments,
      }),
      "lease",
    );
    expect(breakdown.onMatter).toEqual({ durationMs: 40_000, minutes: 1 });
    expect(breakdown.onOtherMatters).toEqual({
      durationMs: 20_000,
      minutes: 0,
    });
  });

  type Span = { from: number; to: number };
  const totals = (recordings: Span[], lines: Span[]) => {
    const receipts = lines.map(({ from, to }, i) => ({
      start: at(from),
      end: at(to),
      entryId: String(i),
    }));
    const { segments } = day(
      recordings.map((span) => segment(span)),
      receipts,
    );
    const entries = lines.map(({ from, to }, i) => {
      const manual = manualSuggestion({
        id: String(i),
        range: { startMs: ms(from), endMs: ms(to) },
        segments,
      });
      expect(instantPairs(manual.ranges)).toEqual([[ms(from), ms(to)]]);
      return {
        id: String(i),
        matterId: String(i),
        matterName: "Matter",
        matterReference: "A/1",
        narrative: "Review",
        durationMinutes: manual.workedMinutes,
        billedMinutes: manual.workedMinutes,
        splitFrom: null,
      };
    });
    return dayLine({
      segments,
      dayEntries: { type: "ready", entries },
      outages: [],
      skippedMs: 0,
    });
  };

  test("overlapping recordings count once across a receipt boundary", () => {
    expect(
      totals(
        [
          { from: 0, to: 10 },
          { from: 5, to: 15 },
        ],
        [{ from: 7, to: 12 }],
      ),
    ).toMatchObject({
      recordedMs: 15 * MINUTE,
      unassignedMs: 10 * MINUTE,
    });
  });

  test("matched and manual entries share one timeline of evidence", () => {
    const { segments, groups } = day([
      segment({ from: 0, to: 10, matterId: "lease" }),
      segment({ from: 5, to: 15, matterId: "lease" }),
    ]);
    const manual = manualSuggestion({
      id: "manual",
      range: { startMs: ms(0), endMs: ms(15) },
      segments,
    });
    expect(rangeBreakdown(manual, "lease").onMatter.minutes).toBe(15);
    const suggestions = matchedSuggestions(groups, new Set());
    expect(suggestions.map((s) => s.workedMinutes)).toEqual([15]);
    expect(instantPairs(suggestions.flatMap((s) => s.ranges))).toEqual([
      [ms(0), ms(10)],
      [ms(10), ms(15)],
    ]);
  });

  test("partial and identical overlaps enter two hours against 95 recorded minutes", () => {
    expect(
      totals(
        [
          { from: 60, to: 140 },
          { from: 150, to: 165 },
        ],
        [
          { from: 60, to: 102 },
          { from: 92, to: 140 },
          { from: 150, to: 165 },
          { from: 150, to: 165 },
        ],
      ),
    ).toMatchObject({
      recordedMs: 95 * MINUTE,
      unassignedMs: 0,
      timesheet: { enteredMinutes: 120, billedMinutes: 120 },
    });
  });

  test(
    "each entry keeps its minutes and each recorded minute is covered at most once",
    async () => {
      const spans = fc.array(
        fc
          .tuple(
            fc.integer({ min: 0, max: 120 }),
            fc.integer({ min: 1, max: 60 }),
          )
          .map(([from, length]) => ({ from, to: from + length })),
        { maxLength: 8 },
      );
      const minutes = (ranges: Span[]) =>
        new Set(
          ranges.flatMap(({ from, to }) =>
            Array.from({ length: to - from }, (_, i) => from + i),
          ),
        );
      await assertProperty(
        "each entry keeps its minutes and each recorded minute is covered at most once",
        fc.property(spans, spans, (recordings, lines) => {
          const recorded = minutes(recordings);
          const entered = minutes(lines);
          const left = [...recorded].filter((minute) => !entered.has(minute));
          const total = lines.reduce((sum, { from, to }) => sum + to - from, 0);
          expect(totals(recordings, lines)).toMatchObject({
            recordedMs: recorded.size * MINUTE,
            unassignedMs: left.length * MINUTE,
            timesheet: { enteredMinutes: total, billedMinutes: total },
          });
        }),
      );
    },
    propertyTestTimeout(5000),
  );

  test("triage moves to the next suggestion and wraps to the day's first", () => {
    const suggestions = matchedSuggestions(fixture().groups, new Set());
    const [services, lease] = suggestions;
    if (!services || !lease) {
      throw new TypeError("The fixture must produce two suggestions");
    }
    expect(
      nextSuggestion(suggestions, {
        afterMs: services.startMs,
        excludeId: services.id,
      })?.id,
    ).toBe("lease");
    expect(
      nextSuggestion(suggestions, {
        afterMs: lease.startMs,
        excludeId: lease.id,
      })?.id,
    ).toBe("services");
    expect(
      nextSuggestion([services], {
        afterMs: services.startMs,
        excludeId: services.id,
      }),
    ).toBeNull();
  });
});

describe("a selected range's starting matter", () => {
  const select = (segments: ActivitySegment[], from: number, to: number) =>
    manualSuggestion({
      id: "manual:range",
      range: { startMs: ms(from), endMs: ms(to) },
      segments: day(segments).segments,
    });

  test("a matter holding a minority of the recorded time is not preselected", () => {
    // 42 minutes of mail no matter claimed, 18 of the lease draft.
    const manual = select(
      [
        segment({ from: 0, to: 42, app: "browser", title: "Training invite" }),
        segment({ from: 42, to: 60, matterId: "lease", title: "Lease.docx" }),
      ],
      0,
      60,
    );
    expect(manual).toMatchObject({
      matter: null,
      matterBasis: "mostlyUnmatched",
      type: "manual",
    });
    // The evidence still names the minority matter beside its own row.
    expect(
      titleRows(manual).map((row) => [row.label, row.matter?.id ?? null]),
    ).toEqual([
      ["Training invite", null],
      ["Lease.docx", "lease"],
    ]);
    expect(
      appRows(manual).map((row) => [row.label, row.matter?.id ?? null]),
    ).toEqual([
      ["Example Browser", null],
      ["Example Editor", "lease"],
    ]);
  });

  test("a matter holding at least half of the recorded time is preselected", () => {
    const half = select(
      [
        segment({ from: 0, to: 30, matterId: "lease" }),
        segment({ from: 30, to: 60, app: "browser" }),
      ],
      0,
      60,
    );
    expect(half).toMatchObject({ matter: { id: "lease" } });
    expect(half.matterBasis).toBe("majority");
    // Unrecorded time in the range does not count against the matter.
    const sparse = select(
      [
        segment({ from: 0, to: 12, matterId: "lease" }),
        segment({ from: 12, to: 20, app: "browser" }),
      ],
      0,
      60,
    );
    expect(sparse.matter?.id).toBe("lease");
  });

  test("time split between matters with no majority preselects none", () => {
    const manual = select(
      [
        segment({ from: 0, to: 25, matterId: "lease" }),
        segment({ from: 25, to: 45, matterId: "services" }),
        segment({ from: 45, to: 60, app: "browser" }),
      ],
      0,
      60,
    );
    expect(manual).toMatchObject({
      matter: null,
      matterBasis: "splitBetweenMatters",
    });
  });

  test("a range with nothing recorded preselects no matter", () => {
    const manual = select(
      [segment({ from: 0, to: 30, matterId: "lease" })],
      120,
      150,
    );
    expect(manual).toMatchObject({
      matter: null,
      matterBasis: "nothingRecorded",
      segments: [],
    });
  });

  test(
    "a range starts on a matter exactly when that matter holds at least half its recorded time",
    async () => {
      const stretch = fc.record({
        length: fc.integer({ min: 1, max: 20 }),
        matterId: fc.constantFrom("lease", "services", undefined),
      });
      await assertProperty(
        "a range starts on a matter exactly when that matter holds at least half its recorded time",
        fc.property(
          fc.array(stretch, { maxLength: 8 }),
          fc.integer({ min: 0, max: 80 }),
          fc.integer({ min: 0, max: 80 }),
          (stretches, from, length) => {
            let cursor = 0;
            const segments = stretches.map(({ length: minutes, matterId }) => {
              const recorded = segment({
                from: cursor,
                to: cursor + minutes,
                matterId,
              });
              cursor += minutes;
              return recorded;
            });
            const manual = select(segments, from, from + length);
            const recordedMs = manual.segments.reduce(
              (sum, { startMs, endMs }) => sum + endMs - startMs,
              0,
            );
            const matterMs = (id: string) =>
              manual.segments
                .filter((recorded) => recorded.matter?.id === id)
                .reduce((sum, { startMs, endMs }) => sum + endMs - startMs, 0);
            const majority = ["lease", "services"].some(
              (id) => recordedMs > 0 && matterMs(id) * 2 >= recordedMs,
            );
            expect(manual.matter !== null).toBe(majority);
            if (manual.matter !== null) {
              expect(matterMs(manual.matter.id) * 2).toBeGreaterThanOrEqual(
                recordedMs,
              );
            }
          },
        ),
      );
    },
    propertyTestTimeout(5000),
  );
});

describe("suggestion evidence", () => {
  test("title and app rows share the suggestion's time", () => {
    const [suggestion] = matchedSuggestions(
      day([
        segment({ from: 0, to: 30, matterId: "lease", title: "Lease draft" }),
        segment({
          from: 30,
          to: 40,
          app: "browser",
          matterId: "lease",
          title: "Land registry",
        }),
      ]).groups,
      new Set(),
    );
    if (!suggestion) {
      throw new TypeError("The fixture must produce a suggestion");
    }
    for (const rows of [titleRows(suggestion), appRows(suggestion)]) {
      const shares = rows.map(({ share }) => share);
      expect(shares.reduce((sum, share) => sum + share, 0)).toBeCloseTo(1);
      expect(shares).toEqual([0.75, 0.25]);
    }
    expect(titleRows(suggestion).map(({ label }) => label)).toEqual([
      "Lease draft",
      "Land registry",
    ]);
  });
});

describe("suggestion pieces", () => {
  const onlySuggestion = (segments: ActivitySegment[]) => {
    const [suggestion] = matchedSuggestions(day(segments).groups, new Set());
    if (!suggestion) {
      throw new TypeError("The fixture must produce a suggestion");
    }
    return suggestion;
  };

  test("each piece counts its own recorded time, and the card's summary states the worked minutes once", () => {
    const suggestion = onlySuggestion([
      segment({ from: 0, to: 30, matterId: "lease", title: "Lease draft" }),
      // A two-minute pause keeps one piece but is not time worked.
      segment({ from: 32, to: 40, matterId: "lease", title: "Lease draft" }),
      segment({ from: 120, to: 188, matterId: "lease", title: "Annex" }),
    ]);
    const pieces = suggestionPieces(suggestion);
    expect(pieces).toEqual([
      { startMs: ms(0), endMs: ms(40), minutes: 38 },
      { startMs: ms(120), endMs: ms(188), minutes: 68 },
    ]);
    expect(suggestionSummary(suggestion)).toEqual({
      count: 2,
      source: "matched",
      type: "pieces",
      workedMinutes: 106,
    });
  });

  test("a suggestion in one piece keeps its range in the summary", () => {
    const suggestion = onlySuggestion([
      segment({ from: 10, to: 55, matterId: "lease", title: "Lease draft" }),
    ]);
    expect(suggestionSummary(suggestion)).toEqual({
      endMs: ms(55),
      source: "matched",
      startMs: ms(10),
      type: "range",
      workedMinutes: 45,
    });
    // Minutes the member set are the entry's, and the header says so.
    expect(suggestionSummary(suggestion, 60)).toMatchObject({
      source: "set",
      workedMinutes: 60,
    });
  });

  test("an earlier entry does not split a selection into pieces", () => {
    const suggestion = manualSuggestion({
      id: "manual:test",
      range: { startMs: ms(0), endMs: ms(60) },
      segments: day(
        [segment({ from: 0, to: 60 })],
        [{ start: at(20), end: at(30), entryId: "earlier" }],
      ).segments,
    });
    expect(suggestionPieces(suggestion).map(({ minutes }) => minutes)).toEqual([
      60,
    ]);
    expect(suggestionSummary(suggestion)).toMatchObject({
      workedMinutes: 60,
      type: "range",
    });
  });

  test(
    "pieces round together: their minutes add up to the rounded total and each is within a minute of its time",
    async () => {
      await assertProperty(
        "pieces round together: their minutes add up to the rounded total and each is within a minute of its time",
        fc.property(
          // Seconds worked in each piece; pieces sit ten minutes apart, so
          // each is its own. Under two minutes in all is a brief touch.
          fc
            .array(fc.integer({ min: 1, max: 90 * 60 }), {
              minLength: 1,
              maxLength: 8,
            })
            .filter(
              (seconds) =>
                seconds.reduce((sum, value) => sum + value, 0) * 1000 >=
                BRIEF_MS + 1000,
            ),
          (seconds) => {
            let from = 0;
            const segments = seconds.map((length) => {
              const piece = segment({
                from,
                to: from + length / 60,
                matterId: "lease",
                title: "Lease draft",
              });
              from += length / 60 + 10;
              return piece;
            });
            const suggestion = onlySuggestion(segments);
            const pieces = suggestionPieces(suggestion);
            expect(pieces).toHaveLength(seconds.length);
            // The day's only suggestion claims its whole recorded minutes.
            expect(suggestion.workedMinutes).toBe(
              Math.floor(suggestion.durationMs / MINUTE),
            );
            expect(pieces.reduce((sum, { minutes }) => sum + minutes, 0)).toBe(
              suggestion.workedMinutes,
            );
            for (const [index, piece] of pieces.entries()) {
              expect(
                Math.abs(piece.minutes - (seconds[index] ?? 0) / 60),
              ).toBeLessThan(1);
            }
          },
        ),
      );
    },
    propertyTestTimeout(5000),
  );
});

describe("untitled time in the Titles tab", () => {
  test("an app's time without a title is its own row, so the tab adds up to the suggestion", () => {
    const [suggestion] = matchedSuggestions(
      day([
        segment({ from: 0, to: 30, matterId: "lease", title: "Lease draft" }),
        segment({ from: 30, to: 38, app: "browser", matterId: "lease" }),
        // A title that only repeats the app's name is no title.
        segment({
          from: 38,
          to: 40,
          app: "browser",
          matterId: "lease",
          title: "Example Browser",
        }),
      ]).groups,
      new Set(),
    );
    if (!suggestion) {
      throw new TypeError("The fixture must produce a suggestion");
    }
    const rows = titleRows(suggestion);
    expect(
      rows.map(({ appIdentifier, durationMs, label, type }) => ({
        appIdentifier,
        durationMs,
        label,
        type,
      })),
    ).toEqual([
      {
        appIdentifier: "com.example.editor",
        durationMs: 30 * MINUTE,
        label: "Lease draft",
        type: "named",
      },
      {
        appIdentifier: "com.example.browser",
        durationMs: 10 * MINUTE,
        label: "Example Browser",
        type: "untitled",
      },
    ]);
    expect(rows.reduce((sum, { share }) => sum + share, 0)).toBeCloseTo(1);
  });

  test("a fully titled suggestion has no untitled row", () => {
    const [suggestion] = matchedSuggestions(
      day([
        segment({ from: 0, to: 30, matterId: "lease", title: "Lease draft" }),
      ]).groups,
      new Set(),
    );
    expect(suggestion && titleRows(suggestion).map(({ type }) => type)).toEqual(
      ["named"],
    );
  });
});

describe("a selected range set to the minute", () => {
  const timeZone = "Europe/Prague";
  const date = "2026-10-09";
  const wall = (time: string) =>
    Temporal.PlainDate.from(date).toZonedDateTime({
      plainTime: Temporal.PlainTime.from(time),
      timeZone,
    }).epochMilliseconds;
  const range = { startMs: wall("10:00"), endMs: wall("10:30") };

  test("a range added by hand never reaches past now, even just after midnight", () => {
    const nowMs = wall("00:10") + 42_000;
    expect(manualDefaultRange({ date, nowMs, timeZone, today: date })).toEqual({
      startMs: wall("00:00"),
      endMs: wall("00:10"),
    });
    expect(
      manualDefaultRange({ date, nowMs: wall("15:20"), timeZone, today: date }),
    ).toEqual({
      startMs: wall("14:50"),
      endMs: wall("15:20"),
    });
    // A window left open past midnight still adds within the reviewed day.
    const nextDay = Temporal.PlainDate.from(date)
      .add({ days: 1 })
      .toZonedDateTime({
        plainTime: Temporal.PlainTime.from("00:20"),
        timeZone,
      }).epochMilliseconds;
    expect(
      manualDefaultRange({ date, nowMs: nextDay, timeZone, today: date }),
    ).toEqual({
      startMs: nextDay - 50 * MINUTE,
      endMs: nextDay - 20 * MINUTE,
    });
    expect(
      manualDefaultRange({
        date,
        nowMs,
        timeZone,
        today: "2026-10-10",
      }),
    ).toEqual({ startMs: wall("09:30"), endMs: wall("10:00") });
  });

  test("a new end sets the entry's length to the minute", () => {
    const moved = withMovedEdge({
      date,
      edge: "end",
      range: { startMs: wall("10:03"), endMs: wall("10:30") },
      time: { hour: 10, minute: 15 },
      timeZone,
    });
    expect(moved).toEqual({ startMs: wall("10:03"), endMs: wall("10:15") });
    const entry = manualSuggestion({
      id: "manual:edited",
      range: moved,
      segments: [],
    });
    expect(entry.durationMs).toBe(12 * MINUTE);
    expect(entry.workedMinutes).toBe(12);
  });

  test("a new start moves the range and keeps its length", () => {
    expect(
      withMovedEdge({
        date,
        edge: "start",
        range,
        time: { hour: 10, minute: 3 },
        timeZone,
      }),
    ).toEqual({ startMs: wall("10:03"), endMs: wall("10:33") });
    // Late in the day the length gives way to the day's end.
    expect(
      withMovedEdge({
        date,
        edge: "start",
        range,
        time: { hour: 23, minute: 50 },
        timeZone,
      }),
    ).toEqual({
      startMs: wall("23:50"),
      endMs: Temporal.PlainDate.from("2026-10-10").toZonedDateTime({ timeZone })
        .epochMilliseconds,
    });
  });

  test("an end at midnight is the day's end, and an end before the start stays as set", () => {
    const midnight = withMovedEdge({
      date,
      edge: "end",
      range,
      time: { hour: 0, minute: 0 },
      timeZone,
    });
    expect(midnight.endMs - midnight.startMs).toBe(14 * 60 * MINUTE);
    expect(wallClockTime(midnight.endMs, timeZone)).toBe("00:00");
    const backwards = withMovedEdge({
      date,
      edge: "end",
      range,
      time: { hour: 9, minute: 45 },
      timeZone,
    });
    expect(backwards).toEqual({ startMs: wall("10:00"), endMs: wall("09:45") });
  });

  test("every minute of a daylight-saving day reads back as set, and a skipped one resolves forward", () => {
    // Prague skips 02:00 to 03:00 on this day.
    const springDate = "2026-03-29";
    const springDay = Temporal.PlainDate.from(springDate);
    const dayStart = springDay.toZonedDateTime({ timeZone }).epochMilliseconds;
    const springRange = { startMs: dayStart, endMs: dayStart + 30 * MINUTE };
    let skipped = 0;
    for (let minuteOfDay = 1; minuteOfDay < 24 * 60; minuteOfDay += 1) {
      const time = {
        hour: Math.floor(minuteOfDay / 60),
        minute: minuteOfDay % 60,
      };
      const set = Temporal.PlainTime.from(time).toString({
        smallestUnit: "minute",
      });
      const { endMs } = withMovedEdge({
        date: springDate,
        edge: "end",
        range: springRange,
        time,
        timeZone,
      });
      const read = wallClockTime(endMs, timeZone);
      if (time.hour === 2) {
        skipped += 1;
        expect(read).toBe(
          Temporal.PlainTime.from({ hour: 3, minute: time.minute }).toString({
            smallestUnit: "minute",
          }),
        );
        continue;
      }
      expect(read).toBe(set);
    }
    expect(skipped).toBe(60);
  });
});

describe("an entry's billing", () => {
  const choices = fc.oneof(
    fc.constant({ by: "matter" } as const),
    fc.record({ billable: fc.boolean(), by: fc.constant("member" as const) }),
    fc.record({
      billable: fc.boolean(),
      by: fc.constant("draft" as const),
      matterId: fc.constantFrom("a", "b"),
    }),
  );
  const defaults = fc.dictionary(
    fc.constantFrom<string[]>("a", "b"),
    fc.constantFrom<BillableState[]>(true, false, "unavailable", "failed"),
  );

  test("the member's choice holds on every matter, a draft's on its own, and the matter's default otherwise", async () => {
    await assertProperty(
      "the member's choice holds on every matter, a draft's on its own, and the matter's default otherwise",
      fc.property(
        choices,
        fc.constantFrom("a", "b"),
        defaults,
        (choice, matterId, known) => {
          const billable = entryBillable(
            choice,
            matterId,
            (id) => known[id] ?? "reading",
          );
          if (choice.by === "member") {
            expect(billable).toBe(choice.billable);
          } else if (choice.by === "draft" && choice.matterId === matterId) {
            expect(billable).toBe(choice.billable);
          } else {
            // Unread, the default is not guessed.
            expect(billable).toBe(known[matterId] ?? "reading");
          }
        },
      ),
    );
  });

  test("a draft never replaces the member's choice, and proposing nothing keeps the choice", async () => {
    await assertProperty(
      "a draft never replaces the member's choice, and proposing nothing keeps the choice",
      fc.property(
        choices,
        fc.option(fc.boolean(), { nil: null }),
        (choice, proposed) => {
          const next = draftedBillable(choice, proposed, "a");
          if (choice.by === "member" || proposed === null) {
            expect(next).toStrictEqual(choice);
          } else {
            expect(next).toStrictEqual({
              billable: proposed,
              by: "draft",
              matterId: "a",
            });
          }
        },
      ),
    );
  });
});
