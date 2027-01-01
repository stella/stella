import { expectTypeOf } from "bun:test";

import type { ApiClient } from "@stll/api-client";
import type { FeedbackSubmitResponse } from "@stll/api-contract/feedback";
import type { GeneratedVisualPage } from "@stll/api-contract/generated-visual";
import type { BlockedInvoiceDocument } from "@stll/api-contract/invoice-report";
import type { LegalResolveResponse } from "@stll/api-contract/legal-resolve";
import type {
  BrowserOperations,
  WireAnswer,
} from "@stll/api-contract/operations";
import type { ProviderDiagnostic } from "@stll/api-contract/provider-setup";
import type { ChatTurnResumeProbe } from "@stll/chat/resume-contract";

import type { WebRoutes } from "@/generated/api-routes.gen";

import type {
  ReleasedCode,
  ReleasedOperations,
} from "./browser-v0.9.136.type-test";

type Method = Record<
  "body" | "params" | "query" | "headers" | "response",
  unknown
>;

type Client = BrowserOperations<ChatTurnResumeProbe>;

// Compare each method separately. Whole-tree equality can succeed before
// the checker reaches a nested request or response field.
type Same<A, B> =
  (<T>(value: T) => T extends A ? 1 : 2) extends <T>(
    value: T,
  ) => T extends B ? 1 : 2
    ? true
    : false;
type DifferentKeys<A, B> = {
  [K in keyof A | keyof B]: K extends keyof A & keyof B
    ? Same<Pick<A, K>, Pick<B, K>> extends true
      ? never
      : K
    : K;
}[keyof A | keyof B];

type Vacant<T> = [T] extends [never] ? true : unknown extends T ? true : false;

type InvalidAnswers<T> = {
  [K in keyof T]-?: Vacant<T[K]> extends true ? K : never;
}[keyof T];

type AnswerDrift<A, B> = (
  DifferentKeys<A, B> | InvalidAnswers<A> | InvalidAnswers<B>
) &
  (string | number);

type InvalidMap<T> =
  Vacant<T> extends true
    ? true
    : [keyof T] extends [never]
      ? true
      : string extends keyof T
        ? true
        : number extends keyof T
          ? true
          : false;

type MethodDrift<
  A extends Method,
  B extends Method,
  Path extends string,
> = true extends InvalidMap<A["response"]> | InvalidMap<B["response"]>
  ? `${Path}/response`
  : | `${Path}/${Exclude<DifferentKeys<A, B>, "response" | symbol>}`
    | `${Path}/response/${AnswerDrift<A["response"], B["response"]>}`;

type Mismatches<Expected, Printed, Path extends string = ""> = true extends
  Vacant<Expected> | Vacant<Printed>
  ? Path
  : [keyof Expected] extends [never]
    ? Path
    : Expected extends Method
      ? Printed extends Method
        ? MethodDrift<Expected, Printed, Path>
        : Path
      : {
          [K in keyof Expected & string]: K extends keyof Printed
            ? Mismatches<Expected[K], Printed[K], `${Path}/${K}`>
            : `${Path}/${K}`;
        }[keyof Expected & string];

type Drift = Mismatches<Client, WebRoutes>;
expectTypeOf<never>().toEqualTypeOf<Drift>();

// WebRoutes includes unrelated operations. Only the closed pilot and its
// release manifest can be walked in both directions.
type PilotDrift<A, B> = Mismatches<A, B> | Mismatches<B, A>;

type Contacts = Client["v1"]["contacts"];
type Read = Contacts[":contactId"]["get"];

// Only the upstream interrupt dictionaries accept arbitrary values. Freeze
// that property independently of the rest of the released response.
type PendingInterrupt = NonNullable<
  NonNullable<
    Extract<ChatTurnResumeProbe, { type: "transcript" }>["resumeSnapshot"]
  >["pendingInterrupts"]
>[number];
type OpenValue = NonNullable<PendingInterrupt["metadata"]>[string];
expectTypeOf<OpenValue>().toBeAny();

// Shared refusals can gain named codes (e.g. step_up_required). Existing
// codes must survive and every operation and status must agree on additions.
type Codes = NonNullable<Read["response"][409]["code"]>;
type Additions = Exclude<Codes, ReleasedCode>;
// Each provider setup code added since the release is named here. A tab still
// on the release reports an unreadable response for it until it reloads.
type AddedDiagnosticCode = "ai_config_anthropic_retention_required";
type AddedUnsavedText = { entityId: string; documentName: string } & (
  | { kind: "own-draft" | "own-desktop-edit" | "shared-edit" }
  | { kind: "colleague-draft"; editorName: string | null }
  | { kind: "recovery-draft"; columnName: string }
);
type AddedTextAuthors = { own: boolean; names: string[]; others: number };
// The optional refusal fields added since the release. A tab still on the
// release ignores them and shows the refusal's message.
type AddedRefusalFields = {
  existingInvoice?: { workspaceId: string; invoiceId: string };
  blockedInvoiceDocuments?: BlockedInvoiceDocument[];
  blockedInvoiceNumbers?: string[];
  providerRefusals?: ProviderDiagnostic[];
  playbookType?: { current: string; columns?: string };
  documentTypeName?: string;
  creditLimit?: {
    line: "changed" | "last";
    netAmountMinor: number;
    currency: string;
  };
  taskLinks?: { count: number };
  droppedColumns?:
    | {
        type: "values";
        confirmation: string;
        columns: { columnName: string; documents: number }[];
      }
    | ({ type: "files" } & {
        count: number;
        files: { columnName: string; documentName: string; fileName: string }[];
      });
  optionsInUse?: { option: string; columns: string[] }[];
  unsavedText?: AddedUnsavedText;
  endingText?: {
    confirmation: string;
    documents: number;
    kept: AddedTextAuthors;
    keptDays: number;
    lost: AddedTextAuthors;
  };
};
type Baseline = ReleasedOperations<
  Additions,
  OpenValue,
  AddedDiagnosticCode,
  AddedRefusalFields
>;
expectTypeOf<string extends Codes ? true : false>().toEqualTypeOf<false>();
expectTypeOf<Exclude<ReleasedCode, Codes>>().toEqualTypeOf<never>();
expectTypeOf<never>().toEqualTypeOf<PilotDrift<Baseline, Client>>();

type ChangedCodes = ReleasedOperations<
  Additions | "unreleased_probe",
  OpenValue,
  AddedDiagnosticCode,
  AddedRefusalFields
>;
expectTypeOf<PilotDrift<ChangedCodes, Client>>().not.toEqualTypeOf<never>();

type ChangedDiagnosticCodes = ReleasedOperations<
  Additions,
  OpenValue,
  AddedDiagnosticCode | "unreleased_probe",
  AddedRefusalFields
>;
expectTypeOf<
  PilotDrift<ChangedDiagnosticCodes, Client>
>().not.toEqualTypeOf<never>();

type ChangedUnsavedText = ReleasedOperations<
  Additions,
  OpenValue,
  AddedDiagnosticCode,
  Omit<AddedRefusalFields, "unsavedText"> & {
    unsavedText?: AddedUnsavedText | { kind: "unreleased_probe" };
  }
>;
expectTypeOf<
  PilotDrift<ChangedUnsavedText, Client>
>().not.toEqualTypeOf<never>();

type MissingRefusalField = ReleasedOperations<
  Additions,
  OpenValue,
  AddedDiagnosticCode,
  Omit<AddedRefusalFields, "taskLinks">
>;
expectTypeOf<
  PilotDrift<MissingRefusalField, Client>
>().not.toEqualTypeOf<never>();

type MissingExport = Omit<Contacts, "export">;
expectTypeOf<PilotDrift<MissingExport, Contacts>>().toEqualTypeOf<"/export">();
expectTypeOf<PilotDrift<Contacts, MissingExport>>().toEqualTypeOf<"/export">();

type WithAnswers<T> = Omit<Read, "response"> & { response: T };
type WithoutConflict = Omit<Read["response"], 409>;
type ChangedRefusal = WithAnswers<
  WithoutConflict & { 409: { replaced: true } }
>;
type ExtraRefusal = WithAnswers<
  Read["response"] & { 418: { message: string } }
>;

expectTypeOf<
  Mismatches<Read, ChangedRefusal>
>().toEqualTypeOf<"/response/409">();
expectTypeOf<
  Mismatches<Read, WithAnswers<WithoutConflict>>
>().toEqualTypeOf<"/response/409">();
expectTypeOf<Mismatches<Read, ExtraRefusal>>().toEqualTypeOf<"/response/418">();
expectTypeOf<
  Mismatches<WithAnswers<never>, WithAnswers<never>>
>().toEqualTypeOf<"/response">();
expectTypeOf<
  Mismatches<WithAnswers<unknown>, WithAnswers<unknown>>
>().toEqualTypeOf<"/response">();
expectTypeOf<
  Mismatches<Read, Omit<Read, "query">, "get">
>().toEqualTypeOf<"get">();
expectTypeOf<
  Mismatches<{ get: Read }, Record<never, never>>
>().toEqualTypeOf<"/get">();

type OpenAnswers = WithAnswers<Record<string, string>>;
expectTypeOf<
  Mismatches<OpenAnswers, OpenAnswers>
>().toEqualTypeOf<"/response">();
expectTypeOf<Mismatches<never, Read, "get">>().toEqualTypeOf<"get">();
expectTypeOf<Mismatches<Read, never, "get">>().toEqualTypeOf<"get">();
expectTypeOf<Mismatches<unknown, Read, "get">>().toEqualTypeOf<"get">();
expectTypeOf<Mismatches<Read, unknown, "get">>().toEqualTypeOf<"get">();

expectTypeOf<
  Contacts[":contactId"]["get"]["response"][200]["createdAt"]
>().toEqualTypeOf<string>();
type Export = Awaited<
  ReturnType<ApiClient<WebRoutes>["v1"]["contacts"]["export"]["get"]>
>;
type ExportData = Extract<Export, { error: null }>["data"];
expectTypeOf<ExportData>().toEqualTypeOf<
  Contacts["export"]["get"]["response"][200]
>();
expectTypeOf<Extract<ExportData, string>>().toEqualTypeOf<string>();
expectTypeOf<Exclude<ExportData, string>["version"]>().toEqualTypeOf<1>();
expectTypeOf<Export["response"]>().toEqualTypeOf<Response>();

type V1 = WebRoutes["v1"];
type Resolved = WireAnswer<{ 200: LegalResolveResponse }>[200];
type Feedback = WebRoutes["public"]["feedback"]["post"]["response"];
expectTypeOf<Feedback[200]>().toEqualTypeOf<FeedbackSubmitResponse>();
expectTypeOf<Feedback[400]["error"]["hint"]>().toEqualTypeOf<string>();
expectTypeOf<Feedback[422]["error"]["hint"]>().toEqualTypeOf<string>();
expectTypeOf<Feedback[429]["error"]["hint"]>().toEqualTypeOf<string>();
expectTypeOf<
  V1["user-files"][":fileId"]["visual"]["get"]["response"][200]
>().toEqualTypeOf<GeneratedVisualPage>();
expectTypeOf<
  V1["case"][":country"]["decisions"]["resolve"]["get"]["response"][200]
>().toEqualTypeOf<Resolved>();
expectTypeOf<
  V1["law"][":country"]["citations"]["resolve"]["get"]["response"][200]
>().toEqualTypeOf<Resolved>();
expectTypeOf<
  V1["external-preview"]["file"]["post"]["response"][200]
>().toEqualTypeOf<Blob>();
expectTypeOf<
  V1["chat"]["threads"][":threadId"]["messages"][":messageId"]["files.zip"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
type Downloads = V1["files"][":workspaceId"];
expectTypeOf<
  Downloads["scrubbed"][":fieldId"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
expectTypeOf<
  Downloads["stamped"][":fieldId"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
expectTypeOf<
  V1["lists"][":workspaceId"]["verifications"]["chronology"]["export"]["get"]["response"][200]
>().toEqualTypeOf<string | Blob>();
expectTypeOf<
  V1["workspaces"][":workspaceId"]["document-reviews"]["runs"][":runId"]["export"]["get"]["response"][200]
>().toEqualTypeOf<string | Blob>();

type CreatedKey = V1["api-keys"]["post"]["response"][200];
expectTypeOf<Pick<CreatedKey, "audience">>().toExtend<{
  audience?: string;
}>();
expectTypeOf<Record<never, never>>().toExtend<Pick<CreatedKey, "audience">>();
expectTypeOf<
  V1["time-entries"][":workspaceId"]["export"]["pdf"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
type Turn = V1["chat"]["threads"][":threadId"]["turns"][":turnId"];
expectTypeOf<
  Turn["resume"]["get"]["response"][200]
>().toEqualTypeOf<ChatTurnResumeProbe>();
expectTypeOf<Turn["join"]["get"]["response"][200]>().toEqualTypeOf<
  ChatTurnResumeProbe | ReadableStream<Uint8Array>
>();
expectTypeOf<
  V1["notifications"]["events"]["get"]["response"][200]
>().toEqualTypeOf<ReadableStream<Uint8Array>>();
expectTypeOf<
  V1["files"][":workspaceId"]["print-pdf"][":fieldId"]["get"]["response"][200]
>().toEqualTypeOf<Blob>();
