import { panic } from "better-result";

import { parseTimeZoneId } from "@stll/time";

import type { OrganizationSettings } from "@/queries/organization-settings";

const UTC = parseTimeZoneId("UTC") ?? panic("UTC fixture must exist");

/** An organization's settings with the citation check granted, or not. */
export const citationCheckSettings = (status: "enabled" | "hidden") =>
  ({
    declaredFeatureIds: ["citation-check"],
    capabilities: { "citation-check": { status } },
    deploymentFeatures: { legalLists: false, invoiceLinks: false },
    documentProcessingMode: "off",
    matterNumberPattern: "{year}/{number}",
    documentNamePattern: null,
    citationStyle: null,
    myCitationStyle: null,
    matterNumberPadding: 3,
    matterNumberingEnabled: false,
    protectAiActivity: false,
    notificationDetailsHidden: false,
    practiceJurisdictions: [],
    promptCachingEnabled: true,
    aiInstructions: "",
    aiInstructionsMaxLength: 3000,
    managedAIResidency: "eu",
    memoryExtractionEnabled: false,
    localRunMaxApprovalMode: "full_auto",
    localRunNetwork: { mode: "open" },
    desktopAIActions: "preferred",
    timeMinimumUnitMinutes: 1,
    timeEditWindowDays: 30,
    timeLockedThroughMonth: null,
    timeNarrativeRequired: false,
    timeZone: UTC,
    primaryJurisdictionTimeZone: UTC,
    timeZoneSource: "organization",
  }) satisfies OrganizationSettings;
