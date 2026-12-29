// Shared exclusions for the two correspondence projections. Each names the
// columns belonging to the other so either projection adding a field is checked.
export const OTHER_ORGANIZATION_SETTINGS_COLUMNS = [
  "id", // The settings row identity is internal metadata.
  "organizationId", // The active organization scopes this read.
  "savedDesigns", // Presets are listed in Document design.
  "personalApiKeyPolicy", // API-key policy belongs to general settings.
  "localRunMaxApprovalMode", // Local run policy belongs to general settings.
  "localRunNetworkMode", // Local run policy belongs to general settings.
  "localRunNetworkDomains", // Local run policy belongs to general settings.
  "desktopAIActions", // Where AI actions run belongs to general settings.
  "invoiceLanguage", // Invoice language belongs to invoicing settings.
  "sanctionsMonitoringMode", // Sanctions policy belongs to general settings.
  "matterNumberingEnabled", // Matter numbering belongs to general settings.
  "protectAiActivity", // Activity visibility belongs to usage settings.
  "notificationDetailsHidden", // Notification privacy belongs to general settings.
  "matterNumberPattern", // Matter numbering belongs to general settings.
  "matterNumberPadding", // Matter numbering belongs to general settings.
  "timeMinimumUnitMinutes", // Timekeeping belongs to general settings.
  "timeEditWindowDays", // Timekeeping belongs to general settings.
  "timeLockedThroughMonth", // Timekeeping belongs to general settings.
  "timeNarrativeRequired", // Timekeeping belongs to general settings.
  "timeZone", // Timekeeping belongs to general settings.
  "documentStampEnabled", // Document processing belongs to general settings.
  "documentProcessingMode", // Document processing belongs to general settings.
  "practiceJurisdictions", // Jurisdiction preferences belong to general settings.
  "nativeToolOverrides", // Tool policy belongs to general settings.
  "disabledNativeTools", // Tool policy belongs to general settings.
  "aiConfigEncrypted", // Provider credentials must not be projected.
  "aiConfigIv", // Provider encryption metadata must not be projected.
  "translateService", // Tool choices have their own admin projection.
  "searchService",
  "readService",
  "deeplApiKeyEncrypted", // Provider credentials must not be projected.
  "deeplApiKeyIv", // Provider encryption metadata must not be projected.
  "webSearchApiKeyEncrypted", // Provider credentials must not be projected.
  "webSearchApiKeyIv", // Provider encryption metadata must not be projected.
  "urlFetchApiKeyEncrypted", // Provider credentials must not be projected.
  "urlFetchApiKeyIv", // Provider encryption metadata must not be projected.
  "managedAIResidency", // AI policy belongs to general settings.
  "promptCachingEnabled", // AI policy belongs to general settings.
  "verificationDecisionModelEnabled", // AI policy belongs to the AI settings.
  "lawSuggestionsEnabledAt", // AI policy belongs to the AI settings.
  "aiInstructions", // AI policy belongs to general settings.
  "sharepointConnectionEnabled", // Connection policy belongs to general settings.
  "microsoft365CalendarReadEnabled", // Connection policy belongs to SharePoint settings.
  "sharepointFileWriteEnabled", // Connection policy belongs to SharePoint settings.
  "sharepointAccessPolicy", // Connection policy belongs to SharePoint settings.
  "memoryExtractionEnabled", // Memory policy belongs to general settings.
  "templatePacksHidden", // Template preferences belong to general settings.
  "memoryExtractionEnabledAt", // Extraction scheduling is internal state.
  "memoryExtractionScheduledAt", // Extraction scheduling is internal state.
  "aiBillingDraftsMode", // Billing draft policy belongs to billing draft settings.
  "citationStyle", // Citation style belongs to general settings.
  "documentNamePattern", // Document naming belongs to general settings.
  "updatedAt", // Settings bookkeeping is internal metadata.
] as const;
