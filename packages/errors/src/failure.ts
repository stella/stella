// parser-output-unchanged: [uk-fcl] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [us-courtlistener] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [cz-ns] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [cz-uohs] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [pl-courts] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [pl-sn] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [pl-kio] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [pl-tk] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [pl-ncourt] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [eu-ecj] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [pl-kis] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: [pl-uokik] limiter/admission failure grades only classify telemetry; parsed values and rejection decisions are unchanged.
// parser-output-unchanged: failure grading and guarded telemetry fingerprint reads preserve parsed values and rejection decisions.
// parser-output-unchanged: one unused failure grade is removed; no parser reads it.
// Failure vocabulary and classification, shared by every runtime that throws
// or observes a failure.

import { Result } from "better-result";
//
// A failure is observed with a finite `reason`; its grade is a function of
// that reason, read from one policy map, so a credentials rejection can never
// be recorded as a cancellation and free text can never reach the grade.

export const FAILURE_GRADES = [
  "anticipated",
  "transient",
  "client",
  "defect",
] as const;

export type FailureGrade = (typeof FAILURE_GRADES)[number];

export const FAILURE_REASON_GRADE = {
  public_read_timeout: "transient",
  limiter_store_unavailable: "transient",
  organization_state_unreadable: "transient",
  admission_lease_lost: "transient",
  admission_configuration_incomplete: "defect",
  upstream_unavailable: "transient",
  work_capacity_unavailable: "transient",
  work_deadline_exceeded: "transient",
  provider_unavailable: "transient",
  // The provider's stream stopped before its answer finished: a dropped
  // connection or a provider-side cut, not a fault of this service.
  provider_stream_incomplete: "transient",
  // parser-output-unchanged: model output and deadline reasons grade observed failures only; no parser reads them.
  // The model's answer ended before it was whole: it hit its output budget, or
  // the structured output it produced was cut off and does not parse. A fresh
  // run usually answers in full.
  model_output_incomplete: "transient",
  // A run the caller bounded with a deadline outlived it: the provider was
  // too slow for the caller's budget, not a fault of this service.
  model_deadline_exceeded: "transient",
  quota_exhausted: "transient",
  pg_connection_lifecycle: "transient",
  // 40001: the designed outcome of a serializable or repeatable-read
  // transaction; the retry is the caller's.
  pg_serialization_failure: "transient",
  // Only through a boundary declaration: the owner that set the budget knows
  // the lock or statement timeout is expected.
  pg_lock_timeout_budgeted: "transient",
  pg_statement_budget_exhausted: "transient",
  // parser-output-unchanged: a failure grade for budgeted request timeouts; no parser reads it.
  // Only through a bounded request step: the request answered without the
  // step, inside a sub-budget of its own latency budget. The counterpart of
  // `timeout_unbounded`, a wait nobody bounded against the caller's budget.
  timeout_budgeted: "transient",
  redis_connection: "transient",
  redis_poll_blip: "transient",
  // parser-output-unchanged: Valkey reply grades classify telemetry only; no parser reads them.
  // Valkey answered LOADING: it is reading its dataset into memory after a
  // restart or a host replacement and refuses commands until it is done. The
  // same command succeeds once it has finished.
  redis_loading: "transient",
  network_reset: "transient",
  network_timeout: "transient",
  dns_unavailable: "transient",
  // Only through a declaration at a fetch boundary with a validated
  // destination; a refused connection alone cannot tell an outage from a
  // wrong address.
  upstream_connection_refused: "transient",
  // parser-output-unchanged: a failure grade for refused projection writes; no parser reads it.
  // A process of an older release met a search-index generation that a newer
  // release registered and refused to write without it. A process of the
  // newer release takes the same write.
  corpus_generation_unknown: "transient",
  // parser-output-unchanged: grades failed turns of corpus object removals only; no parser reads it.
  // One turn at finishing the removal of a corpus object failed. The address
  // stays held and is tried again; a removal that keeps failing is reported
  // by the age of its hold.
  corpus_removal_unfinished: "transient",
  // parser-output-unchanged: a read-side grade for stored rows; no parser reads it.
  // A stored document AST the reader served without loss but not as written
  // (a role, inline kind or block type it does not declare kept in a neutral
  // shape, a repeated identity re-keyed), or one ingestion stored without
  // structure. The row's data needs a reparse; no code is at fault.
  stored_ast_degraded: "anticipated",
  // parser-output-unchanged: a refusal grade for writes during a schema change; no parser reads it.
  // A write met a database rule that this release replaces and whose online
  // migration has not removed yet. The same write succeeds once it has.
  schema_change_pending: "anticipated",
  generation_cancelled: "anticipated",
  work_cancelled: "anticipated",
  publisher_resource_limit: "anticipated",
  // parser-output-unchanged: grades a listing member the adapter cannot ingest; no parser reads it.
  // The publisher answered and listed a row that cannot be ingested as
  // stated: nothing failed to arrive, so it is not an outage.
  publisher_record_unusable: "anticipated",
  chat_loop_detected: "anticipated",
  chat_empty_completion: "anticipated",
  // parser-output-unchanged: visual preview reasons grade observed failures only; no parser reads them.
  visual_preview_input_invalid: "anticipated",
  visual_preview_not_configured: "anticipated",
  // parser-output-unchanged: grades a deployment without hosted usage management; no parser reads it.
  hosted_usage_not_configured: "anticipated",
  provider_billing: "anticipated",
  provider_credentials_rejected: "anticipated",
  publisher_refused: "anticipated",
  model_unavailable: "anticipated",
  // A complete structured answer that does not match the requested schema:
  // the model's choice, which this service rejects rather than stores.
  model_output_invalid: "anticipated",
  // The provider filtered the model's answer under its content policy: its
  // decision about the content, not a fault of this service.
  // parser-output-unchanged: a failure grade for moderated model output; no parser output depends on it.
  model_output_moderated: "anticipated",
  // The provider refused the request itself under its content policy, before
  // the model answered.
  // parser-output-unchanged: a failure grade for a blocked model request; no parser output depends on it.
  provider_prompt_blocked: "anticipated",
  credentials_token_unreadable: "anticipated",
  client_disconnected: "anticipated",
  optional_file_absent: "anticipated",
  // parser-output-unchanged: research retrieval reasons grade observed failures only; no parser reads them.
  research_index_not_ready: "anticipated",
  // parser-output-unchanged: a refusal grade for OCR requests no worker would run; no parser reads it.
  document_ocr_unconfigured: "anticipated",
  // parser-output-unchanged: a refusal grade for files the preview renderer cannot decode or bound; no parser reads it.
  file_preview_unrenderable: "anticipated",
  // parser-output-unchanged: sanctions reasons classify telemetry only; no parser reads them.
  sanctions_matcher_deadline: "anticipated",
  sanctions_matcher_saturated: "anticipated",
  sanctions_matcher_closed: "anticipated",
  sanctions_screening_work_limit: "anticipated",
  request_invalid: "client",
  access_denied: "client",
  usage_limited: "client",
  not_found: "client",
  conflict: "client",
  rate_limited: "client",
  precondition_required: "client",
  request_validation: "client",
  route_not_found: "client",
  request_malformed: "client",
  method_not_allowed: "client",
  unclassified: "defect",
  tagged_failure: "defect",
  // parser-output-unchanged: provider request rejections grade observed failures only; no parser reads them.
  // A provider answered 400 to a request this service built and nothing more
  // specific named it: the request broke the provider's contract, which is
  // this service's bug, never the user's.
  provider_request_rejected: "defect",
  research_passage_target_failed: "defect",
  sanctions_screening_failed: "defect",
  research_passage_search_failed: "defect",
  unobserved_5xx: "defect",
  rls_denied: "defect",
  response_invalid: "defect",
  // parser-output-unchanged: new outbound-action failure codes that no parser emits
  outbound_action_storage_failed: "defect",
  outbound_action_preview_unreadable: "defect",
  // parser-output-unchanged: invoice renderer rejection causes grade telemetry only.
  // The Typst session rejected the render for a cause of its own: the render
  // outlived its time limit, grew past its memory limit, or the worker exited.
  invoice_renderer_timeout: "defect",
  invoice_renderer_memory: "defect",
  invoice_renderer_crashed: "defect",
  // parser-output-unchanged: invoice-link read and delivery grades classify telemetry only.
  invoice_link_read_failed: "defect",
  invoice_email_unconfigured: "anticipated",
  invoice_links_disabled: "anticipated",
  // parser-output-unchanged: the email unsubscribe write grade classifies telemetry only.
  email_unsubscribe_write_failed: "defect",
  // parser-output-unchanged: the notification preference write grade classifies telemetry only.
  notification_preference_write_failed: "defect",
  // parser-output-unchanged: the blind test queue grade classifies telemetry only.
  skill_blind_test_enqueue_failed: "defect",
  visual_preview_unavailable: "defect",
  visual_preview_timeout: "defect",
  visual_preview_response_invalid: "defect",
  // 40P01 reaches a sink only after the transaction retry gave up, so what is
  // left is a lock-order signal rather than contention.
  pg_deadlock: "defect",
  pg_lock_unavailable: "defect",
  pg_query_canceled: "defect",
  pg_auth_failed: "defect",
  // Valkey refused the command for the connection's ACL user (NOPERM) or
  // refused the user itself (NOAUTH, WRONGPASS). No retry clears it: the
  // grant or the credential has to change.
  redis_access_denied: "defect",
  // parser-output-unchanged: stored-object refusals grade telemetry only; no parser reads them.
  // The object store refused a tenant object to its session, or cannot tell
  // it from an absent one. No retry clears it: a grant or the key has to change.
  storage_access_denied: "defect",
  // The object store holds nothing under a key a live row names.
  storage_object_missing: "defect",
  // 22007, 22008, 22P02: Postgres could not read a value as its column type.
  // A value that fails there passed input validation, so the gap is a defect.
  pg_invalid_input: "defect",
  connection_refused: "defect",
  socket_open_failed: "defect",
  timeout_unbounded: "defect",
  invalid_declaration: "defect",
} as const satisfies Record<string, FailureGrade>;

export type FailureReason = keyof typeof FAILURE_REASON_GRADE;

/**
 * Reasons an administrator has to act on. Named once so routing them to an
 * admin keys on this list rather than on call sites. `anticipated` does not
 * mean "needs no attention": these keep their existing admin-facing answers.
 */
export const MISCONFIGURATION_REASONS = [
  "provider_billing",
  "provider_credentials_rejected",
  "model_unavailable",
  "credentials_token_unreadable",
  "pg_auth_failed",
] as const satisfies readonly FailureReason[];

export const isFailureReason = (value: unknown): value is FailureReason =>
  typeof value === "string" && Object.hasOwn(FAILURE_REASON_GRADE, value);

export const failureGradeOf = (reason: FailureReason): FailureGrade =>
  FAILURE_REASON_GRADE[reason];

// --- Classification brand ---------------------------------------------------
//
// Provenance, not a field. Only the two functions below can attach a
// classification, and both keep it in module-private weak maps: no string
// property on a foreign error is ever read as one, and JSON cannot create a
// map entry, so an SDK that copies remote fields onto an Error cannot spoof
// it.

const INVALID_DECLARATION = "invalid_declaration" satisfies FailureReason;

// Deep enough for any real class hierarchy; bounded because a Proxy can
// answer `getPrototypeOf` with an endless chain.
const MAX_PROTOTYPE_DEPTH = 16;

type ClassDeclaration = (instance: object) => FailureReason;

const instanceReasons = new WeakMap<object, FailureReason>();
const classDeclarations = new WeakMap<object, ClassDeclaration>();

const validReason = (reason: unknown): FailureReason =>
  isFailureReason(reason) ? reason : INVALID_DECLARATION;

/**
 * Classify one error instance. For a boundary that has already decided what
 * a failure is, such as the AI error mapper naming a provider rejection before
 * it wraps it. Returns the error so the call can sit inside a constructor
 * expression.
 */
export const classifyFailure = <TError extends object>(
  error: TError,
  reason: FailureReason,
): TError => {
  instanceReasons.set(error, validReason(reason));
  return error;
};

type ErrorClass<TInstance extends object> = abstract new (
  ...args: never
) => TInstance;

/**
 * Classify every instance of a class, statically or from the instance. Matched
 * by prototype identity, so a subclass inherits the declaration and a foreign
 * class with the same name does not.
 */
export const declareFailureClass = <TInstance extends object>(
  errorClass: ErrorClass<TInstance>,
  declaration: FailureReason | ((instance: TInstance) => FailureReason),
): void => {
  const prototype: unknown = errorClass.prototype;
  if (typeof prototype !== "object" || prototype === null) {
    return;
  }
  if (typeof declaration !== "function") {
    const reason = validReason(declaration);
    classDeclarations.set(prototype, () => reason);
    return;
  }
  classDeclarations.set(prototype, (instance) =>
    instance instanceof errorClass
      ? validReason(declaration(instance))
      : INVALID_DECLARATION,
  );
};

export type FailureBrand = {
  readonly reason: FailureReason;
  readonly source: "class" | "instance";
};

const prototypeOf = (value: object): unknown =>
  Result.try((): unknown => Object.getPrototypeOf(value)).unwrapOr(undefined);

const prototypeChain = (value: object): object[] => {
  const chain: object[] = [];
  let prototype = prototypeOf(value);
  while (
    typeof prototype === "object" &&
    prototype !== null &&
    chain.length < MAX_PROTOTYPE_DEPTH
  ) {
    chain.push(prototype);
    prototype = prototypeOf(prototype);
  }
  return chain;
};

const resolveDeclaration = (
  declaration: ClassDeclaration,
  instance: object,
): FailureReason =>
  Result.try(() => declaration(instance)).unwrapOr(INVALID_DECLARATION);

/**
 * The classification attached to `value`, if any. Never throws: a revoked
 * Proxy or a throwing declaration reads as no brand or as
 * `invalid_declaration`, never as an exception at a failure sink.
 *
 * A reader that has already walked the prototype chain passes it, so a Proxy
 * whose `getPrototypeOf` answers differently on each call is read once.
 */
type ReadFailureBrandOptions = {
  prototypes?: readonly object[];
  read?: (value: object, key: string) => unknown;
};

export const readFailureBrand = (
  value: unknown,
  { prototypes, read }: ReadFailureBrandOptions = {},
): FailureBrand | undefined => {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const own = instanceReasons.get(value);
  if (own !== undefined) {
    return { reason: own, source: "instance" };
  }
  for (const prototype of prototypes ?? prototypeChain(value)) {
    const declaration = classDeclarations.get(prototype);
    if (declaration !== undefined) {
      return {
        reason: resolveDeclaration(
          declaration,
          read === undefined
            ? value
            : new Proxy(value, {
                get: (target, key): unknown =>
                  typeof key === "string"
                    ? read(target, key)
                    : Reflect.get(target, key),
              }),
        ),
        source: "class",
      };
    }
  }
  return undefined;
};
