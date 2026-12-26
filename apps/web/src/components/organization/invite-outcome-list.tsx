import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  List,
  ListItem,
  ListItemActions,
  ListItemContent,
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
  failed: "destructive",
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
  failed: "organization.invitations.outcomeRefused",
  invited: "organization.invitations.outcomeInvited",
  notSent: "organization.invitations.outcomeNotSent",
  refused: "organization.invitations.outcomeRefused",
  sending: "common.sending",
  unconfirmed: "organization.invitations.outcomeUnconfirmed",
  waiting: "organization.invitations.outcomeWaiting",
} as const satisfies Record<InviteOutcome["type"], string>;

/** What became of each address, in the order they were listed. */
export const InviteOutcomeList = ({
  onEdit,
  outcomes,
}: {
  /** Takes a refused address back to be put right; absent while sending. */
  onEdit: ((email: string) => void) | undefined;
  outcomes: InviteOutcomes;
}) => {
  const t = useTranslations();
  // Shown whole at any width: it says what to do about the address.
  const reasonOf = (outcome: InviteOutcome) => {
    if (outcome.type === "refused" || outcome.type === "failed") {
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
                <p className="text-muted-foreground text-xs">{reason}</p>
              )}
            </ListItemContent>
            <ListItemActions>
              <ListItemStatus tone={OUTCOME_TONES[outcome.type]}>
                {t(OUTCOME_KEYS[outcome.type])}
              </ListItemStatus>
              {outcome.type === "refused" && onEdit !== undefined && (
                <Button
                  aria-label={t("organization.invitations.editAddress", {
                    email,
                  })}
                  onClick={() => onEdit(email)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("common.edit")}
                </Button>
              )}
            </ListItemActions>
          </ListItem>
        );
      })}
    </List>
  );
};
