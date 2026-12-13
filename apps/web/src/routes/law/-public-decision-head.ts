import type {
  PublicDecisionRouteData,
  PublicDecisionRouteParams,
} from "@/routes/law/-case-detail.logic";

type PublicDecisionHeadContext = {
  loaderData?: PublicDecisionRouteData | undefined;
  params: PublicDecisionRouteParams;
};

export const publicDecisionHead = async ({
  loaderData,
  params,
}: PublicDecisionHeadContext) => {
  if (!loaderData?.decision.caseNumber) {
    return { meta: [] };
  }

  const { createPublicCaseLawDecisionHead } =
    await import("@/routes/law/-case-detail.logic");
  return await createPublicCaseLawDecisionHead({
    decision: loaderData.decision,
    params,
  });
};
