// oxlint-disable-next-line require-oauth-grant-admission/require-oauth-grant-admission -- raw resource verifier acquisition belongs to the token verification owner
import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";

// expect-clean: require-oauth-grant-admission/require-oauth-grant-admission
import { verifyOAuthToken } from "@/api/lib/auth/oauth-token-verification";

import * as verification from "@/api/lib/auth/oauth-token-verification";

// oxlint-disable-next-line require-oauth-grant-admission/require-oauth-grant-admission, import/namespace -- fixture: the raw provider verifier getter must stay private to lib/auth/oauth-token-verification.ts
export const rawGetter = verification.getVerifyBearerToken;
export const raw = oauthProviderResourceClient;
export const admitted = verifyOAuthToken;
