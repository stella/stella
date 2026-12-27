import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import {
  ConsentDecisionFace,
  consentLinePending,
} from "@/components/oauth-consent/consent-step.pending";
import {
  SignedInAs,
  UseAnotherAccount,
} from "@/components/oauth-consent/oauth-account";

/** As whom and where the app will work, and that this can be ended. */
export const ConsentLine = ({
  email,
  organizationName,
  pending,
}: {
  email: string;
  organizationName: string | null;
  pending: boolean;
}) => {
  const t = useTranslations("consent");
  if (organizationName === null) {
    return pending ? consentLinePending : <SignedInAs email={email} />;
  }
  return (
    <>
      {t.rich("connectLine", {
        account: (chunks) => <bdi className="break-all">{chunks}</bdi>,
        email,
        organization: (chunks) => <bdi>{chunks}</bdi>,
        organizationName,
      })}
    </>
  );
};

type ConsentOrganizationSelectProps = {
  activeOrganizationId: string | null;
  disabled: boolean;
  onOrganizationSwitch: (organizationId: string) => void;
  organizationName: string | null;
  organizations: readonly { id: string; name: string }[] | undefined;
};

/** Where the app will work, for a person with more than one organization. */
export const ConsentOrganizationSelect = ({
  activeOrganizationId,
  disabled,
  onOrganizationSwitch,
  organizationName,
  organizations,
}: ConsentOrganizationSelectProps) => {
  const t = useTranslations("organization");
  if (organizations === undefined || organizations.length < 2) {
    return null;
  }
  return (
    <Select
      disabled={disabled}
      onValueChange={(organizationId) => {
        if (
          typeof organizationId === "string" &&
          organizationId !== activeOrganizationId
        ) {
          onOrganizationSwitch(organizationId);
        }
      }}
      value={activeOrganizationId}
    >
      <SelectTrigger
        aria-label={t("switchOrganization")}
        className="min-h-11 w-full"
      >
        <SelectValue>{() => organizationName}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {organizations.map((organization) => (
          <SelectItem key={organization.id} value={organization.id}>
            {organization.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};

const ALLOW_BLOCKED_REASONS = {
  details: "clientDetailsRequired",
  nothing_on: "nothingOn",
} as const;

export const ConsentDecision = ({
  allowBlocked,
  hasError,
  isPending,
  onAccountSwitch,
  onDecide,
}: {
  /** Why Allow cannot be pressed: details still missing, or nothing left on. */
  allowBlocked: keyof typeof ALLOW_BLOCKED_REASONS | null;
  hasError: boolean;
  isPending: boolean;
  onAccountSwitch: () => void;
  onDecide: (accept: boolean) => void;
}) => {
  const t = useTranslations("consent");
  const tCommon = useTranslations("common");
  return (
    <ConsentDecisionFace
      allow={
        <Button
          className="w-full"
          disabled={isPending || allowBlocked !== null}
          disabledReason={
            isPending
              ? tCommon("saving")
              : t(ALLOW_BLOCKED_REASONS[allowBlocked ?? "details"])
          }
          loading={isPending}
          onClick={() => {
            onDecide(true);
          }}
          size="lg"
          type="button"
        >
          {t("allow")}
        </Button>
      }
      choices={
        <>
          <Button
            disabled={isPending}
            disabledReason={tCommon("saving")}
            onClick={() => {
              onDecide(false);
            }}
            type="button"
            variant="ghost"
          >
            {tCommon("decline")}
          </Button>
          <UseAnotherAccount
            disabled={isPending}
            onAccountSwitch={onAccountSwitch}
          />
        </>
      }
      error={
        hasError ? (
          <p className="text-destructive text-sm">{t("error")}</p>
        ) : null
      }
    />
  );
};
