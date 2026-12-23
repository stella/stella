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

  const [{ createPublicCaseLawDecisionHead }, { withReaderFonts }] =
    await Promise.all([
      import("@/routes/law/-case-detail.logic"),
      import("@/routes/law/-reader-font-head"),
    ]);
  return withReaderFonts(
    await createPublicCaseLawDecisionHead({
      decision: loaderData.decision,
      params,
    }),
  );
};
