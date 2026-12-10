import { TaggedError } from "better-result";

export class CaseLawPayloadDeniedError extends TaggedError(
  "CaseLawPayloadDeniedError",
)<{
  message: string;
  decisionId: string;
}> {}
