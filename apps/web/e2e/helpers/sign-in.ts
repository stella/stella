import { type APIRequestContext, expect } from "@playwright/test";

import {
  PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD,
  PROFESSIONAL_USE_STATEMENT_VERSION,
} from "@stll/api-contract/professional-use";

import { API_REQUEST_TIMEOUT_MS, E2E_API_ORIGIN } from "./api";
import { postAuth } from "./people";
import { withSignInLock } from "./sign-in-lock";

/**
 * Signs `email` in on `api` through the email OTP flow, reading the code from
 * the development OTP endpoint. The context keeps the session cookie.
 */
export const signInWithEmailOtp = async (
  api: APIRequestContext,
  email: string,
): Promise<void> => {
  await signInWithNewCode({ api, email, professionalUse: "confirmed" });
};

/** Signs in without claiming that the professional-use statement was shown. */
export const signInWithEmailOtpWithoutProfessionalUse = async (
  api: APIRequestContext,
  email: string,
): Promise<void> => {
  await signInWithNewCode({ api, email, professionalUse: "unconfirmed" });
};

type SignInWithNewCodeOptions = {
  api: APIRequestContext;
  email: string;
  professionalUse: "confirmed" | "unconfirmed";
  /** The signed authorization request a sign-in goes on with. */
  oauthQuery?: string | null;
  /** For a context that does not send its origin by itself. */
  origin?: string;
};

/** Signs `email` in and returns what the server answered. */
export const signInWithNewCode = async (
  options: SignInWithNewCodeOptions,
): Promise<unknown> =>
  await withSignInLock({
    apiOrigin: E2E_API_ORIGIN,
    email: options.email,
    run: async () => await enterNewCode(options),
  });

const enterNewCode = async ({
  api,
  email,
  professionalUse,
  oauthQuery,
  origin,
}: SignInWithNewCodeOptions): Promise<unknown> => {
  const requestOptions = {
    timeout: API_REQUEST_TIMEOUT_MS,
    ...(origin === undefined ? {} : { headers: { origin } }),
  };
  const sendResponse = await api.post(
    `${E2E_API_ORIGIN}/api/auth/email-otp/send-verification-otp`,
    { ...requestOptions, data: { email, type: "sign-in" } },
  );
  expect(sendResponse.ok(), await sendResponse.text()).toBe(true);

  const otpResponse = await api.get(
    `${E2E_API_ORIGIN}/dev-public/last-otp?email=${encodeURIComponent(email)}`,
    requestOptions,
  );
  expect(otpResponse.ok(), await otpResponse.text()).toBe(true);
  const otpPayload: unknown = await otpResponse.json();
  if (
    typeof otpPayload !== "object" ||
    otpPayload === null ||
    !("otp" in otpPayload) ||
    typeof otpPayload.otp !== "string"
  ) {
    throw new Error("The development OTP response had no OTP");
  }

  const signInResponse = await api.post(
    `${E2E_API_ORIGIN}/api/auth/sign-in/email-otp`,
    {
      ...requestOptions,
      data: {
        email,
        otp: otpPayload.otp,
        ...(oauthQuery === undefined ? {} : { oauth_query: oauthQuery }),
        ...(professionalUse === "confirmed"
          ? {
              [PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD]:
                PROFESSIONAL_USE_STATEMENT_VERSION,
            }
          : {}),
      },
    },
  );
  expect(signInResponse.ok(), await signInResponse.text()).toBe(true);
  return await signInResponse.json();
};

/** Gives a new user the name colleagues see, which a sign-in by code leaves out. */
export const nameSignedInUser = async (
  api: APIRequestContext,
  name: string,
): Promise<void> => {
  const updated = await postAuth(api, "update-user", { name });
  expect(updated.status, updated.body).toBe(200);
};
