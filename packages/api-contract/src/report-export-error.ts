import {
  AI_FAILURE_CODES,
  type AIFailureCode,
  isAIFailureCode,
} from "./ai-errors";
import {
  CHAT_LOCAL_RUN_REFUSAL,
  type ChatLocalRunRefusal,
  MEMBER_ACCESS_LOST_CODE,
  MEMBER_AI_REFUSAL_CODE,
} from "./refusal-constants";

/**
 * Why nothing wrote a failed export's AI texts, as the export keeps it. Every
 * client names each one in the member's language.
 */
export type ReportExportErrorCode =
  | AIFailureCode
  | ChatLocalRunRefusal
  | (typeof MEMBER_ACCESS_LOST_CODE)[keyof typeof MEMBER_ACCESS_LOST_CODE]
  | (typeof MEMBER_AI_REFUSAL_CODE)[keyof typeof MEMBER_AI_REFUSAL_CODE];

const OTHER_REPORT_EXPORT_ERROR_CODES: ReadonlySet<string> = new Set([
  ...Object.values(CHAT_LOCAL_RUN_REFUSAL),
  ...Object.values(MEMBER_ACCESS_LOST_CODE),
  ...Object.values(MEMBER_AI_REFUSAL_CODE),
]);

export const isReportExportErrorCode = (
  code: string,
): code is ReportExportErrorCode =>
  isAIFailureCode(code) || OTHER_REPORT_EXPORT_ERROR_CODES.has(code);

/**
 * What work that began on a computer says once AI was switched off there. The
 * web's English catalogue says the same by code.
 */
export const SWITCHED_OFF_ON_COMPUTER = {
  [AI_FAILURE_CODES.local_runner_turned_off]:
    "“Agents on your computer” was turned off, so the agent stopped. Turn it " +
    "on in Settings, then try again.",
  [CHAT_LOCAL_RUN_REFUSAL.organizationOff]:
    "Your organization does not allow AI to run on members' computers.",
} as const;
