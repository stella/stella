import { useState } from "react";

import { useTranslations } from "use-intl";

import {
  AnthropicLogoIcon,
  BedrockLogoIcon,
  GoogleIcon,
  MicrosoftIcon,
  MistralLogoIcon,
  OpenAILogoIcon,
  OpenRouterLogoIcon,
} from "@stll/ui/brand-icons";
import { Button } from "@stll/ui/button";
import { DottedDetail } from "@stll/ui/dotted-detail";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  CircleIcon,
  MonitorIcon,
  PlusIcon,
} from "@stll/ui/icons";
import { ListItem } from "@stll/ui/list";
import { SettingsRow } from "@stll/ui/settings";

import type { ProviderValue } from "@/components/ai-providers.logic";
import { useProviderLabel } from "@/components/use-provider-label";

import type { ProviderKeyNeed } from "./ai-config-form.logic";

const providers = {
  openai: { mark: OpenAILogoIcon, vendor: null },
  anthropic: { mark: AnthropicLogoIcon, vendor: null },
  google: { mark: GoogleIcon, vendor: null },
  azure_foundry: { mark: MicrosoftIcon, vendor: "Microsoft" },
  openrouter: { mark: OpenRouterLogoIcon, vendor: null },
  mistral: { mark: MistralLogoIcon, vendor: null },
  bedrock: { mark: BedrockLogoIcon, vendor: null },
  openai_compatible: { mark: MonitorIcon, vendor: null },
} satisfies Record<ProviderValue, { mark: unknown; vendor: string | null }>;

export const ProviderMark = ({ provider }: { provider: ProviderValue }) => {
  const Mark = providers[provider].mark;
  return <Mark className="size-5 shrink-0" aria-hidden="true" />;
};

const SourceMark = ({ current }: { current: boolean }) => {
  const common = useTranslations("common");
  return current ? (
    <>
      <CircleDotIcon aria-hidden="true" className="size-5" />
      <span className="sr-only">{common("selected")}</span>
    </>
  ) : (
    <CircleIcon aria-hidden="true" className="text-muted-foreground size-5" />
  );
};

// Selection describes the saved source. Opening the picker cannot switch
// sources, remove a credential or reset the firm's model choices.
export const ProviderSource = ({
  need,
  empty,
}: {
  need: ProviderKeyNeed;
  empty: boolean;
}) => {
  const t = useTranslations();
  const sourceRow = (source: "builtIn" | "ownKeys", label: string) => {
    const current = need === source;
    const detail =
      source === "builtIn"
        ? t("organization.aiConfig.keyNeed.builtIn")
        : t("organization.aiConfig.keyNeed.ownKeys");
    return (
      <SettingsRow
        media={<SourceMark current={current} />}
        title={
          current ? (
            <DottedDetail title={label} detail={detail}>
              {label}
            </DottedDetail>
          ) : (
            label
          )
        }
      />
    );
  };
  return (
    <>
      {need === "builtIn" &&
        sourceRow("builtIn", t("organization.aiConfig.fromStella"))}
      {!empty && sourceRow("ownKeys", t("organization.aiConfig.ownProvider"))}
    </>
  );
};

export const ProviderChoices = ({
  empty,
  need,
  available,
  disabled,
  onChoose,
}: {
  empty: boolean;
  need: ProviderKeyNeed;
  available: ProviderValue[];
  disabled: boolean;
  onChoose: (provider: ProviderValue) => void;
}) => {
  const t = useTranslations("organization.aiConfig");
  const label = useProviderLabel();
  const common = useTranslations("common");
  const [open, setOpen] = useState(false);
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon;
  const ordered = available.toSorted(
    (a, b) =>
      Object.keys(providers).indexOf(a) - Object.keys(providers).indexOf(b),
  );
  return (
    <>
      <ListItem
        className="min-h-14 text-start"
        render={
          <Button
            variant="ghost"
            layout="wrap"
            className="w-full items-center"
            type="button"
            aria-expanded={open}
            disabled={disabled || !ordered.length}
            disabledReason={
              ordered.length ? common("saving") : t("allProvidersAdded")
            }
            onClick={() => setOpen(!open)}
          />
        }
      >
        {empty ? (
          <SourceMark current={need === "ownKeys"} />
        ) : (
          <PlusIcon aria-hidden="true" className="size-5" />
        )}
        <span className="flex min-w-0 flex-col gap-0.5 text-sm font-medium">
          <span>{empty ? t("ownProvider") : t("addProvider")}</span>
          {empty && need === "keyRequired" && (
            <span className="text-muted-foreground text-xs font-normal">
              {t("keyNeed.keyRequired")}
            </span>
          )}
        </span>
        {ordered.length ? (
          <Chevron
            aria-hidden="true"
            className="text-muted-foreground ms-auto size-4 rtl:-scale-x-100"
          />
        ) : (
          <span className="text-muted-foreground ms-auto text-xs">
            {t("allProvidersAdded")}
          </span>
        )}
      </ListItem>
      {open &&
        ordered.map((provider) => (
          <ListItem
            key={provider}
            className="min-h-14 text-start"
            render={
              <Button
                variant="ghost"
                layout="wrap"
                className="w-full items-center"
                type="button"
                disabled={disabled}
                disabledReason={common("saving")}
                onClick={() => {
                  setOpen(false);
                  onChoose(provider);
                }}
              />
            }
          >
            <span className="ms-4 flex min-w-0 items-center gap-3 text-sm font-medium">
              <ProviderMark provider={provider} />
              <bdi>
                {[providers[provider].vendor, label(provider)]
                  .filter(Boolean)
                  .join(" · ")}
              </bdi>
            </span>
            <ChevronRightIcon
              aria-hidden="true"
              className="text-muted-foreground ms-auto size-4 rtl:-scale-x-100"
            />
          </ListItem>
        ))}
    </>
  );
};
