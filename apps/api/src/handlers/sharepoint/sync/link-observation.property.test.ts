import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import fc from "fast-check";

import {
  SHAREPOINT_FILE_LINK_STATUS,
  type SharepointFileLinkStatus,
} from "@stll/api-contract/sharepoint";
import { assertProperty } from "@stll/property-testing";

import {
  knownEtagOf,
  LINK_CHANGE,
  type LinkChange,
  type ObservedLink,
  observeLink,
} from "@/api/handlers/sharepoint/sync/link-observation";
import {
  REMOTE_OBSERVATION,
  type RemoteItemObservation,
} from "@/api/handlers/sharepoint/sync/remote-item-reader";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";

/**
 * What SharePoint holds for an item. The check never sees it directly: it
 * sees Graph's answer to a read conditional on the link's known ETag.
 */
type RemoteItem =
  | { type: "present"; eTag: string; cTag: string | null }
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

const linkArbitrary: fc.Arbitrary<ObservedLink> = fc
  .record({
    status: fc.constantFrom<SharepointFileLinkStatus>(
      ...Object.values(SHAREPOINT_FILE_LINK_STATUS),
    ),
    remoteEtag: eTagArbitrary,
    remoteCtag: cTagArbitrary,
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
  }),
  fc.constant({ type: "deleted" as const }),
  fc.constant({ type: "denied" as const }),
);

describe("observing a linked item", () => {
  test("checking again while SharePoint is unchanged changes nothing", () => {
    assertProperty(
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

  test("every recorded change is an edge of the link's lifecycle", () => {
    const { edges } = TRANSITIONS.sharepointFileLinks;
    assertProperty(
      "every recorded change is an edge of the link's lifecycle",
      fc.property(linkArbitrary, remoteItemArbitrary, (link, item) => {
        const change = observeLink(link, readItem(item, link));
        if (change.type !== LINK_CHANGE.unchanged) {
          expect(edges[link.status]).toContain(change.type);
        }
      }),
    );
  });

  test("the link ends in the state SharePoint's item calls for", () => {
    assertProperty(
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
            // A newer document version waits on the write path, which owns
            // the link while the file is there.
            if (
              link.status === SHAREPOINT_FILE_LINK_STATUS.pushBlocked ||
              link.status === SHAREPOINT_FILE_LINK_STATUS.pushRefused
            ) {
              expect(status).toBe(link.status);
              return;
            }
            // Graph answers 304 to the known ETag: a newer file keeps waiting,
            // and a link whose item had gone is back in sync.
            if (readItem(item, link).type === REMOTE_OBSERVATION.notModified) {
              expect(status).toBe(
                link.status === SHAREPOINT_FILE_LINK_STATUS.remoteAhead ||
                  link.status === SHAREPOINT_FILE_LINK_STATUS.pullFailed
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
