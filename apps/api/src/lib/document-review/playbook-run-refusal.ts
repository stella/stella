import { panic } from "better-result";

import {
  FILE_PROPERTY_TYPE_IMMUTABLE_CODE,
  PROPERTY_OPTION_IN_USE_CODE,
} from "@stll/api-contract/property-policy";

import type { OpenPlaybookRunResult } from "@/api/lib/document-review/open-playbook-run";

export const PLAYBOOK_RUN_FAILURE_CODE = {
  PROPERTIES_LIMIT: "properties_limit_reached",
  SCOPE_UNRESOLVED: "playbook_scope_unresolved",
  DOCUMENT_TYPE_RENAMED: "playbook_document_type_renamed",
  FILE_PROPERTY_TYPE_IMMUTABLE: FILE_PROPERTY_TYPE_IMMUTABLE_CODE,
  PROPERTY_OPTION_IN_USE: PROPERTY_OPTION_IN_USE_CODE,
} as const;

type PlaybookRunFailure =
  | Extract<OpenPlaybookRunResult, { ok: false }>
  | { ok: false; status: 404; message: string };

export const playbookRunFailureDetails = (failure: PlaybookRunFailure) => {
  if (!("code" in failure)) {
    return { status: failure.status, message: failure.message };
  }
  switch (failure.code) {
    case PLAYBOOK_RUN_FAILURE_CODE.PROPERTIES_LIMIT:
    case PLAYBOOK_RUN_FAILURE_CODE.SCOPE_UNRESOLVED:
    case PLAYBOOK_RUN_FAILURE_CODE.DOCUMENT_TYPE_RENAMED:
    case PLAYBOOK_RUN_FAILURE_CODE.FILE_PROPERTY_TYPE_IMMUTABLE:
    case PLAYBOOK_RUN_FAILURE_CODE.PROPERTY_OPTION_IN_USE:
      return {
        status: failure.status,
        message: failure.message,
        code: failure.code,
        ...("hint" in failure ? { hint: failure.hint } : {}),
        ...("retryable" in failure ? { retryable: failure.retryable } : {}),
        ...("playbookType" in failure
          ? { playbookType: failure.playbookType }
          : {}),
        ...("optionsInUse" in failure
          ? { optionsInUse: failure.optionsInUse }
          : {}),
      };
    default: {
      failure satisfies never;
      return panic("Unhandled playbook refusal", failure);
    }
  }
};
