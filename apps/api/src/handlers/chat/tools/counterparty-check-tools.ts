import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import type { runEntityCheck } from "@stll/business-registries/entity-checks";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { RawModeOnlyChatToolName } from "@/api/handlers/chat/tools/raw-mode-only-tools";
import { toRegistryChatToolError } from "@/api/handlers/chat/tools/registry-adapter/registry-tool-error";
import { toToolInputSchema } from "@/api/handlers/chat/tools/registry-adapter/tool-input-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import { runEntityCheckShared } from "@/api/lib/business-registries/entity-checks";
import type { CounterpartyCheckResult } from "@/api/lib/business-registries/entity-checks";
import type { runSanctionsCheck } from "@/api/lib/business-registries/sanctions-check";
import { POLISH_SANCTIONS_COVERAGE_NOTE } from "@/api/lib/business-registries/sanctions-check-vocabulary";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { isRecord } from "@/api/lib/type-guards";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import {
  agentInputValidationError,
  normalizeObjectInputAtBoundary,
} from "@/api/mcp/input-normalization";
import {
  CHECK_COUNTERPARTY_ARGS_SCHEMA,
  toCounterpartyCheckSubject,
} from "@/api/mcp/matter-tools";
import { boundaryInputSchema } from "@/api/mcp/opaque-cursor-markers";
import { getStaticMcpToolDefinition } from "@/api/mcp/static-tool-definitions";
import {
  validationErrorResult,
  wordToolValidationError,
} from "@/api/mcp/tool-utils";

export const COUNTERPARTY_CHECK_TOOL_NAME =
  "counterparty_check" as const satisfies RawModeOnlyChatToolName;

const MCP_TOOL_NAME = "check_counterparty";

const TOOL_DESCRIPTION =
  "Verify person matches. Absent, incomplete or unavailable results give no clearance. " +
  "Sanctions clears only if all lists are fully screened and clear. " +
  "Send possible matches for human review. Name unchecked lists, cite editions and " +
  "binding status, and flag pending updates. SK tax checks use company IČO. " +
  "A found reliability grade can be unassessed. Sanctions accepts GB CRNs." +
  " For Polish VAT use pl-vat-status with a NIP and optional as_of." +
  ` ${POLISH_SANCTIONS_COVERAGE_NOTE}`;

type CreateCounterpartyCheckToolsArgs = {
  scopedDb: ScopedDb;
  organizationId: SafeId<"organization">;
  runCheck?: typeof runEntityCheck | undefined;
  runSanctions?: typeof runSanctionsCheck | undefined;
};

/**
 * Register the `counterparty_check` chat tool. It takes the check_counterparty
 * MCP tool's input through the same boundary: the MCP tool's declared schema
 * reads the agent's spellings (a country's name, a lower-case code, a null
 * placeholder) and the same parser reads the result, so a call either surface
 * accepts the other accepts too. Name screening is always available to
 * callers with screening access, including those without registry credentials.
 */
export const createCounterpartyCheckTools = ({
  scopedDb,
  organizationId,
  runCheck,
  runSanctions,
}: CreateCounterpartyCheckToolsArgs) => {
  const definition =
    getStaticMcpToolDefinition(MCP_TOOL_NAME) ??
    panic(`${MCP_TOOL_NAME} is missing from the static registry`);
  return {
    [COUNTERPARTY_CHECK_TOOL_NAME]: toolDefinition({
      name: COUNTERPARTY_CHECK_TOOL_NAME,
      description: TOOL_DESCRIPTION,
      inputSchema: toToolInputSchema(definition.inputSchema, { inputRefs: [] }),
    }).server(async (args: unknown): Promise<CounterpartyCheckResult> => {
      const normalized = normalizeObjectInputAtBoundary({
        access: definition.access,
        tool: definition,
        value: isRecord(args) ? args : {},
      });
      if (!normalized.ok) {
        return raiseChatToolError(
          toRegistryChatToolError(
            agentInputValidationError({
              failure: normalized,
              subject: `${COUNTERPARTY_CHECK_TOOL_NAME} arguments`,
            }).error,
          ),
        );
      }
      const parsed = v.safeParse(
        CHECK_COUNTERPARTY_ARGS_SCHEMA,
        normalized.value,
      );
      if (!parsed.success) {
        return raiseChatToolError(
          toRegistryChatToolError(
            wordToolValidationError(
              validationErrorResult(parsed.issues),
              boundaryInputSchema(definition),
            ).error,
          ),
        );
      }
      const { check, subject, as_of } = parsed.output;
      const observer = actionRequestObserver(
        organizationId,
        ACTION_COST_CALL_KIND.registryRequest,
      );
      const result = (
        await Result.gen(async function* () {
          const checked = yield* toCounterpartyCheckSubject(subject);
          return await runEntityCheckShared({
            observer,
            permit: grantThirdPartyOutboundPermit(),
            check,
            subject: checked,
            asOf: as_of,
            runCheck,
            sanctions: {
              scopedDb,
              organizationId,
              runSanctionsCheck: runSanctions,
            },
          });
        })
      ).mapError(
        (error) =>
          new ChatToolError({
            // A rejected subject (a bad IČO checksum, a future birth date) is
            // the model's to correct; a cancelled check may simply be rerun.
            kind: error.status === 400 ? "invalid-input" : "transient",
            message:
              error.hint === undefined
                ? error.message
                : `${error.message}. ${error.hint}`,
          }),
      );
      return Result.isError(result)
        ? raiseChatToolError(result.error)
        : result.value;
    }),
  };
};
