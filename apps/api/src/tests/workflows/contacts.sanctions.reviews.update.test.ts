import { setSystemTime } from "bun:test";
import * as v from "valibot";

import reviewMatch from "@/api/handlers/contacts/sanctions/reviews/update";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  expectRefusals,
  FORBIDDEN,
  rlsActors,
} from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import {
  CONTACT_MISSING,
  screenedContacts,
} from "@/api/tests/helpers/sanctions-workflow";

testRlsWriteWorkflow(
  reviewMatch,
  "a dismissed sanctions match keeps the reviewer and the reason, its namesake stays open, and an outdated reading cannot dismiss it",
  async (verify, fixture) => {
    const reviewedAt = new Date("2026-12-01T09:00:00.000Z");
    setSystemTime(reviewedAt);
    try {
      const actors = await rlsActors(fixture);
      const { people, request, eventsAbout, ids } = actors;
      const { matched, open, seen, storedMatch } =
        await screenedContacts(actors);
      const match = await storedMatch(ids.contactA);
      const reason = "Different date of birth";
      const input = (
        by: keyof typeof people,
        expectedEntryHash = match.entryHash,
      ) =>
        request(reviewMatch, {
          by,
          method: "PUT",
          route: "/v1/contacts/:contactId/sanctions/reviews",
          params: { contactId: ids.contactA },
          body: v.parse(reviewMatch.config.body, {
            source: match.sourceId,
            sourceEntryId: match.sourceEntryId,
            disposition: "dismissed",
            reason: `  ${reason}  `,
            expectedContactFingerprint: match.contactFingerprint,
            expectedEntryHash,
          }),
        });
      const read = async () => ({
        target: await seen(ids.contactA),
        namesake: await seen(ids.contactA2),
        events: await eventsAbout(AUDIT_RESOURCE_TYPE.CONTACT),
      });
      const review = {
        disposition: "dismissed",
        reviewedBy: people.lawyer.userId,
        reviewReason: reason,
      };
      await expectRefusals(reviewMatch, read, [
        { input: input("intern"), refusal: FORBIDDEN },
        { input: input("stranger"), refusal: CONTACT_MISSING },
      ]);
      await verify({
        read,
        before: { target: matched, namesake: matched, events: new Set() },
        refused: input("lawyer", "0".repeat(64)),
        refusal: {
          code: 409,
          response: {
            code: "conflict",
            message:
              "This match is no longer current; read contacts.sanctions.get before reviewing it",
          },
        },
        retry: () => input("lawyer"),
        replay: "same-success",
        success: {
          ...match,
          ...review,
          reviewedAt,
          reviewedContactFingerprint: match.contactFingerprint,
          reviewedEntryHash: match.entryHash,
          updatedAt: reviewedAt,
        },
        after: {
          target: { ...matched, matches: [{ ...open, ...review }] },
          namesake: matched,
          events: new Set([
            {
              userId: people.lawyer.userId,
              action: AUDIT_ACTION.UPDATE,
              resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
              resourceId: ids.contactA,
            },
          ]),
        },
      });
    } finally {
      setSystemTime();
    }
  },
);
