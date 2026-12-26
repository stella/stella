import { useTranslations } from "use-intl";

import {
  List,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";

import type {
  InviteOutcome,
  InviteOutcomes,
} from "@/lib/organization/send-invitations";

const OUTCOME_TONES = {
  alreadyInvited: "neutral",
  alreadyMember: "neutral",
  invited: "success",
  notSent: "warning",
  refused: "destructive",
  sending: "neutral",
  unconfirmed: "warning",
  waiting: "neutral",
} as const satisfies Record<InviteOutcome["type"], string>;

const OUTCOME_KEYS = {
  alreadyInvited: "organization.invitations.alreadyInvited",
  alreadyMember: "organization.invitations.alreadyMember",
  invited: "organization.invitations.outcomeInvited",
  notSent: "organization.invitations.outcomeNotSent",
  refused: "organization.invitations.outcomeRefused",
  sending: "common.sending",
  unconfirmed: "organization.invitations.outcomeUnconfirmed",
  waiting: "organization.invitations.outcomeWaiting",
} as const satisfies Record<InviteOutcome["type"], string>;

/** What became of each address, in the order they were listed. */
export const InviteOutcomeList = ({
  outcomes,
}: {
  outcomes: InviteOutcomes;
}) => {
  const t = useTranslations();
  const reasonOf = (outcome: InviteOutcome) => {
    if (outcome.type === "refused") {
      return outcome.reason;
    }
    return outcome.type === "unconfirmed"
      ? t("organization.invitations.unconfirmedReason")
      : undefined;
  };
  return (
    <List aria-live="polite">
      {[...outcomes].map(([email, outcome]) => {
        const reason = reasonOf(outcome);
        return (
          <ListItem key={email}>
            <ListItemContent>
              <ListItemTitle dir="ltr">{email}</ListItemTitle>
              {reason !== undefined && (
                <ListItemDescription variant="paragraph">
                  {reason}
                </ListItemDescription>
              )}
            </ListItemContent>
            <ListItemActions>
              <ListItemStatus tone={OUTCOME_TONES[outcome.type]}>
                {t(OUTCOME_KEYS[outcome.type])}
              </ListItemStatus>
            </ListItemActions>
          </ListItem>
        );
      })}
    </List>
  );
};
