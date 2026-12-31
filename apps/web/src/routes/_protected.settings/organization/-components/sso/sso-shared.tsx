import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { cn } from "@stll/ui/utils";

import { CopyControl } from "@/components/copy-control";
import { env } from "@/env";
import { useFormatter } from "@/i18n/formatting-context";
import { browserAuthBaseUrl } from "@/lib/api-url";
import { SsoOrganizationLinePending } from "@/routes/_protected.settings/-organization.sso.pending";

/*
 * Button sizes on the SSO pages follow the other settings pages, one size per
 * role: a form's or a step's own action (Save, Next, Load beside its field)
 * at the default size; a section's header action and a row's actions (Add
 * provider, Set up SCIM, Test sign-in, Remove, Approve) at `sm`; a value's
 * Copy at `xs`; a link inside running text at `inline`.
 */

/** The origin Better Auth answers on in this deployment. */
export const ssoAuthOrigin = (): string => browserAuthBaseUrl();

/** The web app's public origin, which serves the sign-in page. */
export const ssoAppOrigin = (): string => env.VITE_PUBLIC_APP_URL;

const boldTag = (chunks: ReactNode) => (
  <strong className="text-foreground font-medium">{chunks}</strong>
);

/**
 * Bold UI names inside a guide's sentences, and the external link a
 * sentence names when the guide has one.
 */
export const useGuideRichText = () => {
  const t = useTranslations();
  return {
    t,
    tags: (href?: string) =>
      href === undefined
        ? { b: boldTag }
        : {
            b: boldTag,
            link: (chunks: ReactNode) => (
              <Button
                render={
                  <a
                    href={sanitizeHref(href)}
                    rel="noreferrer"
                    target="_blank"
                  />
                }
                size="inline"
                variant="link"
              >
                {chunks}
              </Button>
            ),
          },
  };
};

type CopyValueFieldProps = {
  label: ReactNode;
  /** A quiet note beside the label (required, optional, replace...). */
  note?: ReactNode;
  value: string;
};

/** A value an administrator copies elsewhere: its name, the value, Copy. */
export const CopyValueField = ({ label, note, value }: CopyValueFieldProps) => (
  <div className="flex flex-col gap-1.5">
    <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
      <span className="text-foreground font-medium">{label}</span>
      {note !== undefined && (
        <span className="text-muted-foreground text-xs">{note}</span>
      )}
    </div>
    <div className="border-border flex items-start gap-2 rounded-lg border py-1 ps-3 pe-1">
      {/* The whole value stays readable: long URLs wrap anywhere, never
          past the card edge, and never hide their tail behind an ellipsis. */}
      <code
        className="text-foreground min-w-0 flex-1 py-1 font-mono text-xs wrap-anywhere"
        dir="ltr"
      >
        {value}
      </code>
      <CopyControl size="xs" text={value} variant="ghost" />
    </div>
  </div>
);

/** Under a settings list that has more entries than the page shows. */
export const SsoListTruncated = ({ shown }: { shown: number }) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <p className="text-muted-foreground text-sm">
      {t("common.listTruncated", {
        count: format.number(shown),
      })}
    </p>
  );
};

type WizardStepProps = {
  /** The step's content: its guide, fields and values. */
  children: ReactNode;
  /** The step's forward action: next, save, or finish. */
  primary: ReactNode;
  /**
   * Why the forward action cannot run yet. It is written beside the action,
   * not only in the disabled button's tooltip, so nobody has to hover to
   * learn what is missing.
   */
  blocker?: string | null | undefined;
};

/**
 * One step of a provider's setup guide below the frame's header, progress
 * and title: the content, then one action row. Every step draws its action
 * the way a settings form draws its save, at the start under the content,
 * with what still blocks it beside it. Back is the arrow above the progress.
 */
export const WizardStep = ({
  blocker = null,
  children,
  primary,
}: WizardStepProps) => (
  <div className="flex flex-col gap-8">
    <div className="flex min-w-0 flex-col gap-6">{children}</div>
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      {primary}
      {blocker !== null && (
        <p className="text-muted-foreground min-w-0 text-sm">{blocker}</p>
      )}
    </div>
  </div>
);

/**
 * The organization SSO is set up for. The page and the setup open in
 * whichever organization is active, so they always say which one it is.
 */
export const SsoOrganizationLine = ({
  className,
  organizationName,
}: {
  /** None while the organization loads. */
  organizationName: string | undefined;
  className?: string | undefined;
}) => {
  const t = useTranslations();
  if (organizationName === undefined) {
    return <SsoOrganizationLinePending />;
  }
  return (
    <p className={cn("text-muted-foreground text-sm wrap-anywhere", className)}>
      {t.rich("settings.organization.sso.organizationLine", {
        organization: organizationName,
        b: (chunks) => (
          <strong className="text-foreground font-medium">{chunks}</strong>
        ),
      })}
    </p>
  );
};
