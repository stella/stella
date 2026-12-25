import type { ReactNode } from "react";
import { useState } from "react";

import { useTranslations } from "use-intl";

import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button } from "@stll/ui/button";
import { useLayoutMeasurement } from "@stll/ui/effects-dom";
import {
  BanknoteIcon,
  CogIcon,
  ExternalLinkIcon,
  FileBadgeIcon,
  KeyRoundIcon,
  LinkIcon,
  type LucideIcon,
  TagIcon,
  TagsIcon,
  UserIcon,
  XIcon,
} from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import {
  nativeToolDescriptionKey,
  nativeToolLabelKey,
} from "@/components/catalogue/native-tool-label";
import Tooltip from "@/components/tooltip";
import {
  ToolDetailPanelFrame,
  ToolDetailSection,
} from "@/features/knowledge/views/tools/tool-detail-panel.pending";
import type { KnowledgeToolDetail } from "@/features/knowledge/views/tools/tools-seam";
import { PRACTICE_AREA_LABEL_KEY } from "@/lib/tools-catalogue";

type ToolDetailPanelViewProps = {
  tool: KnowledgeToolDetail;
  onClose: () => void;
  /** `h1` where the tool is the page, not a panel beside one. */
  titleElement?: "h1" | "h2" | undefined;
  /** Long-form content after the summary, e.g. a tool's full documentation. */
  body?: ReactNode;
  /** The panel's actions; the footer bar renders only when given. */
  footer?: ReactNode;
  /** Dialogs the route owns. */
  children?: ReactNode;
};

export const ToolDetailPanelView = ({
  tool,
  onClose,
  titleElement: Title = "h2",
  body,
  footer,
  children,
}: ToolDetailPanelViewProps) => {
  const t = useTranslations();
  const isFirstParty = tool.author === "stella";
  const homepageUrl = sanitizeHref(tool.homepage ?? tool.authorUrl);
  const labelKey = nativeToolLabelKey({ slug: tool.slug, kind: tool.kind });
  const descriptionKey = nativeToolDescriptionKey({
    slug: tool.slug,
    kind: tool.kind,
  });
  const description = descriptionKey ? t(descriptionKey) : tool.description;

  return (
    <ToolDetailPanelFrame
      body={
        <>
          {description && (
            <ToolDetailSection title={t("onboarding.catalogueDetailAbout")}>
              {/* Remount per entry so expanded/overflow state starts fresh
                (the panel itself is not remounted per selection). */}
              <ExpandableText key={description} text={description} />
            </ToolDetailSection>
          )}

          {tool.connection && (
            <ToolDetailSection title={t("catalogue.configuration")}>
              <div className="flex flex-col gap-2">
                <Field
                  ariaLabel={t("knowledge.mcp.urlLabel")}
                  icon={LinkIcon}
                  value={tool.connection.url}
                />
                <Field
                  ariaLabel={t("catalogue.detailAuthMethod")}
                  icon={KeyRoundIcon}
                  value={t(
                    `knowledge.mcp.auth.${authKey(tool.connection.authType)}`,
                  )}
                />
                {tool.connection.serverVersion && (
                  <Field
                    ariaLabel={t("common.version")}
                    icon={TagIcon}
                    value={tool.connection.serverVersion}
                  />
                )}
              </div>
            </ToolDetailSection>
          )}

          {body}

          <div className="mt-auto flex flex-col gap-5">
            <Divider />
            <ToolDetailSection title={t("common.details")}>
              <div className="grid grid-cols-2 gap-3">
                <AuthorField
                  ariaLabel={t("common.author")}
                  authorUrl={tool.authorUrl}
                  value={isFirstParty ? "stella" : tool.author}
                />
                {tool.license && (
                  <Field
                    ariaLabel={t("onboarding.catalogueDetailLicense")}
                    icon={FileBadgeIcon}
                    value={tool.license}
                  />
                )}
                {tool.cost && (
                  <Field
                    ariaLabel={t("onboarding.catalogueDetailCost")}
                    icon={BanknoteIcon}
                    value={t(`catalogue.cost.${tool.cost}`)}
                  />
                )}
                <Field
                  ariaLabel={t("onboarding.catalogueDetailSetup")}
                  icon={CogIcon}
                  value={t(`catalogue.setup.${setupKey(tool.setup)}`)}
                />
              </div>
              {tool.tags.length > 0 && (
                <ChipRow
                  ariaLabel={t("publicTools.practiceArea")}
                  icon={TagsIcon}
                  values={tool.tags.map((area) =>
                    t(PRACTICE_AREA_LABEL_KEY[area]),
                  )}
                />
              )}
              {tool.jurisdictions.length > 0 && (
                <ChipRow
                  ariaLabel={t("onboarding.catalogueDetailJurisdictions")}
                  icon={TagIcon}
                  values={tool.jurisdictions}
                />
              )}
            </ToolDetailSection>
          </div>
        </>
      }
      bodyClassName="overflow-y-auto"
      footer={footer}
      header={
        <>
          <Title
            className="text-foreground min-w-0 text-sm font-semibold"
            dir="auto"
          >
            <TruncatedText>
              {labelKey ? t(labelKey) : tool.displayName}
            </TruncatedText>
          </Title>
          {homepageUrl && (
            <a
              aria-label={t("catalogue.openHomepage")}
              className="text-muted-foreground hover:text-foreground shrink-0"
              href={sanitizeHref(tool.homepage ?? tool.authorUrl)}
              onClick={(e) => e.stopPropagation()}
              rel="noreferrer"
              target="_blank"
            >
              <ExternalLinkIcon className="size-3.5" />
            </a>
          )}
          <Button
            aria-label={t("common.close")}
            className="ms-auto shrink-0"
            onClick={onClose}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <XIcon className="size-3.5" />
          </Button>
        </>
      }
    >
      {children}
    </ToolDetailPanelFrame>
  );
};

/**
 * About-text block that clamps long copy (e.g. server-reported MCP
 * `instructions`) to a few lines, with a Show more/less toggle. The
 * toggle only appears when the text actually overflows the clamp.
 */
const ExpandableText = ({ text }: { text: string }) => {
  const t = useTranslations();
  const [expanded, setExpanded] = useState(false);
  const [textElement, setTextElement] = useState<HTMLElement | null>(null);

  // Measure only while clamped, so overflow is detected against the
  // line-clamp height. The observer keeps it correct across font loads,
  // panel animation, and width changes; new text is measured again.
  const overflowing = useLayoutMeasurement(
    expanded ? null : textElement,
    (el) => el.scrollHeight > el.clientHeight + 1,
    [text],
    false,
  );

  return (
    <div className="flex flex-col items-start gap-1.5">
      {/* Show more is the way to the rest of the text, so no hint. */}
      <TruncatedText
        className="text-foreground text-sm leading-relaxed text-pretty"
        hint={false}
        lines={expanded ? "none" : 5}
        ref={setTextElement}
        render={<p />}
      >
        {text}
      </TruncatedText>
      {(overflowing || expanded) && (
        <Button
          className="text-muted-foreground h-auto p-0"
          onClick={() => setExpanded((prev) => !prev)}
          size="sm"
          type="button"
          variant="link"
        >
          {expanded ? t("common.showLess") : t("common.showMore")}
        </Button>
      )}
    </div>
  );
};

type FieldProps = {
  icon: LucideIcon;
  ariaLabel: string;
  value: string;
};

const Field = ({ icon: Icon, ariaLabel, value }: FieldProps) => {
  const fieldLabel = `${ariaLabel}: ${value}`;

  return (
    <Tooltip
      className="max-w-80 text-start whitespace-normal"
      content={<FieldTooltipContent label={ariaLabel} value={value} />}
      render={
        <div
          aria-label={fieldLabel}
          className="flex w-fit max-w-full min-w-0 items-center gap-2"
          role="group"
        >
          <Icon
            aria-hidden="true"
            className="text-muted-foreground size-4 shrink-0"
          />
          <TruncatedText
            className="text-foreground text-sm font-medium"
            hint={false}
          >
            {value}
          </TruncatedText>
        </div>
      }
    />
  );
};

type AuthorFieldProps = {
  ariaLabel: string;
  authorUrl: string | undefined;
  value: string;
};

const AuthorField = ({ ariaLabel, authorUrl, value }: AuthorFieldProps) => {
  const safeAuthorUrl = sanitizeHref(authorUrl);
  const fieldLabel = `${ariaLabel}: ${value}`;
  const tooltipContent = (
    <FieldTooltipContent label={ariaLabel} value={value} />
  );
  const inner = (
    <>
      <UserIcon
        aria-hidden="true"
        className="text-muted-foreground size-4 shrink-0"
      />
      <TruncatedText
        className="text-foreground text-sm font-medium"
        hint={false}
      >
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
      <Tooltip
        className="max-w-80 text-start whitespace-normal"
        content={tooltipContent}
        render={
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
        }
      />
    );
  }

  return (
    <Tooltip
      className="max-w-80 text-start whitespace-normal"
      content={tooltipContent}
      render={
        <div
          aria-label={fieldLabel}
          className="flex w-fit max-w-full min-w-0 items-center gap-2"
          role="group"
        >
          {inner}
        </div>
      }
    />
  );
};

type FieldTooltipContentProps = {
  label: string;
  value: string;
};

const FieldTooltipContent = ({ label, value }: FieldTooltipContentProps) => (
  <span className="flex flex-col gap-1">
    <span className="text-xs opacity-75">{label}</span>
    <span className="text-xs font-medium break-all">{value}</span>
  </span>
);

type ChipRowProps = {
  icon: LucideIcon;
  ariaLabel: string;
  values: readonly string[];
};

const ChipRow = ({ icon: Icon, ariaLabel, values }: ChipRowProps) => (
  <Tooltip
    content={ariaLabel}
    render={
      <div
        aria-label={ariaLabel}
        className="flex w-fit items-center gap-2"
        role="group"
      >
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
    }
  />
);

const Divider = () => <div className="bg-border h-px w-full" />;

const authKey = (authType: "none" | "bearer" | "oauth") => {
  if (authType === "bearer") {
    return "bearer" as const;
  }
  if (authType === "oauth") {
    return "oauth2" as const;
  }
  return "none" as const;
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
