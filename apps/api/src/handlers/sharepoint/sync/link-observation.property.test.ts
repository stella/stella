import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_GRAPH_REFUSAL_CODE,
  SHAREPOINT_REFUSAL_CODE,
  type SharepointFileLinkStatus,
  type SharepointGraphRefusalCode,
  type SharepointLinkLastCheck,
} from "@stll/api-contract/sharepoint";
import { assertProperty } from "@stll/property-testing";

import { GraphAccessRefused } from "@/api/handlers/sharepoint/graph-client";
import {
  knownEtagOf,
  lastCheckOf,
  LINK_CHANGE,
  linkAfterRead,
  type LinkChange,
  type ObservedLink,
  observeLink,
} from "@/api/handlers/sharepoint/sync/link-observation";
import {
  ITEM_READ_END,
  refusedItemRead,
  REMOTE_OBSERVATION,
  type RemoteItemObservation,
} from "@/api/handlers/sharepoint/sync/remote-item-reader";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * What SharePoint holds for an item. The check never sees it directly: it
 * sees Graph's answer to a read conditional on the link's known ETag.
 */
type RemoteItem =
  | {
      type: "present";
      eTag: string;
      cTag: string | null;
      webUrl: string | null;
    }
  | { type: "deleted" }
  | { type: "denied" };

/** Graph's answer, as the reader reports it. */
const readItem = (
  item: RemoteItem,
  link: ObservedLink,
): RemoteItemObservation => {
  switch (item.type) {
    case "present":
      return item.eTag === knownEtagOf(link)
        ? { type: REMOTE_OBSERVATION.notModified }
        : {
            type: REMOTE_OBSERVATION.current,
            eTag: item.eTag,
            cTag: item.cTag,
            webUrl: item.webUrl,
          };
    case "deleted":
      return { type: REMOTE_OBSERVATION.unavailable };
    case "denied":
      return { type: REMOTE_OBSERVATION.accessLost };
    default:
      item satisfies never;
      return panic("Unhandled remote item");
  }
};

/** The link as the poll task's write leaves it. */
const applyLinkChange = (
  link: ObservedLink,
  change: LinkChange,
): ObservedLink => {
  switch (change.type) {
    case LINK_CHANGE.unchanged:
      return link;
    case LINK_CHANGE.inSync:
      return {
        status: SHAREPOINT_FILE_LINK_STATUS.inSync,
        remoteEtag: change.remoteEtag,
        remoteCtag: change.remoteCtag,
        webUrl: change.webUrl,
        seenEtag: null,
      };
    case LINK_CHANGE.remoteAhead:
      return { ...link, status: change.type, seenEtag: change.seenEtag };
    case LINK_CHANGE.remoteUnavailable:
    case LINK_CHANGE.accessLost:
      return { ...link, status: change.type, seenEtag: null };
    default:
      change satisfies never;
      return panic("Unhandled link change");
  }
};

// Few tags, so links and items often share one.
const eTagArbitrary = fc.constantFrom('"{A},1"', '"{A},2"', '"{A},3"');
const cTagArbitrary = fc.constantFrom(
  null,
  '"c:{A},1"',
  '"c:{A},2"',
  '"c:{A},3"',
);

const LINK_URL = "https://contoso.sharepoint.com/lease.docx";
const webUrlArbitrary = fc.constantFrom(
  LINK_URL,
  "https://contoso.sharepoint.com/moved/lease.docx",
);

const linkArbitrary: fc.Arbitrary<ObservedLink> = fc
  .record({
    status: fc.constantFrom<SharepointFileLinkStatus>(
      ...Object.values(SHAREPOINT_FILE_LINK_STATUS),
    ),
    remoteEtag: eTagArbitrary,
    remoteCtag: cTagArbitrary,
    webUrl: webUrlArbitrary,
    seenEtag: eTagArbitrary,
  })
  .map((link) => ({
    ...link,
    // The schema stores a seen ETag only while a newer file waits.
    seenEtag:
      link.status === SHAREPOINT_FILE_LINK_STATUS.remoteAhead ||
      link.status === SHAREPOINT_FILE_LINK_STATUS.pullFailed
        ? link.seenEtag
        : null,
  }));

const remoteItemArbitrary: fc.Arbitrary<RemoteItem> = fc.oneof(
  fc.record({
    type: fc.constant("present" as const),
    eTag: eTagArbitrary,
    cTag: cTagArbitrary,
    // Graph may leave the address out.
    webUrl: fc.option(webUrlArbitrary),
  }),
  fc.constant({ type: "deleted" as const }),
  fc.constant({ type: "denied" as const }),
);

describe("the ways a check of a link ends", () => {
  const linkIn = (status: SharepointFileLinkStatus): ObservedLink => ({
    status,
    remoteEtag: '"{A},1"',
    remoteCtag: '"c:{A},1"',
    webUrl: LINK_URL,
    seenEtag: null,
  });
  const EXPECTED = {
    sharepoint_not_found: { change: "remote_unavailable", lastCheck: "read" },
    sharepoint_access_denied: { change: "access_lost", lastCheck: "read" },
    sharepoint_throttled: { change: "unchanged", lastCheck: "missed" },
    sharepoint_invalid_cursor: { change: "unchanged", lastCheck: "missed" },
    sharepoint_not_a_file: { change: "unchanged", lastCheck: "missed" },
    sharepoint_file_too_large: { change: "unchanged", lastCheck: "missed" },
    upstream_unavailable: { change: "unchanged", lastCheck: "missed" },
  } as const satisfies Record<
    SharepointGraphRefusalCode | "upstream_unavailable",
    { change: LinkChange["type"]; lastCheck: SharepointLinkLastCheck }
  >;

  test.each([
    ...Object.values(SHAREPOINT_GRAPH_REFUSAL_CODE),
    "upstream_unavailable" as const,
  ])("%s leaves every link saying what it means", (code) => {
    const expected = EXPECTED[code];
    const read = refusedItemRead(
      new HandlerError({ status: 502, code, message: "Refused" }),
    );
    for (const status of Object.values(SHAREPOINT_FILE_LINK_STATUS)) {
      const after = linkAfterRead(linkIn(status), read);
      expect(after.lastCheck).toBe(expected.lastCheck);
      // A link already in that status has nothing to record.
      expect(after.change.type).toBe(
        expected.change === status ? LINK_CHANGE.unchanged : expected.change,
      );
    }
  });

  // The same statuses as an item's own refusals, which say something of it.
  test.each([
    { status: 409, code: SHAREPOINT_REFUSAL_CODE.reconnectRequired },
    { status: 403, code: SHAREPOINT_REFUSAL_CODE.accountRefused },
    { status: 404, code: SHAREPOINT_REFUSAL_CODE.notConnected },
  ] as const)(
    "a connection refused with $code says nothing of the item",
    ({ status, code }) => {
      const read = refusedItemRead(
        new GraphAccessRefused(
          new HandlerError({ status, code, message: "Refused" }),
        ),
      );
      expect(read.type).toBe(ITEM_READ_END.connectionRefused);
      for (const linkStatus of Object.values(SHAREPOINT_FILE_LINK_STATUS)) {
        expect(linkAfterRead(linkIn(linkStatus), read)).toEqual({
          change: { type: LINK_CHANGE.unchanged },
          lastCheck: "missed",
        });
      }
    },
  );

  test("a count of missed checks says missed until one reads the file", () => {
    expect([0, 1, 7].map(lastCheckOf)).toEqual(["read", "missed", "missed"]);
  });
});

describe("observing a linked item", () => {
  test("checking again while SharePoint is unchanged changes nothing", async () => {
    await assertProperty(
      "checking again while SharePoint is unchanged changes nothing",
      fc.property(linkArbitrary, remoteItemArbitrary, (link, item) => {
        const once = applyLinkChange(
          link,
          observeLink(link, readItem(item, link)),
        );
        expect(observeLink(once, readItem(item, once))).toEqual({
          type: LINK_CHANGE.unchanged,
        });
      }),
    );
  });

  test("every recorded change is an edge of the link's lifecycle", async () => {
    const { edges } = TRANSITIONS.sharepointFileLinks;
    await assertProperty(
      "every recorded change is an edge of the link's lifecycle",
      fc.property(linkArbitrary, remoteItemArbitrary, (link, item) => {
        const change = observeLink(link, readItem(item, link));
        if (change.type !== LINK_CHANGE.unchanged) {
          expect(edges[link.status]).toContain(change.type);
        }
      }),
    );
  });

  test("a link put in sync at an item's tags takes its address with them", async () => {
    await assertProperty(
      "a link put in sync at an item's tags takes its address with them",
      fc.property(linkArbitrary, remoteItemArbitrary, (link, item) => {
        const observation = readItem(item, link);
        const change = observeLink(link, observation);
        if (change.type !== LINK_CHANGE.inSync) {
          return;
        }
        const { remoteEtag, remoteCtag, webUrl } = applyLinkChange(
          link,
          change,
        );
        expect({ remoteEtag, remoteCtag, webUrl }).toEqual(
          observation.type === REMOTE_OBSERVATION.current
            ? {
                remoteEtag: observation.eTag,
                remoteCtag: observation.cTag,
                webUrl: observation.webUrl ?? link.webUrl,
              }
            : {
                remoteEtag: link.remoteEtag,
                remoteCtag: link.remoteCtag,
                webUrl: link.webUrl,
              },
        );
      }),
    );
  });

  test("the link ends in the state SharePoint's item calls for", async () => {
    await assertProperty(
      "the link ends in the state SharePoint's item calls for",
      fc.property(linkArbitrary, remoteItemArbitrary, (link, item) => {
        const { status } = applyLinkChange(
          link,
          observeLink(link, readItem(item, link)),
        );
        switch (item.type) {
          case "deleted":
            expect(status).toBe(SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable);
            return;
          case "denied":
            expect(status).toBe(SHAREPOINT_FILE_LINK_STATUS.accessLost);
            return;
          case "present": {
            // A blocked write waits on the write path, which owns the link
            // while the file is there.
            if (link.status === SHAREPOINT_FILE_LINK_STATUS.pushBlocked) {
              expect(status).toBe(link.status);
              return;
            }
            // Graph answers 304 to the known ETag: a newer file keeps waiting,
            // and a link whose item had gone is back in sync.
            if (readItem(item, link).type === REMOTE_OBSERVATION.notModified) {
              expect(status).toBe(
                link.status === SHAREPOINT_FILE_LINK_STATUS.remoteAhead ||
                  link.status === SHAREPOINT_FILE_LINK_STATUS.pullFailed ||
                  link.status === SHAREPOINT_FILE_LINK_STATUS.pushRefused
                  ? link.status
                  : SHAREPOINT_FILE_LINK_STATUS.inSync,
              );
              return;
            }
            const sameContent =
              item.cTag !== null && item.cTag === link.remoteCtag;
            expect(status).toBe(
              sameContent
                ? SHAREPOINT_FILE_LINK_STATUS.inSync
                : SHAREPOINT_FILE_LINK_STATUS.remoteAhead,
            );
            return;
          }
          default:
            item satisfies never;
            panic("Unhandled remote item");
        }
      }),
    );
  });
});
