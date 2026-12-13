import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import {
  VISUAL_PREVIEW_LIMITS,
  type VisualPreviewInput,
  visualPreviewInputSchema,
  type VisualPreviewOutput,
  visualPreviewOutputSchema,
  type VisualPreviewToolOutput,
} from "@stll/api-contract/visual-preview";
import type { FailureReason } from "@stll/errors";
import { declareFailureClass } from "@stll/errors";

import { resolveAwsRegion, sendSignedAwsRequest } from "@/api/lib/aws/sigv4";
import type { AwsRequestRuntime } from "@/api/lib/aws/sigv4";

type VisualPreviewModelContentOptions = {
  title: string;
  preview: VisualPreviewOutput;
};

// Return the parts directly: wrapping them in an object makes the SDK serialize
// the PNG as JSON text instead of passing an image to the model.
export const visualPreviewModelContent = ({
  title,
  preview: { png, consoleErrors, blockedRequests, size, readyFired },
}: VisualPreviewModelContentOptions) =>
  [
    {
      type: "text",
      content: JSON.stringify({
        success: true,
        title,
        preview: { consoleErrors, blockedRequests, size, readyFired },
      }),
    },
    {
      type: "image",
      source: { type: "data", value: png, mimeType: "image/png" },
    },
  ] satisfies VisualPreviewToolOutput;

type PreviewFailureCode =
  | "not-configured"
  | "unavailable"
  | "timeout"
  | "invalid-input"
  | "invalid-response";

const PREVIEW_FAILURE_REASON = {
  "not-configured": "visual_preview_not_configured",
  "invalid-input": "visual_preview_input_invalid",
  unavailable: "visual_preview_unavailable",
  timeout: "visual_preview_timeout",
  "invalid-response": "visual_preview_response_invalid",
} as const satisfies Record<PreviewFailureCode, FailureReason>;

export class VisualPreviewError extends TaggedError("VisualPreviewError")<{
  code: PreviewFailureCode;
  message: string;
  cause?: unknown;
}> {
  static {
    declareFailureClass(this, ({ code }) => PREVIEW_FAILURE_REASON[code]);
  }
}

type VisualPreviewFailureModelContentOptions = {
  title: string;
  error: VisualPreviewError;
};

export const visualPreviewFailureModelContent = ({
  title,
  error,
}: VisualPreviewFailureModelContentOptions) =>
  [
    {
      type: "text",
      content: JSON.stringify({
        success: true,
        title,
        preview: {
          status: "unavailable",
          reason: error.code,
          message: error.message,
        },
      }),
    },
  ] satisfies VisualPreviewToolOutput;

type PreviewInvocation = {
  input: VisualPreviewInput;
  signal: AbortSignal;
};
type PreviewReply = {
  functionError?: string;
  payload?: Uint8Array;
};
type PreviewVisualOptions = {
  document: string;
  functionArn: string | undefined;
  invoke?: (invocation: PreviewInvocation) => Promise<PreviewReply>;
  timeoutMs?: number;
  requestRuntime?: AwsRequestRuntime;
};

const MAX_VISUAL_PREVIEW_REPLY_BYTES =
  VISUAL_PREVIEW_LIMITS.pngBase64Chars +
  VISUAL_PREVIEW_LIMITS.consoleErrors * VISUAL_PREVIEW_LIMITS.errorChars * 6 +
  1024;

const regionFromLambdaArn = (functionArn: string): string | undefined => {
  if (!functionArn.startsWith("arn:")) {
    return undefined;
  }
  const region = functionArn.split(":").at(3)?.trim();
  return region === undefined || region === "" ? undefined : region;
};

type InvokeLambdaOptions = PreviewInvocation & {
  functionArn: string;
  timeoutMs: number;
  requestRuntime: AwsRequestRuntime | undefined;
};

const invokeLambda = async ({
  functionArn,
  input,
  signal,
  timeoutMs,
  requestRuntime,
}: InvokeLambdaOptions): Promise<Result<PreviewReply, VisualPreviewError>> => {
  const arnRegion = regionFromLambdaArn(functionArn);
  const region =
    arnRegion === undefined ? resolveAwsRegion() : Result.ok(arnRegion);
  if (region.isErr()) {
    return Result.err(
      new VisualPreviewError({
        code: "unavailable",
        message:
          "Visual preview is unavailable; the visual can still be published",
      }),
    );
  }
  const response = await sendSignedAwsRequest(
    {
      method: "POST",
      url: `https://lambda.${region.value}.amazonaws.com/2015-03-31/functions/${encodeURIComponent(functionArn)}/invocations`,
      region: region.value,
      service: "lambda",
      headers: {
        "content-type": "application/json",
        "x-amz-invocation-type": "RequestResponse",
      },
      body: new TextEncoder().encode(JSON.stringify(input)),
      maxBytes: MAX_VISUAL_PREVIEW_REPLY_BYTES + 1,
      // Each tool call gets a single attempt so retries cannot multiply
      // rendering work.
      retry: "none",
      timeoutMs,
      signal,
    },
    requestRuntime,
  );
  if (response.isErr()) {
    return Result.err(
      new VisualPreviewError({
        code: signal.aborted ? "timeout" : "unavailable",
        message: signal.aborted
          ? "Visual preview timed out; the visual can still be published"
          : "Visual preview is unavailable; the visual can still be published",
      }),
    );
  }
  const functionError = response.value.headers.get("x-amz-function-error");
  return Result.ok({
    ...(functionError === null ? {} : { functionError }),
    payload: new Uint8Array(response.value.body),
  });
};

export const previewVisual = async ({
  document,
  functionArn,
  invoke,
  requestRuntime,
  timeoutMs = VISUAL_PREVIEW_LIMITS.invocationTimeoutMs,
}: PreviewVisualOptions) => {
  const parsed = v.safeParse(visualPreviewInputSchema, {
    document,
    viewport: { width: VISUAL_PREVIEW_LIMITS.width },
  });
  if (!parsed.success) {
    return Result.err(
      new VisualPreviewError({
        code: "invalid-input",
        message: "Visual preview input is empty or exceeds its bounds",
      }),
    );
  }
  if (functionArn === undefined) {
    return Result.err(
      new VisualPreviewError({
        code: "not-configured",
        message:
          "Visual preview is unavailable; the visual can still be published",
      }),
    );
  }
  const controller = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<Result<PreviewReply, VisualPreviewError>>(
    (resolve) => {
      deadline = setTimeout(() => {
        controller.abort();
        resolve(
          Result.err(
            new VisualPreviewError({
              code: "timeout",
              message:
                "Visual preview timed out; the visual can still be published",
            }),
          ),
        );
      }, timeoutMs);
    },
  );
  const invocation =
    invoke === undefined
      ? invokeLambda({
          functionArn,
          input: parsed.output,
          signal: controller.signal,
          timeoutMs,
          requestRuntime,
        })
      : Result.tryPromise({
          try: async () =>
            await invoke({
              input: parsed.output,
              signal: controller.signal,
            }),
          catch: () =>
            new VisualPreviewError({
              code: controller.signal.aborted ? "timeout" : "unavailable",
              message: controller.signal.aborted
                ? "Visual preview timed out; the visual can still be published"
                : "Visual preview is unavailable; the visual can still be published",
            }),
        });
  const reply = await Promise.race([invocation, expired]);
  clearTimeout(deadline);
  if (Result.isError(reply)) {
    return reply;
  }
  if (
    reply.value.functionError !== undefined ||
    reply.value.payload === undefined
  ) {
    return Result.err(
      new VisualPreviewError({
        code: "unavailable",
        message: "Visual preview failed; the visual can still be published",
      }),
    );
  }
  // Reject oversized replies before parsing or copying their JSON payload.
  if (reply.value.payload.byteLength > MAX_VISUAL_PREVIEW_REPLY_BYTES) {
    return Result.err(
      new VisualPreviewError({
        code: "invalid-response",
        message: "Visual preview returned an invalid response",
      }),
    );
  }
  const decoded = Result.try((): unknown =>
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(reply.value.payload),
    ),
  );
  if (Result.isError(decoded)) {
    return Result.err(
      new VisualPreviewError({
        code: "invalid-response",
        message: "Visual preview returned an invalid response",
      }),
    );
  }
  const output = v.safeParse(visualPreviewOutputSchema, decoded.value);
  if (!output.success) {
    return Result.err(
      new VisualPreviewError({
        code: "invalid-response",
        message: "Visual preview returned an invalid response",
      }),
    );
  }
  return Result.ok(output.output);
};
