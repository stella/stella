import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { SettingsSection } from "@stll/ui/settings";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { cachedCallerFeatureEnabled } from "@/lib/organization/cached-permissions.logic";
import { SettingsPageHeaderPending } from "@/routes/_protected.settings/-components/settings-page-header.pending";

import {
  DeepLKeyCardPending,
  WebSearchKeysCardPending,
} from "./ai-key-card.pending";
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

/*
 * The AI provider settings (`AIConfigForm`), beside its pending phase: the
 * heading with its save action, the providers, what follows from them (the
 * role models, the save's feedback, the verification model, law
 * suggestions), the organization's instructions, the on/off settings as rows
 * of one section, then the DeepL and web search keys, each set apart by a rule. The live
 * form fills the slots; the pending phase draws what every organization
 * manager sees, and leaves out what depends on the stored providers or on a
 * feature (the role models, the verification model, memory extraction),
 * which joins once read.
 */

type AIConfigFormLayoutProps = {
  /** The heading's save button, or its face. */
  saveAction: ReactNode;
  /** The providers group (or the unreadable configuration's recovery). */
  providers: ReactNode;
  /** What follows from the providers: role models, feedback, their switches. */
  details?: ReactNode;
  instructions: ReactNode;
  promptCaching: ReactNode;
  documentProcessing: ReactNode;
  /** Shown where the organization has AI memory. */
  memoryExtraction?: ReactNode;
  deepl: ReactNode;
  webSearch: ReactNode;
  /** What the form mounts beside its sections (the leave guard). */
  children?: ReactNode;
};

/** The AI provider settings in both phases. */
export const AIConfigFormLayout = ({
  children,
  deepl,
  details,
  documentProcessing,
  instructions,
  memoryExtraction,
  promptCaching,
  providers,
  saveAction,
  webSearch,
}: AIConfigFormLayoutProps) => (
  <div className="flex flex-col gap-4">
    <SettingsPageHeaderPending
      action={saveAction}
      description="settings.organization.aiDescription"
      title="settings.organization.ai"
    />
    {providers}
    {details}
    {instructions}
    <SettingsSection>
      {promptCaching}
      {documentProcessing}
      {memoryExtraction}
    </SettingsSection>
    <div className="my-8 border-t" />
    {deepl}
    <div className="my-8 border-t" />
    {webSearch}
    {children}
  </div>
);

/**
 * The AI provider settings while the configuration is read. A feature's card
 * (the verification verdicts, memory extraction) is drawn where the
 * organization settings the cache already holds admit it, as the loaded form
 * shows it; on a cold load, with nothing cached, it joins once read.
 */
export const AIConfigCardPending = () => {
  const queryClient = usePendingCache();
  const admits = (feature: "verification" | "aiMemory") =>
    queryClient !== null && cachedCallerFeatureEnabled(queryClient, feature);
  return (
    <AIConfigFormLayout
      deepl={<DeepLKeyCardPending />}
      details={
        <>
          {admits("verification") && (
            <AvailableSettingCardPending
              {...VERIFICATION_DECISION_MODEL_COPY}
            />
          )}
          <AvailableSettingCardPending {...LAW_SUGGESTIONS_COPY} />
        </>
      }
      documentProcessing={<AIToggleCardPending {...DOCUMENT_PROCESSING_CARD} />}
      instructions={<OrganizationInstructionsCardPending />}
      memoryExtraction={
        admits("aiMemory") ? (
          <AIToggleCardPending {...MEMORY_EXTRACTION_CARD} />
        ) : undefined
      }
      promptCaching={<AIToggleCardPending {...PROMPT_CACHING_CARD} />}
      providers={<AIProviderRowsPending />}
      saveAction={
        <ButtonFace size="sm" variant="default">
          <PendingText barClassName="w-20" id="common.saveChanges" />
        </ButtonFace>
      }
      webSearch={<WebSearchKeysCardPending />}
    />
  );
};
