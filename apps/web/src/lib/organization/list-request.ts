import { Result } from "better-result";

import {
  ORGANIZATION_SIGN_IN_HEADER,
  ORGANIZATION_SIGN_IN_REQUIRED_CODE,
} from "@stll/api-contract/sso-entry";

import { authClient } from "@/lib/auth-client";
import { toAuthClientError } from "@/lib/errors/auth";

export const listOrganizations = async () => {
  const origin = { throughCompany: false };
  const result = await authClient.organization.list({
    fetchOptions: {
      onSuccess: ({ response }) => {
        origin.throughCompany =
          response.headers.get(ORGANIZATION_SIGN_IN_HEADER) === "company";
      },
    },
  });

  // An empty company list means the originating membership is gone.
  // It must never enter onboarding, including during app authorization.
  if (result.error || (origin.throughCompany && result.data.length === 0)) {
    return Result.err(
      toAuthClientError(
        result.error ?? {
          code: ORGANIZATION_SIGN_IN_REQUIRED_CODE,
          status: 403,
          statusText: "Forbidden",
        },
      ),
    );
  }
  return Result.ok(
    result.data.map((organization) => ({
      ...organization,
      ...(origin.throughCompany ? { signIn: "company" as const } : {}),
    })),
  );
};
