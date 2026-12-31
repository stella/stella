import { describe, expect, test } from "bun:test";
import { createTranslator } from "use-intl";

import {
  isLegislationWindowStatus,
  LEGISLATION_DOCUMENT_STATUSES,
  LEGISLATION_WINDOW_STATUSES,
} from "@stll/api-contract/legislation-status";
import MCP_APP_MESSAGES from "@stll/api-contract/mcp-app-messages";

import {
  compareAdjacentVersions,
  isCurrentVersion,
  mergeHistory,
  timelineWindows,
  versionWording,
  windowLabel,
} from "./model";
import type { ProvisionVersion, StatuteTimelineHistory } from "./parse";
import { parseStatuteTimelineHistory } from "./parse";

type FoundVersion = Extract<ProvisionVersion, { status: "found" }>;

const version = (overrides: Partial<FoundVersion> = {}): FoundVersion => ({
  url: null,
  documentId: "version-1",
  resourceName: "resource-1",
  versionValidFrom: "2024-01-01",
  versionValidTo: null,
  windowEnd: { type: "open" },
  documentStatus: "current",
  expressionKind: "consolidation",
  windowDisposition: "effective",
  windowDispositionBasis: null,
  status: "found",
  governingText: [],
  nextTextCursor: null,
  text: "Current wording",
  truncated: false,
  ...overrides,
});

const DEFAULT_SUBJECT = { eli: "eli:example", anchor: "article-1" };

const history = (
  items: ProvisionVersion[],
  subject = DEFAULT_SUBJECT,
): StatuteTimelineHistory => ({
  ...subject,
  items,
  nextCursor: null,
});

describe("statute timeline model", () => {
  test("keeps null version bounds open and clips them to the displayed domain", () => {
    const windows = timelineWindows(
      [
        version({
          versionValidFrom: null,
          versionValidTo: "2024-06-01",
          windowEnd: { type: "ended", on: "2024-06-01" },
          documentStatus: "historical",
        }),
        version({
          documentId: "version-2",
          versionValidFrom: "2024-06-01",
          versionValidTo: null,
        }),
      ],
      "2024-07-01",
    );

    expect(windows.rows[0]).toMatchObject({
      openStart: true,
      endType: "ended",
    });
    expect(windows.rows[1]).toMatchObject({
      openStart: false,
      endType: "open",
    });
    expect(windows.rows[0]?.start).toEqual(windows.domain[0]);
    expect(windows.rows[1]?.end).toEqual(windows.domain[1]);
  });

  test.each(["2024-01-22", "2030-01-01"])(
    "a version from %s whose end is not stated is neither open, nor current, nor drawn on",
    (versionValidFrom) => {
      const ended = version({
        documentId: "version-2",
        versionValidFrom,
        versionValidTo: null,
        windowDisposition: "invalid-window",
        windowDispositionBasis: "missing-end",
        documentStatus: "unknown",
        windowEnd: { type: "not-stated" },
      });
      const words = {
        date: (value: string) => value,
        t: (key: string) => key,
      };
      expect(windowLabel(ended, words)).toBe(
        `${versionValidFrom} – timelineEndNotStated`,
      );
      expect(windowLabel(version(), words)).toBe(
        "2024-01-01 – timelineOpenEnd",
      );
      for (const today of [versionValidFrom, "2024-01-23", "2031-01-01"]) {
        expect(isCurrentVersion(ended, today)).toBe(false);
        const { rows } = timelineWindows(
          [version({ versionValidFrom: "2000-01-01" }), ended],
          today,
        );
        expect(rows[1]).toMatchObject({
          current: false,
          eligible: false,
          endType: "not-stated",
        });
        const [open, stub] = rows.map(
          ({ start, end }) => end.getTime() - start.getTime(),
        );
        expect(stub).toBeGreaterThan(0);
        expect(stub).toBeLessThan((open ?? 0) / 10);
      }
    },
  );

  test("marks a version current only inside an effective half-open window", () => {
    const bounded = version({
      versionValidFrom: "2024-01-01",
      versionValidTo: "2025-01-01",
    });
    expect(isCurrentVersion(bounded, "2024-01-01")).toBe(true);
    expect(isCurrentVersion(bounded, "2025-01-01")).toBe(false);
    expect(
      isCurrentVersion(
        version({ versionValidFrom: null, versionValidTo: "2024-06-01" }),
        "2024-01-01",
      ),
    ).toBe(true);
    expect(
      isCurrentVersion(
        version({ versionValidFrom: "2024-01-01", versionValidTo: null }),
        "2026-01-01",
      ),
    ).toBe(true);
    expect(
      isCurrentVersion(
        version({ windowDisposition: "withdrawn" }),
        "2024-06-01",
      ),
    ).toBe(false);
    expect(
      isCurrentVersion(
        version({ expressionKind: "promulgated" }),
        "2024-06-01",
      ),
    ).toBe(false);
    const gap = [
      version({ versionValidTo: "2024-02-01" }),
      version({
        documentId: "version-2",
        versionValidFrom: "2024-03-01",
      }),
    ].filter((candidate) => isCurrentVersion(candidate, "2024-02-15"));
    expect(gap).toEqual([]);
  });

  test("a window never makes a version current against its publisher's status", () => {
    const current = LEGISLATION_DOCUMENT_STATUSES.filter((documentStatus) =>
      isCurrentVersion(version({ documentStatus }), "2024-06-01"),
    );
    expect(current).toEqual([...LEGISLATION_WINDOW_STATUSES]);
  });

  test("an ended window is labelled by its last covered day, whatever its disposition", () => {
    const words = {
      date: (value: string) => value,
      t: (key: string) => key,
    };
    for (const [end, lastDay] of [
      ["2025-01-01", "2024-12-31"],
      ["2024-03-01", "2024-02-29"],
      ["2025-03-01", "2025-02-28"],
    ] as const) {
      const ended = version({
        versionValidTo: end,
        windowEnd: { type: "ended", on: end },
        documentStatus: "historical",
      });
      expect(windowLabel(ended, words)).toBe(`2024-01-01 – ${lastDay}`);
      expect(timelineWindows([ended], end).rows.at(0)?.end).toEqual(
        new Date(end),
      );
    }
    const INELIGIBLE = [
      { windowDisposition: "withdrawn" },
      { windowDisposition: "invalid-window" },
      { windowDisposition: "never-in-force" },
      { expressionKind: "promulgated" },
    ] as const;
    const labelTo = (on: string, kind: Partial<FoundVersion> = {}) =>
      windowLabel(
        version({
          versionValidFrom: "1953-06-30",
          versionValidTo: on,
          windowEnd: { type: "ended", on },
          ...kind,
        }),
        words,
      );
    for (const kind of INELIGIBLE) {
      expect(labelTo("1954-01-01", kind)).toBe("1953-06-30 – 1953-12-31");
      expect(labelTo("1953-07-01", kind)).toBe("1953-06-30 – 1953-06-30");
    }
    // Empty (52/1953) or reversed: only a version that cannot apply shows the
    // dates its publisher stated.
    for (const on of ["1953-06-30", "1953-06-29"]) {
      expect(labelTo(on)).toBe("1953-06-30 – timelineEndNotStated");
      for (const kind of INELIGIBLE) {
        expect(labelTo(on, kind)).toBe(`1953-06-30 – ${on}`);
      }
    }
  });

  test.each([
    ["2027-01-01", "2026-12-31"],
    ["2024-03-01", "2024-02-29"],
    ["2025-03-01", "2025-02-28"],
  ])("a claim that ends before %s is labelled by its last day", (on, last) => {
    expect(
      windowLabel(version({ windowEnd: { type: "stated-until", on } }), {
        date: (value) => value,
        t: createTranslator({ locale: "en", messages: MCP_APP_MESSAGES.en }),
      }),
    ).toBe(`from 2024-01-01, stated until ${last}`);
  });

  test.each(["2024-01-01", "2023-12-31", "2020-01-01"])(
    "a claim that ends before %s leaves force unknown from the start",
    (on) => {
      const item = version({ windowEnd: { type: "stated-until", on } });
      const words = {
        date: (value: string) => value,
        t: createTranslator({ locale: "en", messages: MCP_APP_MESSAGES.en }),
      };
      expect(windowLabel(item, words)).toBe(
        "not known if in force from 2024-01-01",
      );
      const row = timelineWindows([item], "2024-06-01").rows.at(0);
      expect(row?.current).toBe(false);
      // The bar never runs back over days before the start.
      expect(row?.end.getTime()).toBeGreaterThan(
        new Date("2024-01-01").getTime(),
      );
    },
  );

  test("a current window stops at the stated limit", () => {
    const on = "2024-06-01";
    const words = {
      date: (value: string) => value,
      t: createTranslator({ locale: "en", messages: MCP_APP_MESSAGES.en }),
    };
    for (const documentStatus of LEGISLATION_DOCUMENT_STATUSES) {
      const item = version({
        windowEnd: { type: "stated-until", on },
        documentStatus,
      });
      expect(parseStatuteTimelineHistory(history([item]))).toEqual(
        history([item]),
      );
      expect(windowLabel(item, words)).toBe(
        "from 2024-01-01, stated until 2024-05-31",
      );
      expect(windowLabel({ ...item, versionValidFrom: null }, words)).toBe(
        "stated until 2024-05-31",
      );
      for (const today of ["2024-01-01", on, "2024-08-01"]) {
        const { rows, domain } = timelineWindows([item], today);
        expect(rows.at(0)).toEqual(
          expect.objectContaining({
            current: isLegislationWindowStatus(documentStatus) && today < on,
            endType: "stated-until",
            end: new Date(on),
          }),
        );
        expect(domain[1].getTime()).toBeGreaterThan(new Date(on).getTime());
      }
    }
  });

  test("parses found, withheld and truncated wording using the exact projection", () => {
    const withheldVersion = {
      url: null,
      documentId: "version-2",
      resourceName: "resource-2",
      versionValidFrom: "2023-01-01",
      versionValidTo: "2024-01-01",
      windowEnd: { type: "ended", on: "2024-01-01" },
      documentStatus: "historical",
      expressionKind: "consolidation",
      windowDisposition: "effective",
      windowDispositionBasis: null,
      status: "text_withheld",
      message: "Wording unavailable",
    } as const satisfies Extract<ProvisionVersion, { status: "text_withheld" }>;
    const payload = {
      eli: "eli:example",
      anchor: "article-1",
      items: [
        version({ truncated: true, nextTextCursor: "wording-next-page" }),
        withheldVersion,
      ],
      nextCursor: "cursor-next",
    } as const satisfies StatuteTimelineHistory;

    const parsed = parseStatuteTimelineHistory({
      ...payload,
      items: payload.items.map(({ windowEnd: _end, ...item }) => item),
    });
    expect(parsed).toEqual(payload);
    expect(
      parseStatuteTimelineHistory({ ...payload, unexpected: true }),
    ).toBeUndefined();
    const first = parsed?.items.at(0);
    if (first?.status !== "found") {
      throw new Error("Expected found provision wording");
    }
    expect(versionWording(first)).toEqual({
      type: "wording",
      text: "Current wording",
      truncated: true,
    });
    const second = parsed?.items.at(1);
    if (second?.status !== "text_withheld") {
      throw new Error("Expected withheld provision wording");
    }
    expect(versionWording(second)).toEqual({
      type: "withheld",
      message: "Wording unavailable",
    });
  });

  test("a version that was not checked shows its message, never a wording", () => {
    const base = version({ documentId: "version-3" });
    const unchecked = {
      url: base.url,
      documentId: base.documentId,
      resourceName: base.resourceName,
      versionValidFrom: base.versionValidFrom,
      versionValidTo: base.versionValidTo,
      windowEnd: base.windowEnd,
      documentStatus: base.documentStatus,
      expressionKind: base.expressionKind,
      windowDisposition: base.windowDisposition,
      windowDispositionBasis: base.windowDispositionBasis,
      status: "unavailable",
      message: "Not checked",
    } as const satisfies Extract<ProvisionVersion, { status: "unavailable" }>;
    const payload = { ...history([version()]), items: [unchecked] };

    const { windowEnd: _end, ...item } = unchecked;
    expect(parseStatuteTimelineHistory({ ...payload, items: [item] })).toEqual(
      payload,
    );
    expect(versionWording(unchecked)).toEqual({
      type: "unavailable",
      message: "Not checked",
    });
  });

  test("merges pages by document id and replaces history when its subject changes", () => {
    const original = history([
      version(),
      version({ documentId: "version-2", text: "Older wording" }),
    ]);
    const page = history([
      version({ text: "Updated wording" }),
      version({ documentId: "version-3", text: "Newest wording" }),
    ]);
    const merged = mergeHistory(original, page);

    expect(merged.items.map(({ documentId }) => documentId)).toEqual([
      "version-1",
      "version-2",
      "version-3",
    ]);
    const first = merged.items.at(0);
    expect(first?.status).toBe("found");
    if (first?.status !== "found") {
      throw new Error("Expected merged found wording");
    }
    expect(first.text).toBe("Updated wording");
    expect(merged.nextCursor).toBe(page.nextCursor);

    const changedSubject = history(
      [version({ documentId: "other-subject-version" })],
      {
        eli: "eli:other",
        anchor: "article-1",
      },
    );
    expect(mergeHistory(original, changedSubject)).toBe(changedSubject);
  });

  test.each([260, 3000])(
    "compares %i repeated words as a bounded replacement without losing either wording",
    (count) => {
      const older = version({ documentId: "old", text: "a ".repeat(count) });
      const newer = version({ documentId: "new", text: "b ".repeat(count) });
      const comparison = compareAdjacentVersions([newer, older], "new");
      expect(comparison?.segments.every(({ type }) => type !== "equal")).toBe(
        true,
      );
      expect(
        comparison?.segments
          .filter(({ type }) => type === "delete")
          .map(({ text }) => text)
          .join(""),
      ).toBe(older.text);
      expect(
        comparison?.segments
          .filter(({ type }) => type === "insert")
          .map(({ text }) => text)
          .join(""),
      ).toBe(newer.text);
    },
  );

  test("compares adjacent wording only when both versions are found and reports truncation", () => {
    const newer = version({
      documentId: "new",
      text: "A changed phrase",
      truncated: true,
    });
    const older = version({ documentId: "old", text: "An older phrase" });
    const comparison = compareAdjacentVersions([newer, older], "new");
    expect(comparison?.truncated).toBe(true);
    expect(
      comparison?.segments.map(({ type, text }) => ({ type, text })),
    ).toContainEqual({
      type: "insert",
      text: "changed",
    });

    expect(
      compareAdjacentVersions(
        [
          newer,
          {
            url: null,
            documentId: "withheld",
            resourceName: "resource-withheld",
            versionValidFrom: "2024-01-01",
            versionValidTo: null,
            windowEnd: { type: "open" },
            documentStatus: "current",
            expressionKind: "consolidation",
            windowDisposition: "effective",
            windowDispositionBasis: null,
            status: "text_withheld",
            message: "Unavailable",
          } satisfies Extract<ProvisionVersion, { status: "text_withheld" }>,
        ],
        "new",
      ),
    ).toBeNull();
    expect(compareAdjacentVersions([newer], "missing")).toBeNull();
  });
});
