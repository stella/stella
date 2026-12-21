import { useTranslations } from "use-intl";

import type { LoadedCatalogueEntry } from "@stll/catalogue";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import {
  AlertTriangleIcon,
  BanknoteIcon,
  CogIcon,
  ExternalLinkIcon,
  FileBadgeIcon,
  type LucideIcon,
  TagIcon,
  UserIcon,
  XIcon,
} from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import { CatalogueEntryIcon } from "@/components/catalogue/catalogue-entry-icon";
import {
  nativeToolDescriptionKey,
  nativeToolLabelKey,
} from "@/components/catalogue/native-tool-label";

/**
 * iOS Privacy-Nutritional-Label-style detail panel. Replaces the stack
 * preview on the right when the user focuses a catalogue row on the
 * left. Lists provenance, cost, setup, jurisdictions, and tags as
 * separate sections with hairline dividers; a single primary button
 * commits the choice (or removes if already installed). For
 * non-first-party entries, the third-party disclaimer renders inline
 * above the primary action — no modal popup.
 */
type CatalogueDetailPreviewProps = {
  entry: LoadedCatalogueEntry;
  installed: boolean;
  onConfirm: () => void;
  onCancel: () => void;
};

export const CatalogueDetailPreview = ({
  entry,
  installed,
  onConfirm,
  onCancel,
}: CatalogueDetailPreviewProps) => {
  const t = useTranslations();
  const isFirstParty = entry.author === "stella";
  const labelKey = nativeToolLabelKey({ slug: entry.slug, kind: entry.kind });
  const descriptionKey = nativeToolDescriptionKey({
    slug: entry.slug,
    kind: entry.kind,
  });

  return (
    <div className="flex h-full max-h-full w-full items-stretch justify-center overflow-hidden">
      <div className="bg-background border-border/40 shadow-floating relative flex h-full max-h-full w-full max-w-[340px] flex-col rounded-2xl border">
        {/* Inset so the glyph sits where it did before it had a box. */}
        <Button
          aria-label={t("common.close")}
          className="absolute end-3 top-3"
          onClick={onCancel}
          size="icon-sm"
          variant="muted"
        >
          <XIcon className="size-5" />
        </Button>

        {/* Header */}
        <header className="border-border flex items-center gap-3 border-b px-5 py-4">
          <CatalogueEntryIcon
            icon={entry.icon}
            iconUrl={entry.iconUrl ?? null}
            kind={entry.kind}
            size={40}
            slug={entry.slug}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <h2
              className="text-foreground min-w-0 text-base leading-tight font-semibold"
              dir="auto"
            >
              <TruncatedText>
                {labelKey ? t(labelKey) : entry.displayName}
              </TruncatedText>
            </h2>
            <p className="text-muted-foreground text-xs tracking-wider uppercase">
              {t(`catalogue.filter.${kindToFilter(entry.kind)}`)}
            </p>
          </div>
        </header>

        {/* Body — description at top, metadata pinned at the bottom so
            the prose has breathing room. The whole body scrolls only
            when content overflows the available space. */}
        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-5">
          <Section title={t("onboarding.catalogueDetailAbout")}>
            <p className="text-foreground text-sm leading-relaxed">
              {descriptionKey ? t(descriptionKey) : entry.description}
            </p>
          </Section>

          <div className="mt-auto flex flex-col gap-5">
            <Divider />

            <Section title={t("common.details")}>
              <div className="grid grid-cols-2 gap-3">
                <AuthorField
                  ariaLabel={t("common.author")}
                  authorUrl={entry.authorUrl}
                  isFirstParty={isFirstParty}
                  value={isFirstParty ? "stella" : entry.author}
                />
                <Field
                  ariaLabel={t("onboarding.catalogueDetailLicense")}
                  icon={FileBadgeIcon}
                  value={entry.license}
                />
                <Field
                  ariaLabel={t("onboarding.catalogueDetailCost")}
                  icon={BanknoteIcon}
                  value={t(`catalogue.cost.${entry.cost}`)}
                />
                <Field
                  ariaLabel={t("onboarding.catalogueDetailSetup")}
                  icon={CogIcon}
                  value={t(`catalogue.setup.${setupKey(entry.setup)}`)}
                />
              </div>
              {entry.jurisdictions.length > 0 && (
                <ChipRow
                  ariaLabel={t("onboarding.catalogueDetailJurisdictions")}
                  icon={TagIcon}
                  values={entry.jurisdictions}
                />
              )}
            </Section>

            {!isFirstParty && (
              <div className="border-warning/40 bg-warning/10 flex gap-2 rounded-md border p-3">
                <AlertTriangleIcon className="text-warning-foreground mt-0.5 size-4 shrink-0" />
                <p className="text-warning-foreground text-xs leading-relaxed">
                  {t("onboarding.catalogueThirdPartyDisclaimer", {
                    author: entry.author,
                  })}
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Footer with primary action */}
        <footer className="border-border flex flex-col gap-2 border-t px-5 py-4">
          {installed ? (
            <Button
              className="w-full"
              onClick={onConfirm}
              type="button"
              variant="destructive-outline"
            >
              {t("common.remove")}
            </Button>
          ) : (
            <Button className="w-full" onClick={onConfirm} type="button">
              {isFirstParty
                ? t("common.add")
                : t("onboarding.catalogueThirdPartyConfirm")}
            </Button>
          )}
        </footer>
      </div>
    </div>
  );
};

const Section = ({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) => (
  <section className="flex flex-col gap-2.5">
    <h3 className="text-muted-foreground text-xs font-medium tracking-wider uppercase">
      {title}
    </h3>
    {children}
  </section>
);

/**
 * Icon + value, no redundant label. The icon and choice (e.g. 💵
 * "Zdarma") convey meaning together — "Cena" prefix is redundant.
 */
const Field = ({
  icon: Icon,
  ariaLabel,
  value,
}: {
  icon: LucideIcon;
  ariaLabel: string;
  value: string;
}) => {
  const fieldLabel = `${ariaLabel}: ${value}`;

  return (
    <div
      aria-label={fieldLabel}
      className="flex w-fit max-w-full min-w-0 items-center gap-2"
      role="group"
    >
      <Icon
        aria-hidden="true"
        className="text-muted-foreground size-4 shrink-0"
      />
      <TruncatedText className="text-foreground text-sm font-medium">
        {value}
      </TruncatedText>
    </div>
  );
};

const AuthorField = ({
  ariaLabel,
  authorUrl,
  value,
}: {
  ariaLabel: string;
  authorUrl: string | undefined;
  isFirstParty: boolean;
  value: string;
}) => {
  const safeAuthorUrl = sanitizeHref(authorUrl);
  const fieldLabel = `${ariaLabel}: ${value}`;
  const inner = (
    <>
      <UserIcon
        aria-hidden="true"
        className="text-muted-foreground size-4 shrink-0"
      />
      <TruncatedText className="text-foreground text-sm font-medium">
        {value}
      </TruncatedText>
      {safeAuthorUrl && (
        <ExternalLinkIcon
          aria-hidden="true"
          className="text-muted-foreground size-3 shrink-0"
        />
      )}
    </>
  );

  if (safeAuthorUrl) {
    return (
      <a
        aria-label={fieldLabel}
        className="hover:bg-muted -mx-1 flex w-fit max-w-full min-w-0 items-center gap-2 rounded-md px-1 py-0.5"
        href={sanitizeHref(authorUrl)}
        onClick={(e) => e.stopPropagation()}
        rel="noreferrer"
        target="_blank"
      >
        {inner}
      </a>
    );
  }

  return (
    <div
      aria-label={fieldLabel}
      className="flex w-fit max-w-full min-w-0 items-center gap-2"
      role="group"
    >
      {inner}
    </div>
  );
};

const ChipRow = ({
  icon: Icon,
  ariaLabel,
  values,
}: {
  icon: LucideIcon;
  ariaLabel: string;
  values: readonly string[];
}) => (
  <div aria-label={ariaLabel} className="flex items-center gap-2" role="group">
    <Icon
      aria-hidden="true"
      className="text-muted-foreground size-4 shrink-0"
    />
    <div className="flex flex-wrap gap-1.5">
      {values.map((value) => (
        <span
          className="bg-muted text-foreground inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium"
          key={value}
        >
          {value}
        </span>
      ))}
    </div>
  </div>
);

const Divider = () => <div className="bg-border h-px w-full" />;

const kindToFilter = (kind: LoadedCatalogueEntry["kind"]) => {
  if (kind === "skill") {
    return "skills" as const;
  }
  if (kind === "mcp") {
    return "mcps" as const;
  }
  return "nativeTools" as const;
};

const setupKey = (setup: string) => {
  if (setup === "api-key") {
    return "apiKey" as const;
  }
  if (setup === "account") {
    return "account" as const;
  }
  return "none" as const;
};
