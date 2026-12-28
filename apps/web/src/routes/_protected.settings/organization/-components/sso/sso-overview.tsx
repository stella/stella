import type { ReactNode } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { OrganizationSsoDomainSummary } from "@stll/api-contract/sso";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { CheckIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { SSO_SETUP_PICKER } from "@/features/sso/sso-setup-kinds";

import { SsoDomains } from "./sso-domains";

type ChecklistStepState = "done" | "open" | "upcoming";

const checklistStepState = ({
  done,
  upcoming,
}: {
  done: boolean;
  upcoming: boolean;
}): ChecklistStepState => {
  if (done) {
    return "done";
  }
  return upcoming ? "upcoming" : "open";
};

const STEP_MARK_CLASS = {
  done: "border-success text-success",
  open: "border-foreground text-foreground",
  upcoming: "border-border text-muted-foreground",
} as const satisfies Record<ChecklistStepState, string>;

type ChecklistStepProps = {
  number: number;
  done: boolean;
  /** Steps that cannot start yet read quieter. */
  upcoming: boolean;
  title: string;
  description: ReactNode;
  children?: ReactNode;
};

/** One numbered step of the setup checklist. */
const ChecklistStep = ({
  children,
  description,
  done,
  number,
  title,
  upcoming,
}: ChecklistStepProps) => {
  const t = useTranslations();
  return (
    <li className="flex gap-4">
      <span
        aria-hidden="true"
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-medium tabular-nums",
          STEP_MARK_CLASS[checklistStepState({ done, upcoming })],
        )}
      >
        {done ? <CheckIcon className="size-4" /> : number}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-3 pt-0.5">
        <div className="flex flex-col gap-1">
          <Heading
            level={2}
            tone={upcoming ? "muted" : "default"}
            variant="section"
          >
            {title}
          </Heading>
          {done && (
            <span className="sr-only">
              {t("settings.organization.sso.overview.stepDone")}
            </span>
          )}
          <p className="text-muted-foreground text-sm">{description}</p>
        </div>
        {children}
      </div>
    </li>
  );
};

type SsoOverviewProps = {
  domains: readonly OrganizationSsoDomainSummary[];
  domainsTruncated: boolean;
  onChanged: () => Promise<void>;
};

/**
 * The setup checklist before any provider is connected: verify a domain,
 * connect a provider (open once a domain is verified), test, set the rules.
 */
export const SsoOverview = ({
  domains,
  domainsTruncated,
  onChanged,
}: SsoOverviewProps) => {
  const t = useTranslations();
  const domainVerified = domains.some((domain) => domain.status === "verified");
  return (
    <div className="flex flex-col gap-6">
      <p className="text-muted-foreground text-sm">
        {t("settings.organization.sso.overview.prerequisites")}
      </p>
      <ol
        aria-label={t("settings.organization.sso.overview.stepsLabel")}
        className="flex flex-col gap-8"
      >
        <ChecklistStep
          description={t(
            "settings.organization.sso.overview.domainDescription",
          )}
          done={domainVerified}
          number={1}
          title={t("settings.organization.sso.overview.domainTitle")}
          upcoming={false}
        >
          <SsoDomains
            domains={domains}
            domainsTruncated={domainsTruncated}
            onChanged={onChanged}
          />
        </ChecklistStep>
        <ChecklistStep
          description={t(
            "settings.organization.sso.overview.providerDescription",
          )}
          done={false}
          number={2}
          title={t("settings.organization.sso.overview.providerTitle")}
          upcoming={!domainVerified}
        >
          {domainVerified ? (
            <div>
              <Button
                render={
                  <Link
                    search={{ setup: SSO_SETUP_PICKER }}
                    to="/settings/organization/sso"
                  />
                }
              >
                {t("settings.organization.sso.overview.chooseProvider")}
              </Button>
            </div>
          ) : (
            <p className="text-muted-foreground text-sm">
              {t("settings.organization.sso.overview.providerLocked")}
            </p>
          )}
        </ChecklistStep>
        <ChecklistStep
          description={t("settings.organization.sso.overview.testDescription")}
          done={false}
          number={3}
          title={t("settings.organization.sso.overview.testTitle")}
          upcoming
        />
        <ChecklistStep
          description={t("settings.organization.sso.overview.rulesDescription")}
          done={false}
          number={4}
          title={t("settings.organization.sso.overview.rulesTitle")}
          upcoming
        />
      </ol>
    </div>
  );
};
