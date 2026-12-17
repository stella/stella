import { panic, Result } from "better-result";
import * as v from "valibot";

import { DESKTOP_AI_USE_STATUSES } from "@stll/api-contract/desktop-feature-access";
import type {
  DesktopAiUseStatus,
  DesktopFeatureId,
} from "@stll/api-contract/desktop-feature-access";

import {
  ACCOUNT_ACCESS,
  createSafeBoundedPublicHandler,
  safePublicHandlerResponseSchemasWithStatusText,
} from "@/api/lib/api-handlers";
import type { PublicHandlerConfig } from "@/api/lib/api-handlers";
import { mayUseAI } from "@/api/lib/auth/ai-use-permission";
import { authorizeDesktopAccount } from "@/api/lib/business-registries/desktop/auth";
import type { FeatureAccessSnapshot } from "@/api/lib/feature-access/policy";

const decisionSchema = v.strictObject({
  status: v.picklist(["enabled", "hidden"]),
});

const config = {
  effect: "unverified",
  contract: "patch",
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "auth_plumbing" },
  cache: { kind: "none" },
  response: safePublicHandlerResponseSchemasWithStatusText(
    v.object({
      features: v.object({
        "activity-timeline": decisionSchema,
        "desktop-dictation": decisionSchema,
        "desktop-dictation-cloud": decisionSchema,
        "desktop-dictation-retaining-models": decisionSchema,
        "local-agents": decisionSchema,
      } satisfies Record<DesktopFeatureId, typeof decisionSchema>),
      aiUse: v.object({ status: v.picklist(DESKTOP_AI_USE_STATUSES) }),
    }),
  ),
} satisfies PublicHandlerConfig;

// The registry check binds every desktop feature id to a registered feature,
// and a snapshot decides every registered feature.
const decide = (
  snapshot: FeatureAccessSnapshot,
  featureId: DesktopFeatureId,
) => ({
  status: (
    snapshot.decisions.get(featureId) ??
    panic("Desktop feature access requires a decided feature")
  ).status,
});

type DesktopFeatureAccessReadDependencies = {
  authorizeAccount: typeof authorizeDesktopAccount;
};

export const createDesktopFeatureAccessReadEndpoint = (
  dependencies?: DesktopFeatureAccessReadDependencies,
) => {
  const authorizeAccount =
    dependencies?.authorizeAccount ?? authorizeDesktopAccount;
  return createSafeBoundedPublicHandler(config, async function* ({ request }) {
    const { featureAccessSnapshot: snapshot, memberRole } = yield* Result.await(
      authorizeAccount(request),
    );
    const aiUse: DesktopAiUseStatus = mayUseAI(memberRole)
      ? "permitted"
      : "withheld";
    return Result.ok({
      features: {
        "activity-timeline": decide(snapshot, "activity-timeline"),
        "desktop-dictation": decide(snapshot, "desktop-dictation"),
        "desktop-dictation-cloud": decide(snapshot, "desktop-dictation-cloud"),
        "desktop-dictation-retaining-models": decide(
          snapshot,
          "desktop-dictation-retaining-models",
        ),
        "local-agents": decide(snapshot, "local-agents"),
      } satisfies Record<DesktopFeatureId, unknown>,
      aiUse: { status: aiUse },
    });
  });
};

export default createDesktopFeatureAccessReadEndpoint();
