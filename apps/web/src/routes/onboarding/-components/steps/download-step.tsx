import type * as React from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { publicSiteUrl } from "@stll/api-contract/public-site";
import { sanitizeHref } from "@stll/decision-reader/sanitize-href";
import { Button, buttonVariants } from "@stll/ui/button";
import {
  ExternalLinkIcon,
  GlobeIcon,
  MonitorIcon,
  TerminalIcon,
} from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { AIProviderIcon } from "@/components/ai-provider-icons";
import { AssistantSetup } from "@/components/assistant-setup";
import { DesktopDownloadButtons } from "@/components/desktop-download-buttons";
import { useBrowserExtensionStoreUrl } from "@/features/chat/browser-control/use-browser-extension-store-url";
import { DesktopConnectionStatus } from "@/features/desktop/desktop-connection-status";
import { useDesktopAccountConnection } from "@/features/desktop/use-desktop-account-connection";
import { useHydrationSafeDesktopPlatform } from "@/hooks/use-hydration-safe-desktop-platform";
import { detached } from "@/lib/detached";
import { ClipboardWorkflowPreview } from "@/routes/onboarding/-components/clipboard-workflow-preview";

/**
 * Single source of truth for the card order: drives the rendered card
 * list, the footer button's next-card lookup, and the last-card check,
 * so reordering cards can never desync the walkthrough flow.
 */
const DOWNLOAD_TARGETS = ["desktop", "assistant", "browser"] as const;

export type DownloadTarget = (typeof DOWNLOAD_TARGETS)[number];

type DownloadStepProps = {
  onNext: () => void;
  onSkip: () => void;
  /** Which target is highlighted and shown in the right-hand preview panel. */
  selected: DownloadTarget;
  onSelect: (target: DownloadTarget) => void;
};

/**
 * Last wizard step. The desktop app is the one thing set up here; the
 * assistant card only announces the plugin and hands the walkthrough to
 * the docs, and the browser card links the store listing where the released
 * extension connects.
 */
export const DownloadStep = ({
  onNext,
  onSkip,
  selected,
  onSelect,
}: DownloadStepProps) => {
  const t = useTranslations();
  const browserExtensionStoreUrl = useBrowserExtensionStoreUrl();
  const targets = DOWNLOAD_TARGETS.filter(
    (target) => target !== "browser" || browserExtensionStoreUrl !== null,
  );
  // Footer walkthrough: while a next card exists the primary button
  // advances the highlight; on the last card it lands the user in the app.
  const nextTarget = targets.at(targets.indexOf(selected) + 1);

  return (
    <>
      <h1 className="text-foreground text-3xl font-light tracking-tight">
        {t("onboarding.appsTitle")}
      </h1>
      <p className="text-muted-foreground mt-2 text-sm">
        {t("onboarding.appsSubtitle")}
      </p>

      <div className="mt-8 flex flex-col gap-3">
        <TargetCard
          description={t("settings.account.desktopAppDescription")}
          icon={<MonitorIcon className="text-muted-foreground size-4" />}
          onSelect={() => onSelect("desktop")}
          selected={selected === "desktop"}
          title={t("settings.account.desktop")}
        />
        <TargetCard
          description={t("onboarding.mcpCardDescription")}
          icon={<AssistantIconPair />}
          onSelect={() => onSelect("assistant")}
          selected={selected === "assistant"}
          title={t("onboarding.mcpCardTitle")}
        />
        {browserExtensionStoreUrl !== null && (
          <TargetCard
            description={t("onboarding.browserExtensionCardDescription")}
            icon={<GlobeIcon className="text-muted-foreground size-4" />}
            onSelect={() => onSelect("browser")}
            selected={selected === "browser"}
            title={t("settings.connections.browserExtensionTitle")}
          />
        )}
      </div>

      {/* Below md the wizard hides the whole preview column, which is the
          only other place the download buttons and docs links render;
          without this inline fallback the step would be action-less on
          phones. */}
      <div className="mt-4 md:hidden">
        <DownloadSetupPreview target={selected} />
      </div>

      <div className="mt-auto flex items-center justify-between gap-3 pt-8">
        <Button onClick={onSkip} type="button" variant="ghost">
          {t("onboarding.skipStep")}
        </Button>
        <Button
          type="button"
          onClick={() => {
            if (nextTarget) {
              onSelect(nextTarget);
              return;
            }
            onNext();
          }}
        >
          {nextTarget ? t("common.next") : t("onboarding.getStarted")}
        </Button>
      </div>
    </>
  );
};

type DownloadSetupPreviewProps = {
  target: DownloadTarget;
};

/**
 * Right-panel content for the highlighted target, following the wizard's
 * per-step preview mechanism (globe for jurisdictions, stack for the
 * catalogue).
 */
export const DownloadSetupPreview = ({ target }: DownloadSetupPreviewProps) => {
  switch (target) {
    case "desktop":
      return <DesktopSetupPanel />;
    case "assistant":
      return <AssistantPanel />;
    case "browser":
      return <BrowserExtensionPanel />;
    default:
      target satisfies never;
      return panic(`Unknown download target: ${String(target)}`);
  }
};

type TargetCardProps = {
  title: string;
  description: string;
  icon: React.ReactNode;
  selected: boolean;
  onSelect: () => void;
};

const TargetCard = ({
  title,
  description,
  icon,
  selected,
  onSelect,
}: TargetCardProps) => (
  // A no-fill wrapper: the card inside draws the border, the hover tint and a
  // selected state distinct from hover (foreground border and ring).
  <Button
    aria-pressed={selected}
    className="group w-full"
    onClick={onSelect}
    variant="plain"
  >
    <div
      className={cn(
        "flex w-full items-start gap-3 rounded-lg border p-4 text-start",
        selected
          ? "border-foreground bg-accent/60 ring-foreground/20 ring-1"
          : "border-border group-hover:bg-muted/40",
      )}
    >
      {/* Fixed to the widest icon (the assistant pair) so titles align. */}
      <span className="mt-0.5 flex w-7 shrink-0 items-center">{icon}</span>
      <div className="min-w-0 flex-1">
        <h2 className="text-foreground text-sm font-medium">{title}</h2>
        <p className="text-muted-foreground mt-1 text-sm">{description}</p>
      </div>
    </div>
  </Button>
);

/** Compact Claude and ChatGPT marks for the assistant card's icon slot. */
const AssistantIconPair = () => (
  <span className="flex items-center -space-x-1">
    <AIProviderIcon className="size-4" provider="anthropic" />
    <AIProviderIcon className="size-4" provider="openai" />
  </span>
);

const SetupPanel = ({
  title,
  children,
}: React.PropsWithChildren<{ title: string }>) => (
  <div className="bg-background border-border/40 shadow-floating flex max-h-full w-full max-w-[480px] flex-col gap-4 overflow-y-auto rounded-2xl border p-6">
    <h3 className="text-foreground text-sm font-medium">{title}</h3>
    {children}
  </div>
);

type DocsLinkProps = React.PropsWithChildren<{
  href: string;
  className?: string;
  icon?: typeof ExternalLinkIcon;
}>;

const DocsLink = ({
  href,
  className,
  icon: Icon = ExternalLinkIcon,
  children,
}: DocsLinkProps) => (
  <a
    className={cn(
      "inline-flex min-h-11 items-center gap-1.5 text-sm underline-offset-4 hover:underline",
      className,
    )}
    href={sanitizeHref(href)}
    rel="noreferrer"
    target="_blank"
  >
    <Icon className="size-3.5 shrink-0" />
    {children}
  </a>
);

const AssistantPanel = () => {
  const t = useTranslations();

  return (
    <SetupPanel title={t("onboarding.mcpCardTitle")}>
      {/* The same block as Settings → Connections, so both paths stay one. It
          carries this deployment's own address, so self-hosted readers
          connect to the right stella. */}
      <AssistantSetup variant="inline" />
      <DocsLink
        className="text-muted-foreground text-xs"
        href={publicSiteUrl("cliDocs")}
        icon={TerminalIcon}
      >
        {t("onboarding.cliDocsLink")}
      </DocsLink>
    </SetupPanel>
  );
};

const DesktopSetupPanel = () => {
  const t = useTranslations();
  const platform = useHydrationSafeDesktopPlatform();
  const { connect, state, switchAccount } = useDesktopAccountConnection();
  const shortcut = platform === "mac" ? "⌘ ⇧ V" : "Ctrl + Shift + V";
  const copyShortcut = platform === "mac" ? "⌘ C" : "Ctrl + C";

  return (
    <SetupPanel title={t("settings.account.desktop")}>
      <ClipboardWorkflowPreview
        copyShortcut={copyShortcut}
        shortcut={shortcut}
        title={t("settings.account.desktopClipboardTitle")}
      />
      <p className="text-muted-foreground text-sm leading-relaxed text-pretty">
        {t("settings.account.desktopClipboardDescription")}{" "}
        <kbd
          className="bg-muted text-foreground rounded-md px-1.5 py-0.5 font-mono text-xs"
          dir="ltr"
        >
          {shortcut}
        </kbd>
      </p>
      <DesktopDownloadButtons platform={platform} />
      <Button
        loading={state.status === "connecting" || state.status === "opening"}
        onClick={() => {
          detached(
            connect("explicit"),
            "onboarding-download-step.connect-desktop",
          );
        }}
        type="button"
        variant="outline"
      >
        {t("common.connect")}
      </Button>
      <DesktopConnectionStatus
        onRetry={() => {
          detached(
            connect("explicit"),
            "onboarding-download-step.connect-desktop",
          );
        }}
        onSwitchAccount={switchAccount}
        state={state}
      />
    </SetupPanel>
  );
};

const BrowserExtensionPanel = () => {
  const t = useTranslations();
  const storeUrl = useBrowserExtensionStoreUrl();
  if (storeUrl === null) {
    return panic("The browser card is only offered with a store listing");
  }

  return (
    <SetupPanel title={t("settings.connections.browserExtensionTitle")}>
      <p className="text-muted-foreground text-sm leading-relaxed text-pretty">
        {t("settings.connections.browserExtensionDescription")}
      </p>
      <a
        className={cn(buttonVariants(), "w-full sm:w-fit")}
        href={sanitizeHref(storeUrl)}
        rel="noreferrer"
        target="_blank"
      >
        <ExternalLinkIcon />
        {t("common.addToChrome")}
      </a>
      <p className="text-muted-foreground text-xs">
        {t("settings.connections.browserExtensionConnectHint")}
      </p>
    </SetupPanel>
  );
};
