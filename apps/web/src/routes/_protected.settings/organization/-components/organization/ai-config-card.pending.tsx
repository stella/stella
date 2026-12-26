import type { ReactNode } from "react";

import { usePendingCache } from "@/components/pending-cache";
import { cachedCallerFeatureEnabled } from "@/lib/organization/cached-permissions.logic";
import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";

import { AIProviderRowsPending } from "./ai-provider-rows.pending";
import {
  AIToggleCardPending,
  DOCUMENT_PROCESSING_CARD,
  MEMORY_EXTRACTION_CARD,
  PROMPT_CACHING_CARD,
} from "./ai-toggle-card.pending";
import {
  AvailableSettingCardPending,
  LAW_SUGGESTIONS_COPY,
  VERIFICATION_DECISION_MODEL_COPY,
} from "./available-setting-card.pending";
import { OrganizationInstructionsCardPending } from "./organization-instructions-card.pending";
import { OtherServicesSectionPending } from "./other-services-section.pending";
import { DesktopAIActionsPending } from "./where-ai-runs-rows.pending";

/*
 * The AI provider settings (`AIConfigForm`), beside its pending phase: the
 * providers, the other services' keys, the organization's instructions, how
 * AI works, then document verification. Providers, keys and the first rows of
 * "How AI works" wait for the page's one save; the instructions have their
 * own, and law suggestions, where AI runs and verification save at once. The
 * live form fills the slots; the pending phase draws what every organization
 * manager sees, and leaves out what depends on a feature, which joins once
 * read.
 */

type AIConfigFormLayoutProps = {
  /** The providers (or the unreadable configuration's recovery). */
  providers: ReactNode;
  services: ReactNode;
  instructions: ReactNode;
  promptCaching: ReactNode;
  documentProcessing: ReactNode;
  /** Shown where the organization has AI memory. */
  memoryExtraction?: ReactNode;
  /** Shown where the organization has a decision model to verify with. */
  verification?: ReactNode;
  lawSuggestions: ReactNode;
  /** Where AI runs, unless the page shows it beside the hidden form. */
  whereAIRuns?: ReactNode;
  /** What the form mounts beside its sections (save bar, leave guard). */
  children?: ReactNode;
};

/** What AI does by itself, and where. A member who may not set up providers
 *  gets it with the rows of where AI runs alone. */
export const HowAIWorksSection = ({ children }: { children: ReactNode }) => (
  <SettingsSectionPending title="settings.organization.aiPage.behaviour">
    {children}
  </SettingsSectionPending>
);

/** The AI provider settings in both phases. */
export const AIConfigFormLayout = ({
  children,
  documentProcessing,
  instructions,
  lawSuggestions,
  memoryExtraction,
  promptCaching,
  providers,
  services,
  verification,
  whereAIRuns,
}: AIConfigFormLayoutProps) => (
  <>
    {providers}
    {services}
    {instructions}
    <HowAIWorksSection>
      {promptCaching}
      {documentProcessing}
      {memoryExtraction}
      {lawSuggestions}
      {whereAIRuns}
    </HowAIWorksSection>
    {verification}
    {children}
  </>
);

/**
 * The AI provider settings while the configuration is read. Memory
 * extraction and document verification are drawn where the organization
 * settings the cache already holds admit them; on a cold load, with nothing
 * cached, they join once read.
 */
export const AIConfigCardPending = () => {
  const queryClient = usePendingCache();
  const admits = (feature: "aiMemory" | "verification") =>
    queryClient !== null && cachedCallerFeatureEnabled(queryClient, feature);
  return (
    <AIConfigFormLayout
      documentProcessing={<AIToggleCardPending {...DOCUMENT_PROCESSING_CARD} />}
      instructions={<OrganizationInstructionsCardPending />}
      lawSuggestions={<AvailableSettingCardPending {...LAW_SUGGESTIONS_COPY} />}
      memoryExtraction={
        admits("aiMemory") ? (
          <AIToggleCardPending {...MEMORY_EXTRACTION_CARD} />
        ) : undefined
      }
      promptCaching={<AIToggleCardPending {...PROMPT_CACHING_CARD} />}
      providers={<AIProviderRowsPending />}
      services={<OtherServicesSectionPending />}
      verification={
        admits("verification") ? (
          <AvailableSettingCardPending {...VERIFICATION_DECISION_MODEL_COPY} />
        ) : undefined
      }
      whereAIRuns={<DesktopAIActionsPending />}
    />
  );
};
