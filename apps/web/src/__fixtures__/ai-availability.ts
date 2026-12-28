import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";

// Complete availability responses share the contract checked by the API, so a
// field added to the endpoint fails every test fixture at compile time instead
// of reaching the gate as `undefined`.

export const aiAvailableResponse = (): OrganizationAIAvailability => ({
  available: true,
  instanceProvisioned: true,
  orgConfigured: false,
  unavailableReason: null,
  providerConfiguration: "allowed",
  deferredServiceTierAvailable: false,
  mockAnswers: false,
  computer: { status: "none" },
  computerActionKinds: OWNED_COMPLETION_KINDS,
});

type AIUnavailableResponseOptions = Partial<
  Pick<
    OrganizationAIAvailability,
    "providerConfiguration" | "deferredServiceTierAvailable" | "computer"
  >
> & {
  unavailableReason?: NonNullable<
    OrganizationAIAvailability["unavailableReason"]
  >;
};

export const aiUnavailableResponse = ({
  providerConfiguration = "allowed",
  unavailableReason = "provider_not_configured",
  deferredServiceTierAvailable = false,
  computer = { status: "none" },
}: AIUnavailableResponseOptions = {}): OrganizationAIAvailability => ({
  available: false,
  instanceProvisioned: false,
  orgConfigured: false,
  unavailableReason,
  providerConfiguration,
  deferredServiceTierAvailable,
  mockAnswers: false,
  computer,
  computerActionKinds: OWNED_COMPLETION_KINDS,
});
