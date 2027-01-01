import type { PgColumn } from "drizzle-orm/pg-core";

import { organizationSsoPendingMember } from "@/api/db/auth-schema";
import {
  agentSkills,
  aiMemories,
  contacts,
  correspondenceAllowedSenders,
  desktopEditSessions,
  inboxItemMarks,
  workObligations,
} from "@/api/db/schema";

/** `except` names the rows that keep the reference all the same, and why. */
type PersonColumn = { column: PgColumn } & (
  | { fate: "cleared"; except?: string }
  | { fate: "kept"; reason: string }
  | { fate: "never_written"; reason: string }
);

/**
 * What an account's deletion does with each reference to the person in a
 * table that has more than one. A step that names such a table answers for
 * the table, not for all its columns, so each is listed here:
 * `account-deletion-coverage.test.ts` holds the list complete, and
 * `account-deletion-person-columns.postgres.test.ts` deletes an account that
 * stands in every one of them.
 */
export const ACCOUNT_DELETION_PERSON_COLUMNS: readonly PersonColumn[] = [
  { column: organizationSsoPendingMember.userId, fate: "cleared" },
  { column: organizationSsoPendingMember.reviewedBy, fate: "cleared" },
  {
    column: agentSkills.userId,
    fate: "kept",
    reason:
      "A team skill belongs to the organization; private ones are deleted.",
  },
  {
    column: agentSkills.updatedBy,
    fate: "kept",
    reason: "The last editor of a team skill, kept like its author.",
  },
  { column: aiMemories.userId, fate: "cleared" },
  { column: aiMemories.createdBy, fate: "cleared" },
  { column: contacts.originatingAttorneyId, fate: "cleared" },
  { column: contacts.responsibleAttorneyId, fate: "cleared" },
  {
    column: contacts.createdBy,
    fate: "kept",
    reason: "Who entered a contact of the organization.",
  },
  {
    column: correspondenceAllowedSenders.ownerUserId,
    fate: "never_written",
    reason:
      "No product code creates a personal sender address; its deletion comes with what does.",
  },
  {
    column: correspondenceAllowedSenders.approvedBy,
    fate: "kept",
    reason:
      "Who approved a shared mailbox; the name and address shown with it are erased.",
  },
  { column: desktopEditSessions.createdBy, fate: "cleared" },
  {
    column: desktopEditSessions.takeoverRequestedBy,
    fate: "cleared",
    except:
      "A colleague's closed session keeps who had asked to take it over; nothing can be handed over any more.",
  },
  { column: inboxItemMarks.userId, fate: "cleared" },
  { column: inboxItemMarks.passedOnTo, fate: "cleared" },
  {
    column: workObligations.ownerUserId,
    fate: "kept",
    reason: "The owner of finished work; open work changes hands.",
  },
  {
    column: workObligations.acknowledgedByUserId,
    fate: "kept",
    reason: "Who took finished work on.",
  },
  {
    column: workObligations.createdByUserId,
    fate: "kept",
    reason: "Who entered the work.",
  },
];
