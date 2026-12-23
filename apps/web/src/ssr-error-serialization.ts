import { createSerializationAdapter } from "@tanstack/react-router";

import { APIError, apiErrorOrigin } from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import { PublicLawUnavailableError } from "@/lib/public-law-api";
import { CriticalQueryTimeoutError } from "@/lib/react-query";

// The router sends a loader's error to the browser as its message alone, so a
// hydrated page would lose the class its error boundary decides by. Each class
// a boundary tells apart crosses with the fields that decision reads.

const apiErrorAdapter = createSerializationAdapter({
  key: "ApiError",
  test: (value: unknown): value is APIError => APIError.is(value),
  // `rawMessage`, `details`, `providerDiagnostic` and `cause` can hold what the
  // server read, and the document's source shows everything sent here.
  toSerializable: ({ code, message, status, transportKind }) => ({
    code,
    message,
    status,
    transportKind,
  }),
  fromSerializable: ({ code, message, status, transportKind }) =>
    new APIError({
      code,
      message,
      ...apiErrorOrigin({ status, transportKind }),
    }),
});

const authClientErrorAdapter = createSerializationAdapter({
  key: "AuthClientError",
  test: (value: unknown): value is AuthClientError => AuthClientError.is(value),
  // No boundary reads the status line's text, so it stays on the server.
  toSerializable: ({ code, message, status }) => ({ code, message, status }),
  fromSerializable: (fields) =>
    new AuthClientError({ ...fields, statusText: "" }),
});

const criticalQueryTimeoutErrorAdapter = createSerializationAdapter({
  key: "CriticalQueryTimeoutError",
  test: (value: unknown): value is CriticalQueryTimeoutError =>
    CriticalQueryTimeoutError.is(value),
  // A query key can hold any value, so it stays on the server.
  toSerializable: ({ message, timeoutMs }) => ({ message, timeoutMs }),
  fromSerializable: (fields) =>
    new CriticalQueryTimeoutError({ ...fields, queryKey: [] }),
});

const publicLawUnavailableErrorAdapter = createSerializationAdapter({
  key: "PublicLawUnavailableError",
  test: (value: unknown): value is PublicLawUnavailableError =>
    PublicLawUnavailableError.is(value),
  toSerializable: ({ action, area, message }) => ({ action, area, message }),
  fromSerializable: (fields) => new PublicLawUnavailableError(fields),
});

export const SSR_ERROR_ADAPTERS = [
  apiErrorAdapter,
  authClientErrorAdapter,
  criticalQueryTimeoutErrorAdapter,
  publicLawUnavailableErrorAdapter,
];
