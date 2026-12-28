import { panic, Result } from "better-result";

import { CHAT_TURN_ON_COMPUTER } from "@stll/api-contract/organization-ai-availability";
import type {
  ComputerAIAvailability,
  OrganizationAIAvailability,
} from "@stll/api-contract/organization-ai-availability";
import { OWNED_COMPLETION_KINDS } from "@stll/api-contract/owned-completion-kinds";

import type { SafeDb } from "@/api/db/safe-db-types";
import { updateAIConfigConfig } from "@/api/handlers/organization-settings/update-ai-config";
import {
  type LawMember,
  readLawRun,
} from "@/api/lib/agent-skills/law-member-computers";
import type { OrgSettingsForAuth } from "@/api/lib/ai-config-loader";
import {
  ORG_AI_CONFIG_STATUS,
  type OrgAIConfigStatus,
} from "@/api/lib/ai-config-loader-core";
import { readComputerAvailability } from "@/api/lib/ai-execution/computer-availability";
import {
  ACCOUNT_ACCESS,
  checkHandlerConfigurationAdmission,
  createSafeRootHandler,
} from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import {
  hasTanStackInstanceProvider,
  isDeferredServiceTierAvailableForTask,
  mockAnswersForOrganization,
} from "@/api/lib/tanstack-ai-models";

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Report whether AI is usable in this organization: whether the " +
    "deployment provides a model, whether the organization has configured " +
    "its own provider, whether either of those makes AI available at all, " +
    "whether the reduced-cost deferred service tier can be used, and " +
    "whether a local development stack answers with canned replies " +
    "instead of a model, why AI is unavailable, and whether this principal " +
    "may configure the organization's provider. Also report whether the " +
    "member's own computer is ready to run AI actions, or why not, and which " +
    "kinds of action it runs, and whether it writes suggested wording for a " +
    "skill whose cited provision changed now (lawSuggestionRun, left out " +
    "where none can begin). Any member may read it.",
  // Any org member needs to know whether AI is usable and whether they
  // may configure it; the answer carries no secret, so it needs no admin scope.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "anonymization_admin",
    consumesServices: false,
  },
  access: "read",
} satisfies HandlerConfig;

type UnavailableReasonOptions = {
  available: boolean;
  instanceProvisioned: boolean;
  orgConfigured: boolean;
  orgAIConfigStatus: OrgAIConfigStatus;
};

const resolveUnavailableReason = ({
  available,
  instanceProvisioned,
  orgConfigured,
  orgAIConfigStatus,
}: UnavailableReasonOptions) => {
  if (available) {
    return null;
  }
  switch (orgAIConfigStatus) {
    case ORG_AI_CONFIG_STATUS.ok:
      if (!instanceProvisioned && !orgConfigured) {
        return "provider_not_configured" as const;
      }
      return panic("Unavailable AI has no unavailable reason");
    case ORG_AI_CONFIG_STATUS.ownKeyRequired:
      return ORG_AI_CONFIG_STATUS.ownKeyRequired;
    case ORG_AI_CONFIG_STATUS.memberAssignmentRequired:
      return ORG_AI_CONFIG_STATUS.memberAssignmentRequired;
    case ORG_AI_CONFIG_STATUS.unreadable:
      return ORG_AI_CONFIG_STATUS.unreadable;
    default:
      orgAIConfigStatus satisfies never;
      return panic(`Unhandled AI config status: ${String(orgAIConfigStatus)}`);
  }
};

type ReadOwnLawRunOptions = {
  computer: ComputerAIAvailability;
  lawSuggestions: OrgSettingsForAuth["lawSuggestions"];
  member: LawMember;
  safeDb: SafeDb;
};

/**
 * Whether the caller's computer writes a law suggestion now. Every signed-in
 * page asks, so it is read only where one can run: the organization has them
 * on, and both switches let the computer work.
 */
const readOwnLawRun = async ({
  computer,
  lawSuggestions,
  member,
  safeDb,
}: ReadOwnLawRunOptions) => {
  if (
    lawSuggestions !== "on" ||
    CHAT_TURN_ON_COMPUTER[computer.status] !== "taken"
  ) {
    return "none_can_begin" as const;
  }
  const run = await safeDb(
    async (tx) => await readLawRun(tx, member, new Date()),
  );
  return Result.isOk(run) ? run.value : ("unreadable" as const);
};

export const createReadAIAvailability = (
  readComputer: typeof readComputerAvailability = readComputerAvailability,
) =>
  createSafeRootHandler(
    config,
    // oxlint-disable-next-line require-yield -- safe handlers must remain async generators for Result.gen error capture.
    async function* ({
      featureAccessSnapshot,
      getOrgAISettings,
      memberRole,
      safeDb,
      session,
      user,
    }) {
      const {
        desktopAIActions,
        lawSuggestions,
        orgAIConfig,
        orgAIConfigStatus,
      } = await getOrgAISettings();
      const member = {
        userId: user.id,
        organizationId: session.activeOrganizationId,
      };
      const computer = await readComputer({
        safeDb,
        owner: member,
        orgAIConfigStatus,
        requestFacts: { desktopAIActions, featureAccessSnapshot },
      });
      const lawRun = await readOwnLawRun({
        computer,
        lawSuggestions,
        member,
        safeDb,
      });
      const instanceProvisioned = hasTanStackInstanceProvider();
      const orgConfigured = orgAIConfig !== null;
      const available =
        orgAIConfigStatus === ORG_AI_CONFIG_STATUS.ok &&
        (instanceProvisioned || orgConfigured);
      // Typed as the contract: clients hold its shape, not today's list of kinds.
      return Result.ok<OrganizationAIAvailability>({
        instanceProvisioned,
        orgConfigured,
        // The same status every AI call site refuses on: an org barred from the
        // instance provider, a member without a seat, or an unreadable stored
        // config gets no model, so the client must ask instead of offering one.
        available,
        unavailableReason: resolveUnavailableReason({
          available,
          instanceProvisioned,
          orgConfigured,
          orgAIConfigStatus,
        }),
        providerConfiguration: checkHandlerConfigurationAdmission({
          principal: { memberRole, readEmail: () => user.email },
          config: updateAIConfigConfig,
        }),
        deferredServiceTierAvailable: isDeferredServiceTierAvailableForTask(
          "pdf",
          orgAIConfig,
        ),
        // Always false outside local development and tests: deployed runtimes
        // refuse USE_MOCK_AI at boot.
        mockAnswers: mockAnswersForOrganization(orgAIConfig),
        computer,
        computerActionKinds: OWNED_COMPLETION_KINDS,
        // Left out where none can begin, and where it could not be read: the
        // rest of the answer stands without it.
        ...(lawRun === "running" || lawRun === "idle"
          ? { lawSuggestionRun: lawRun }
          : {}),
      });
    },
  );

export default createReadAIAvailability();
