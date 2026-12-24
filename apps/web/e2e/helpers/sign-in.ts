import { type APIRequestContext, expect } from "@playwright/test";

import {
  PROFESSIONAL_USE_DISPLAYED_VERSION_FIELD,
  PROFESSIONAL_USE_STATEMENT_VERSION,
} from "@stll/api-contract/professional-use";

import { E2E_API_ORIGIN } from "./api";

/**
 * Signs `email` in on `api` through the email OTP flow, reading the code from
 * the development OTP endpoint. The context keeps the session cookie.
 */
export const signInWithEmailOtp = async (
  api: APIRequestContext,
  email: string,
): Promise<void> =>
  await signInWithEmailOtpState({ api, email, professionalUse: "confirmed" });

/** Signs in without claiming that the professional-use statement was shown. */
export const signInWithEmailOtpWithoutProfessionalUse = async (
  api: APIRequestContext,
  email: string,
): Promise<void> =>
  await signInWithEmailOtpState({
    api,
    email,
    professionalUse: "unconfirmed",
  });

type SignInWithEmailOtpStateOptions = {
  api: APIRequestContext;
  email: string;
  professionalUse: "confirmed" | "unconfirmed";
};

const signInWithEmailOtpState = async ({
  api,
  email,
  professionalUse,
}: SignInWithEmailOtpStateOptions): Promise<void> => {
  const sendResponse = await api.post(
    `${E2E_API_ORIGIN}/api/auth/email-otp/send-verification-otp`,
    { data: { email, type: "sign-in" } },
  );
  expect(sendResponse.ok(), await sendResponse.text()).toBe(true);

  const otpResponse = await api.get(
    `${E2E_API_ORIGIN}/dev-public/last-otp?email=${encodeURIComponent(email)}`,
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
      data: {
        email,
        otp: otpPayload.otp,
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
};

/** Gives a new user the name colleagues see, which a sign-in by code leaves out. */
export const nameSignedInUser = async (
  api: APIRequestContext,
  name: string,
): Promise<void> => {
  const updated = await api.post(`${E2E_API_ORIGIN}/api/auth/update-user`, {
    data: { name },
  });
  expect(updated.ok(), await updated.text()).toBe(true);
};
