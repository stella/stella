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
import { OrganizationInstructionsCardPending } from "./organization-instructions-card.pending";
import { OtherServicesSectionPending } from "./other-services-section.pending";

/*
 * The AI provider settings (`AIConfigForm`), beside its pending phase: the
 * providers, the other services' keys, the organization's instructions, how
 * AI works, then document verification. Providers, keys and the rows of "How
 * AI works" wait for the page's one save; the instructions have their own,
 * and verification saves at once, so each of those is a section of its own.
 * The live form fills the slots; the pending phase draws what every
 * organization manager sees, and leaves out what depends on a feature, which
 * joins once read.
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
  /** What the form mounts beside its sections (save bar, leave guard). */
  children?: ReactNode;
};

/** The AI provider settings in both phases. */
export const AIConfigFormLayout = ({
  children,
  documentProcessing,
  instructions,
  memoryExtraction,
  promptCaching,
  providers,
  services,
  verification,
}: AIConfigFormLayoutProps) => (
  <>
    {providers}
    {services}
    {instructions}
    <SettingsSectionPending title="settings.organization.aiPage.behaviour">
      {promptCaching}
      {documentProcessing}
      {memoryExtraction}
    </SettingsSectionPending>
    {verification}
    {children}
  </>
);

/**
 * The AI provider settings while the configuration is read. Memory
 * extraction is drawn where the organization settings the cache already holds
 * admit it, as the loaded form shows it; on a cold load, with nothing cached,
 * it joins once read, as document verification always does.
 */
export const AIConfigCardPending = () => {
  const queryClient = usePendingCache();
  const hasMemory =
    queryClient !== null && cachedCallerFeatureEnabled(queryClient, "aiMemory");
  return (
    <AIConfigFormLayout
      documentProcessing={<AIToggleCardPending {...DOCUMENT_PROCESSING_CARD} />}
      instructions={<OrganizationInstructionsCardPending />}
      memoryExtraction={
        hasMemory ? (
          <AIToggleCardPending {...MEMORY_EXTRACTION_CARD} />
        ) : undefined
      }
      promptCaching={<AIToggleCardPending {...PROMPT_CACHING_CARD} />}
      providers={<AIProviderRowsPending />}
      services={<OtherServicesSectionPending />}
    />
  );
};
