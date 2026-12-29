import {
  addTransitionType,
  startTransition,
  useCallback,
  useState,
} from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";
import { ABSENT_AI_CONFIG_REVISION } from "@stll/api-contract/organization-ai-config";
import { stellaToast } from "@stll/ui/toast";

import {
  createProviderCredentialDraft,
  hasUsableProviderDrafts,
  isProviderDraftReadyToCheck,
  serializeProviderDrafts,
} from "@/components/ai-config-role-models.logic";
import type { ProviderCredentialDraft } from "@/components/ai-config-role-models.logic";
import { AIProviderRefusal } from "@/components/ai-provider-refusal";
import { providerRefusalsFromThrown } from "@/components/ai-provider-refusal.logic";
import { picturedCountries } from "@/components/setup/country-sources.logic";
import { DownloadStep } from "@/components/setup/download-step";
import {
  AppScene,
  CountriesScene,
  InviteScene,
  ProviderScene,
  SubscriptionScene,
  TeamScene,
  UnansweredScene,
} from "@/components/setup/onboarding-scenes";
import type { OnboardingApp } from "@/components/setup/onboarding-scenes";
import { onboardingStepIndex } from "@/components/setup/onboarding-steps.logic";
import type { OnboardingStep } from "@/components/setup/onboarding-steps.logic";
import {
  GUIDE_DRAWER_OPEN_SOURCES,
  useGuideDrawerStore,
} from "@/features/guides/guide-drawer-store";
import { settleBeforeSessionChange } from "@/hooks/settle-open-work";
import type { SettledWork } from "@/hooks/settle-open-work";
import { useBrowserRegion } from "@/hooks/use-browser-region";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { changeActiveOrganization } from "@/lib/account/session-change";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { refreshAuthQueries } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toAuthClientError } from "@/lib/errors/auth";
import {
  notifyAuthClientError,
  notifyUserError,
} from "@/lib/errors/user-toast";
import { getDisplayName } from "@/lib/get-display-name";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { PracticeJurisdiction } from "@/lib/jurisdictions";
import {
  jurisdictionChange,
  suggestedCountryCodes as getSuggestedCountryCodes,
} from "@/lib/jurisdictions";
import { invalidateAIConfigurationCaches } from "@/lib/organization/ai-config-cache";
import {
  invitationsMutation,
  unsentAddresses,
} from "@/lib/organization/send-invitations";
import { queryView } from "@/lib/query-view.logic";
import { afterOnboardingNavigation } from "@/lib/redirect";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceMutation } from "@/lib/workspace-realtime";
import { featureEnrolmentMutation } from "@/queries/feature-enrolments";
import {
  ONBOARDING_TRANSITION_TYPE,
  OnboardingLayout,
} from "@/routes/onboarding/-components/onboarding-layout";
import { AIStep } from "@/routes/onboarding/-components/steps/ai-step";
import { fingerprintProviderDraft } from "@/routes/onboarding/-components/steps/ai-step.logic";
import type { AIChoice } from "@/routes/onboarding/-components/steps/ai-step.logic";
import { InviteStep } from "@/routes/onboarding/-components/steps/invite-step";
import { JurisdictionStep } from "@/routes/onboarding/-components/steps/jurisdiction-step";
import { OrganizationStep } from "@/routes/onboarding/-components/steps/organization-step";
import { nativeToolDeployAvailabilityOptions } from "@/routes/onboarding/-queries";

type WizardData = {
  orgName: string;
  practiceJurisdictions: PracticeJurisdiction[];
  emails: string[];
  /** How the AI question was left; null while it has no answer. */
  aiAnswer: AIChoice | null;
  aiProvider: ProviderCredentialDraft;
};

/** What a person's own subscription answers through. */
const SUBSCRIPTION_FEATURE_ID = "local-agents" satisfies SelfServeFeatureId;

/** Read before the deployment has said which registers it cannot reach: the
 *  one that needs its own configuration. */
const UNCONFIRMED_BACKEND_SLUGS: ReadonlySet<string> = new Set(["edgar"]);

const onboardingRouteApi = getRouteApi("/onboarding");

export const OnboardingWizard = () => {
  const t = useTranslations();
  const navigate = useNavigate();
  const redirectTo = onboardingRouteApi.useSearch({
    select: (search) => search.redirectTo,
  });
  const analytics = useAnalytics();
  const creationFlight = useSingleFlight();
  const createIntent = useIdempotentSubmit();
  const browserRegion = useBrowserRegion();
  const queryClient = useQueryClient();
  const openGuideDrawer = useGuideDrawerStore((store) => store.open);
  const sessionView = queryView(useQuery(sessionOptions));
  useQueryViewError(sessionView, "OnboardingWizard:query");
  const sessionData =
    sessionView.type === "items" ? sessionView.items : undefined;
  const nativeToolView = queryView(
    useQuery(nativeToolDeployAvailabilityOptions),
  );
  useQueryViewError(nativeToolView, "OnboardingWizard:query-2");
  const unavailableBackendSlugs =
    nativeToolView.type === "items"
      ? new Set(nativeToolView.items.unavailableNativeToolBackendSlugs)
      : UNCONFIRMED_BACKEND_SLUGS;
  const userEmail = sessionData?.user.email ?? "";
  const userName =
    getDisplayName(sessionData?.user.name, userEmail) ?? userEmail;
  const [step, setStep] = useState<OnboardingStep>("organization");
  const navigateStep = (nextStep: OnboardingStep) => {
    startTransition(() => {
      addTransitionType(
        onboardingStepIndex(nextStep) > onboardingStepIndex(step)
          ? ONBOARDING_TRANSITION_TYPE.forward
          : ONBOARDING_TRANSITION_TYPE.backward,
      );
      setStep(nextStep);
    });
  };
  const [pointedApp, setPointedApp] = useState<OnboardingApp>("desktop");
  // Nothing is chosen for the person: a choice turns something on.
  const [aiChoice, setAIChoice] = useState<AIChoice | null>(null);
  // The key the pictured provider turned down: until it changes, the picture
  // shows no answer.
  const [refusedKey, setRefusedKey] = useState<string | null>(null);
  const [data, setData] = useState<WizardData>(() => ({
    orgName: "",
    practiceJurisdictions: [],
    emails: [],
    aiAnswer: null,
    aiProvider: createProviderCredentialDraft(),
  }));
  const suggestedCountryCodes = getSuggestedCountryCodes({
    email: userEmail,
    browserRegion: browserRegion || undefined,
    detectedCountry: sessionData?.user.detectedCountry,
  });
  // Until the user picks or confirms jurisdictions, the step offers
  // the best suggestion for where they practise (it sharpens as the session
  // loads).
  const [jurisdictionsChosen, setJurisdictionsChosen] = useState(false);
  const suggestedCountryCode = suggestedCountryCodes.at(0);
  const practiceJurisdictions: PracticeJurisdiction[] =
    jurisdictionsChosen ||
    data.practiceJurisdictions.length > 0 ||
    !suggestedCountryCode
      ? data.practiceJurisdictions
      : [{ countryCode: suggestedCountryCode, isPrimary: true }];

  const [isCreating, setIsCreating] = useState(false);

  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- load-bearing, without this memo boundary the React Compiler does not cache this value
  const executeSetup = useCallback(
    async (left: SettledWork, finalData: WizardData) => {
      setIsCreating(true);

      const createResult = await Result.tryPromise({
        try: async () =>
          await invokeCapability("organizations.create", async (request) =>
            unwrapApiResponse(
              await api.organizations.post(
                { name: finalData.orgName },
                {
                  ...request,
                  headers: {
                    "Idempotency-Key": createIntent.prepare({
                      body: { name: finalData.orgName },
                      operation: "organizations.create",
                    }).headers["Idempotency-Key"],
                    ...request.headers,
                  },
                },
              ),
            ),
          ),
        catch: (error) => error,
      });

      if (Result.isError(createResult)) {
        analytics.captureError(createResult.error, {
          fingerprintKey: "OnboardingWizard:failure",
          scope: { type: "handler", handlerId: "OnboardingWizard:failure" },
        });
        notifyUserError(createResult.error, t("errors.actionFailed"));
        setIsCreating(false);
        return;
      }
      const orgData = createResult.value;

      const { error: setActiveError } = await changeActiveOrganization(
        left,
        orgData.organizationId,
      );

      if (setActiveError) {
        analytics.captureError(toAuthClientError(setActiveError), {
          fingerprintKey: "OnboardingWizard:failure-2",
          scope: { type: "handler", handlerId: "OnboardingWizard:failure-2" },
        });
        notifyAuthClientError(setActiveError, t("errors.actionFailed"));
        setIsCreating(false);
        return;
      }

      // From here the org already exists; if anything fails
      // the safest recovery is to continue on to the apps step.
      try {
        // Refresh the session/role query cache so the rest of setup (and
        // the apps step after it) sees the new active org. This
        // deliberately refetches the queries directly instead of going
        // through `useInvalidateSession`, which also calls
        // `router.invalidate()`: that re-runs this route's `beforeLoad`
        // immediately, and since the session now has an
        // `activeOrganizationId`, the guard would redirect away from
        // /onboarding before the wizard ever reaches the apps step.
        const refreshed = await Result.tryPromise(
          async () => await refreshAuthQueries(queryClient),
        );
        if (refreshed.isErr()) {
          analytics.captureError(refreshed.error, {
            fingerprintKey: "OnboardingWizard.refresh:failure",
            scope: {
              type: "handler",
              handlerId: "OnboardingWizard.refresh:failure",
            },
          });
          notifyUserError(refreshed.error, t("errors.actionFailed"));
        }

        if (finalData.practiceJurisdictions.length > 0) {
          const saveJurisdictions = resourceMutation({
            mutation: "updatePracticeJurisdictions",
            queryClient,
            scope: { type: "organization" },
            mutationFn: async (chosen: WizardData["practiceJurisdictions"]) =>
              unwrapApiResponse(
                await api["organization-settings"][
                  "practice-jurisdictions"
                ].post(jurisdictionChange({ from: [], to: chosen })),
              ),
          });
          const savedJurisdictions = await Result.tryPromise({
            try: async () =>
              await saveJurisdictions(finalData.practiceJurisdictions),
            catch: (error) => error,
          });

          if (Result.isError(savedJurisdictions)) {
            analytics.captureError(savedJurisdictions.error, {
              fingerprintKey: "OnboardingWizard:failure-3",
              scope: {
                type: "handler",
                handlerId: "OnboardingWizard:failure-3",
              },
            });
            stellaToast.add({
              title: t("onboarding.jurisdictionSaveFailed"),
              type: "warning",
            });
          }
        }

        // Save the AI provider (BYOK) if the user gave one
        if (hasUsableProviderDrafts([finalData.aiProvider])) {
          const saveAIProviders = resourceMutation({
            mutation: "updateOrganizationAIConfig",
            queryClient,
            scope: { type: "organization" },
            mutationFn: async (chosen: ProviderCredentialDraft) =>
              unwrapApiResponse(
                await api["organization-settings"]["ai-config"].post({
                  revision: ABSENT_AI_CONFIG_REVISION,
                  providers: serializeProviderDrafts([chosen]),
                  overrideModels: null,
                }),
              ),
          });
          const savedAIProviders = await Result.tryPromise({
            try: async () => await saveAIProviders(finalData.aiProvider),
            catch: (error) => error,
          });

          if (Result.isError(savedAIProviders)) {
            analytics.captureError(savedAIProviders.error, {
              fingerprintKey: "OnboardingWizard:failure-4",
              scope: {
                type: "handler",
                handlerId: "OnboardingWizard:failure-4",
              },
            });
            // Setup has moved past the key's fields, so the notice carries
            // what the provider said.
            const refusal = providerRefusalsFromThrown(
              savedAIProviders.error,
            ).at(0);
            stellaToast.add({
              ...(refusal === undefined
                ? {}
                : { description: <AIProviderRefusal {...refusal} /> }),
              title: t("onboarding.aiConfigFailed"),
              type: "warning",
            });
          } else {
            await invalidateAIConfigurationCaches(
              queryClient,
              orgData.organizationId,
            );
          }
        }

        // Their own subscription answers through the agents on their
        // computer, which each person turns on for themselves alone.
        if (finalData.aiAnswer === "subscription") {
          const turnOn = featureEnrolmentMutation(queryClient);
          const turnedOn = await Result.tryPromise({
            try: async () =>
              await turnOn({
                enrolled: true,
                featureId: SUBSCRIPTION_FEATURE_ID,
              }),
            catch: (error) => error,
          });

          if (Result.isError(turnedOn)) {
            analytics.captureError(turnedOn.error, {
              fingerprintKey: "OnboardingWizard:subscription",
              scope: {
                type: "handler",
                handlerId: "OnboardingWizard:subscription",
              },
            });
            stellaToast.add({
              title: t("onboarding.aiSubscriptionFailed", {
                feature: t("settings.account.betaLocalAgents"),
                page: t("common.profile"),
              }),
              type: "warning",
            });
          }
        }

        // Send invitations
        if (finalData.emails.length > 0) {
          const outcomes = await invitationsMutation(queryClient)({
            emails: finalData.emails,
            onError: (error) =>
              analytics.captureError(error, {
                fingerprintKey: "OnboardingWizard:invite",
                scope: {
                  type: "handler",
                  handlerId: "OnboardingWizard:invite",
                },
              }),
            role: "member",
          });
          const unsent = unsentAddresses(outcomes);
          if (unsent.length > 0) {
            stellaToast.add({
              description: unsent.join(", "),
              title: t("organization.invitations.checkThese"),
              type: "warning",
            });
          }
        }
      } catch (error) {
        analytics.captureError(error, {
          fingerprintKey: "OnboardingWizard:failure-5",
          scope: { type: "handler", handlerId: "OnboardingWizard:failure-5" },
        });
        notifyUserError(error, t("errors.actionFailed"));
      }

      setIsCreating(false);
      // Setup only ever moves on to the download step.
      startTransition(() => {
        addTransitionType(ONBOARDING_TRANSITION_TYPE.forward);
        setStep("download");
      });
    },
    [analytics, createIntent, queryClient, setIsCreating, t],
  );

  const chooseJurisdictions = (chosen: PracticeJurisdiction[]) => {
    setData((current) => ({ ...current, practiceJurisdictions: chosen }));
    setJurisdictionsChosen(true);
  };

  /** Leaves the AI step with its answer. Only a confirmed key is kept for
   *  the team; a key typed before changing one's mind is dropped. */
  const settleAI = (aiAnswer: AIChoice | null) => {
    setData((current) => ({
      ...current,
      aiAnswer,
      aiProvider:
        aiAnswer === "key"
          ? current.aiProvider
          : createProviderCredentialDraft(),
    }));
    navigateStep("invite");
  };

  switch (step) {
    case "organization":
      return (
        <OnboardingLayout
          picture={<TeamScene teamName={data.orgName} />}
          step={step}
        >
          <OrganizationStep
            defaultName={data.orgName}
            onNameChange={(orgName) => {
              setData((current) => ({ ...current, orgName }));
            }}
            onNext={({ name }) => {
              setData((current) => ({ ...current, orgName: name }));
              navigateStep("jurisdiction");
            }}
          />
        </OnboardingLayout>
      );
    case "jurisdiction":
      return (
        <OnboardingLayout
          picture={
            <CountriesScene
              countries={picturedCountries(
                practiceJurisdictions,
                unavailableBackendSlugs,
              )}
            />
          }
          step={step}
        >
          <JurisdictionStep
            onBack={() => navigateStep("organization")}
            onChange={chooseJurisdictions}
            onNext={() => {
              chooseJurisdictions(practiceJurisdictions);
              navigateStep("ai");
            }}
            selected={practiceJurisdictions}
            suggestedCountryCodes={suggestedCountryCodes}
          />
        </OnboardingLayout>
      );
    case "ai":
      return (
        <OnboardingLayout
          picture={
            <AIScene
              choice={aiChoice}
              pictured={data.aiProvider}
              refusedKey={refusedKey}
            />
          }
          step={step}
        >
          <AIStep
            choice={aiChoice}
            draft={data.aiProvider}
            onBack={() => navigateStep("jurisdiction")}
            onChoose={setAIChoice}
            onDraftChange={(aiProvider) => {
              setData((current) => ({ ...current, aiProvider }));
            }}
            onNext={settleAI}
            onRefused={(draft) => {
              setRefusedKey(fingerprintProviderDraft(draft));
            }}
          />
        </OnboardingLayout>
      );
    case "invite":
      return (
        <OnboardingLayout
          picture={<InviteScene emails={data.emails} name={userName} />}
          step={step}
        >
          <InviteStep
            emails={data.emails}
            isSubmitting={isCreating}
            onBack={() => navigateStep("ai")}
            onEmailsChange={(emails) => {
              setData((current) => ({ ...current, emails }));
            }}
            onNext={(emails) => {
              const finalData = { ...data, practiceJurisdictions, emails };
              setData(finalData);
              detached(
                creationFlight.run(async () => {
                  await settleBeforeSessionChange(
                    async (left) => await executeSetup(left, finalData),
                  );
                }),
                "onboarding-wizard.execute-setup",
              );
            }}
            userEmail={userEmail}
          />
        </OnboardingLayout>
      );
    // The organization exists by now, so there is no way back and nothing
    // further to run: the main action lands the person in the app.
    case "download":
      return (
        <OnboardingLayout picture={<AppScene app={pointedApp} />} step={step}>
          <DownloadStep
            member={
              sessionData?.session.activeOrganizationId
                ? {
                    organizationId: sessionData.session.activeOrganizationId,
                    userId: sessionData.user.id,
                  }
                : undefined
            }
            onNext={() => {
              // Set before navigating: the sidebar that owns the drawer
              // mounts with the chat route and reads the store on first
              // render.
              openGuideDrawer(GUIDE_DRAWER_OPEN_SOURCES.onboarding);
              // Land where the visitor was headed before signing up, or in
              // chat.
              detached(
                navigate(afterOnboardingNavigation(redirectTo)),
                "onboarding-wizard.navigate",
              );
            }}
            onPoint={setPointedApp}
          />
        </OnboardingLayout>
      );
    default:
      step satisfies never;
      return panic("Unhandled onboarding step");
  }
};

/** The AI step's picture follows the choice: a subscription answers at once,
 *  a key once there is one the provider has not turned down, and nothing
 *  chosen yet answers nothing. */
const AIScene = ({
  choice,
  pictured,
  refusedKey,
}: {
  choice: AIChoice | null;
  pictured: ProviderCredentialDraft;
  refusedKey: string | null;
}) => {
  switch (choice) {
    case null:
      return <UnansweredScene />;
    case "subscription":
      return <SubscriptionScene />;
    case "key":
      return (
        <ProviderScene
          connected={
            isProviderDraftReadyToCheck(pictured) &&
            fingerprintProviderDraft(pictured) !== refusedKey
          }
          provider={pictured.provider}
        />
      );
    default:
      choice satisfies never;
      return panic("Unhandled AI choice");
  }
};
