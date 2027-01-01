import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import {
  useMutation,
  useQuery,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { CONFIRMATION_OTP_LENGTH } from "@stll/api-contract/domain-schemas";
import { Button } from "@stll/ui/button";
import { Collapsible, CollapsiblePanel } from "@stll/ui/collapsible";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  DestructiveActionConfirmation,
  useDestructiveActionConfirmation,
} from "@stll/ui/destructive-action-confirmation";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { ArrowLeftIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import { SettingsPanel, SettingsRow } from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { env } from "@/env";
import { usePermissions } from "@/hooks/use-permissions";
import { setLang } from "@/i18n/client-document-locale";
import { useFormatter } from "@/i18n/formatting-context";
import {
  REGIONAL_FORMAT_LABELS,
  REGIONAL_FORMATS,
  selectLang,
  useI18nStore,
} from "@/i18n/i18n-store";
import { pendingDeletionTasksOptions } from "@/lib/account/queries";
import { endDeletedAccountSession } from "@/lib/account/session-change";
import { createUserUpdateMutation } from "@/lib/account/update-user";
import { api } from "@/lib/api";
import { sessionOptions } from "@/lib/auth-query-options";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { betaFeaturesAvailable } from "@/lib/beta-features";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { CallerFeatureGate } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";
import type { SafeId } from "@/lib/safe-id";
import { toSafeId } from "@/lib/safe-id";
import { TimeZonePicker } from "@/lib/time-zone-picker";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import {
  LOCALE_PREFERENCE_LABELS,
  PROFILE_FIELDS,
  ProfileActivityLine,
  ProfilePageShell,
} from "@/routes/_protected.settings/-account.profile.pending";
import { BetaFeaturesSection } from "@/routes/_protected.settings/-components/account/beta-features-section";
import { ChatTechnicalDetailsRow } from "@/routes/_protected.settings/-components/account/chat-technical-details-row";
import { CheckCitationsWhileWritingRow } from "@/routes/_protected.settings/-components/account/check-citations-while-writing-row";
import { DeletionTaskReassignments } from "@/routes/_protected.settings/-components/account/deletion-task-reassignments";
import type { DeletionTaskGroup } from "@/routes/_protected.settings/-components/account/deletion-task-reassignments";

import {
  currentAccountDeletionReassignments,
  validAccountDeletionReassignments,
} from "./-components/account/deletion-reassignments.logic";
import {
  ProfileChoice,
  ProfileHint,
  ProfileTextField,
} from "./-components/account/profile-controls";
import { ProfileLanguagePicker } from "./-components/account/profile-language-picker";
import { SettingsFoldTrigger } from "./-components/settings-fold";

function ProfileActivityLink() {
  const allowed = usePermissions({ chat: ["create"] });
  return allowed ? (
    <SettingsPanel inset="flush">
      <Link
        className="hover:bg-muted-subtle focus-visible:ring-ring block rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset"
        to="/settings/account/activity"
      >
        <ProfileActivityLine />
      </Link>
    </SettingsPanel>
  ) : null;
}

/** The profile page: its shell (`ProfilePageShell`) with the live forms. */
export function ProfilePage() {
  const { data: session } = useSuspenseQuery(sessionOptions);
  const user = session?.user;

  return <ProfilePageBody key={user?.id} />;
}

/** One profile field; the page reads the session once and hands each its value. */
function ProfileField({
  name,
  savedValue,
}: {
  name: keyof typeof PROFILE_FIELDS;
  savedValue: string;
}) {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const field = PROFILE_FIELDS[name];
  // Each field sends its own save at once: a save writes only its field, and
  // nothing waits behind another save while the signed-in account can change.
  const saveField = createUserUpdateMutation({
    queryClient,
    owner: { userId: user.id, organizationId: user.activeOrganizationId },
    input: (value: string) => ({ [name]: value }),
  });
  const update = useMutation({
    mutationFn: saveField,
    onSuccess: async (_data, value) => {
      // The confirmed value stands even if the session read below fails.
      queryClient.setQueryData(sessionOptions.queryKey, (current) =>
        current?.user.id === user.id
          ? { ...current, user: { ...current.user, [name]: value } }
          : current,
      );
      await queryClient.invalidateQueries({
        queryKey: sessionOptions.queryKey,
      });
    },
    onError: (error) => notifyUserError(error, t("errors.actionFailed")),
  });
  const placeholder = {
    name: undefined,
    preferredName: t("settings.account.preferredNamePlaceholder"),
    wordEditShortcut: t("settings.account.wordEditShortcutPlaceholder"),
  }[name];
  const fieldState = () => {
    switch (update.status) {
      case "idle":
        return { type: "ready" } as const;
      case "pending":
        return {
          type: "pending",
          value: update.variables,
          label: t("common.saving"),
        } as const;
      case "error":
        return {
          type: "error",
          value: update.variables,
          onEdit: update.reset,
          message: t("errors.actionFailed"),
        } as const;
      case "success":
        return {
          type: "saved",
          label:
            name === "name"
              ? t("settings.account.displayNameSaved")
              : t("settings.account.wordEditIdentitySaved"),
        } as const;
      default:
        update satisfies never;
        return panic("Unknown profile field save status");
    }
  };
  return (
    <ProfileTextField
      controlId={field.controlId}
      title={t(field.title)}
      description={t(field.description)}
      value={savedValue}
      maxLength={name === "wordEditShortcut" ? 16 : 120}
      placeholder={placeholder}
      requiredMessage={
        name === "name" ? t("settings.account.displayNameRequired") : undefined
      }
      state={fieldState()}
      onSave={update.mutateAsync}
    />
  );
}

function ProfilePageBody() {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const authenticatedUser = useAuthenticatedUser();
  const { data: session } = useSuspenseQuery(sessionOptions);
  const deletionPhrase = t("settings.account.deleteAccountConfirmationPhrase");
  const deleteAccountConfirmation =
    useDestructiveActionConfirmation(deletionPhrase);
  const storedTz = session?.user.timezoneId ?? "UTC";
  // Jurisdiction suggestions are optional: the profile renders without them.
  const organizationSettings = queryView(
    useQuery(
      organizationSettingsOptions({
        organizationId: authenticatedUser.activeOrganizationId,
        userId: authenticatedUser.id,
      }),
    ),
  );
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [otpCode, setOtpCode] = useState("");
  const [otpError, setOtpError] = useState<string | null>(null);
  const [step, setStep] = useState<"loading" | "tasks" | "confirm" | "otp">(
    "loading",
  );
  const [reassignments, setReassignments] = useState<
    Record<string, string | null>
  >({});
  const deleteDialog = useRef<HTMLDivElement>(null);
  // Where no field of the next step takes the focus, the dialog does, once it
  // carries that step's title.
  const goToStep = (next: typeof step) => {
    const before = document.activeElement;
    flushSync(() => setStep(next));
    const { activeElement } = document;
    if (
      activeElement === before ||
      deleteDialog.current?.contains(activeElement) !== true
    ) {
      deleteDialog.current?.focus();
    }
  };

  const {
    data: pendingTasksData,
    error: pendingTasksError,
    isFetching: isPendingTasksFetching,
    refetch: refetchPendingTasks,
  } = useQuery({
    ...pendingDeletionTasksOptions(authenticatedUser.id),
    enabled: isDeleteDialogOpen,
  });

  const sendOtpMutation = useMutation({
    mutationFn: async () => {
      setOtpError(null);
      // Deleting an account is never an automation capability.
      return await invokeAppOnlyWrite("account.delete.send-otp", async () =>
        unwrapApiResponse(await api.me.delete["send-otp"].post()),
      );
    },
    onSuccess: () => {
      goToStep("otp");
      stellaToast.add({
        title: t("settings.account.otpSentSuccess"),
        type: "success",
      });
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : t("errors.actionFailed");
      setOtpError(msg);
    },
  });

  const verifyDeleteMutation = useMutation({
    mutationFn: async (payload: {
      code: string;
      reassignments?: {
        entityId: SafeId<"entity">;
        reassignedUserId: string;
      }[];
    }) => {
      setOtpError(null);
      // Named before the delete: afterwards the session may name no one.
      const deletedUserId = authenticatedUser.id;
      await invokeAppOnlyWrite("account.delete.verify", async () =>
        unwrapApiResponse(await api.me.delete.verify.post(payload)),
      );
      return { deletedUserId };
    },
    onSuccess: async ({ deletedUserId }) => {
      stellaToast.add({
        title: t("settings.account.deleteAccountSuccess"),
        type: "success",
      });
      await endDeletedAccountSession(deletedUserId);
      window.location.href = "/auth";
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : t("errors.actionFailed");
      setOtpError(msg);
    },
  });

  const updateTimezone = useMutation({
    mutationFn: createUserUpdateMutation({
      queryClient,
      owner: {
        userId: authenticatedUser.id,
        organizationId: authenticatedUser.activeOrganizationId,
      },
      input: (timezoneId: string) => ({ timezoneId }),
    }),
    onSuccess: async () => {
      stellaToast.add({
        title: t("settings.account.timezoneSaved"),
        type: "success",
      });
      await queryClient.invalidateQueries({
        queryKey: sessionOptions.queryKey,
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
    },
  });

  const activeTasks = pendingTasksData ? pendingTasksData.tasks : [];
  const activeTaskMembers = pendingTasksData ? pendingTasksData.members : [];
  const activeTaskGroups: DeletionTaskGroup[] = [];
  const activeTaskGroupsByWorkspace = new Map<string, DeletionTaskGroup>();
  for (const task of activeTasks) {
    let group = activeTaskGroupsByWorkspace.get(task.workspaceId);
    if (!group) {
      group = {
        workspaceId: task.workspaceId,
        workspaceName: task.workspaceName,
        tasks: [],
        members: activeTaskMembers.filter(
          (member) => member.workspaceId === task.workspaceId,
        ),
      };
      activeTaskGroupsByWorkspace.set(task.workspaceId, group);
      activeTaskGroups.push(group);
    }
    group.tasks.push(task);
  }
  const handover = {
    tasks: activeTasks,
    members: activeTaskMembers,
    reassignments,
  };
  const currentReassignments = currentAccountDeletionReassignments(handover);
  const selectedTaskReassignmentsAreValid =
    validAccountDeletionReassignments(handover);
  let dialogStep:
    "loading" | "tasks" | "confirm" | "otp" | "pendingTasksError" = step;
  if (step === "loading" && pendingTasksError) {
    dialogStep = "pendingTasksError";
  }
  if (step === "loading" && pendingTasksData && !pendingTasksError) {
    dialogStep = activeTasks.length > 0 ? "tasks" : "confirm";
  }
  const pendingTasksErrorMessage =
    pendingTasksError instanceof Error
      ? pendingTasksError.message
      : t("errors.actionFailed");
  const dialogTitle =
    dialogStep === "tasks"
      ? t("settings.account.deleteAccountTasksTitle")
      : t("settings.account.deleteAccountTitle");
  const resolveDialogDescription = () => {
    if (dialogStep === "tasks") {
      return t("settings.account.deleteAccountTasksDescription");
    }
    if (dialogStep === "otp") {
      return t("settings.account.deleteAccountOtpDescription");
    }
    return <AccountDeletionConsequences />;
  };

  const resolveDeleteAccountDisabledReason = () => {
    if (sendOtpMutation.isPending) {
      return t("common.sending");
    }
    if (dialogStep === "loading") {
      return t("common.loading");
    }
    if (dialogStep === "pendingTasksError") {
      return t("common.loadFailed");
    }
    if (!deleteAccountConfirmation.confirmed) {
      return t("common.typeWordsToConfirm", { words: deletionPhrase });
    }
    return t("settings.account.checkTaskReassignments");
  };

  const renderDeletionButton = () =>
    dialogStep === "otp" ? (
      <Button
        variant="destructive"
        onClick={() =>
          verifyDeleteMutation.mutate({
            code: otpCode,
            reassignments: Object.entries(reassignments).flatMap(
              ([entityId, reassignedUserId]) =>
                reassignedUserId
                  ? [
                      {
                        entityId: toSafeId<"entity">(entityId),
                        reassignedUserId,
                      },
                    ]
                  : [],
            ),
          })
        }
        disabled={
          otpCode.length !== CONFIRMATION_OTP_LENGTH ||
          verifyDeleteMutation.isPending
        }
        disabledReason={
          verifyDeleteMutation.isPending
            ? t("common.deleting")
            : t("common.enterVerificationCode")
        }
        loading={verifyDeleteMutation.isPending}
      >
        {t("settings.account.confirmDelete")}
      </Button>
    ) : (
      <Button
        variant="destructive"
        onClick={() => sendOtpMutation.mutate()}
        disabled={
          sendOtpMutation.isPending ||
          dialogStep !== "confirm" ||
          !deleteAccountConfirmation.confirmed ||
          !selectedTaskReassignmentsAreValid
        }
        disabledReason={resolveDeleteAccountDisabledReason()}
        loading={sendOtpMutation.isPending}
      >
        {t("settings.account.sendOtpCode")}
      </Button>
    );

  return (
    <ProfilePageShell
      activity={env.VITE_FEATURE_USAGE && <ProfileActivityLink />}
      betaFeatures={betaFeaturesAvailable() && <BetaFeaturesSection />}
      chatPreferences={<ChatTechnicalDetailsRow />}
      deleteAccount={
        <DeleteAccountRow onOpen={() => setIsDeleteDialogOpen(true)} />
      }
      displayName={
        <ProfileField name="name" savedValue={session?.user.name ?? ""} />
      }
      language={<ProfileLanguage />}
      localePreferences={<LocalePreferences />}
      timeZone={
        <ProfileTimeZone>
          <TimeZonePicker
            variant="row"
            id="timezone-select"
            label={t("settings.organization.timeZone.title")}
            disabled={updateTimezone.isPending}
            jurisdictionCountries={
              organizationSettings.type === "items"
                ? organizationSettings.items.practiceJurisdictions.map(
                    ({ countryCode }) => countryCode,
                  )
                : []
            }
            onValueChange={(tz) => {
              if (tz !== storedTz) {
                updateTimezone.mutate(tz);
              }
            }}
            value={storedTz}
          />
        </ProfileTimeZone>
      }
      documentPreferences={
        <>
          <ProfileField
            name="preferredName"
            savedValue={session?.user.preferredName ?? ""}
          />
          <ProfileField
            name="wordEditShortcut"
            savedValue={session?.user.wordEditShortcut ?? ""}
          />
          <CallerFeatureGate feature={CALLER_FEATURE.citationCheck}>
            {() => <CheckCitationsWhileWritingRow />}
          </CallerFeatureGate>
        </>
      }
    >
      <Dialog
        open={isDeleteDialogOpen}
        onOpenChange={(open) => {
          if (!open) {
            setIsDeleteDialogOpen(false);
            setOtpCode("");
            setOtpError(null);
            setReassignments({});
            setStep("loading");
            deleteAccountConfirmation.reset();
          }
        }}
      >
        {/* Every step has Cancel, so there is no second way out in the corner. */}
        <DialogPopup ref={deleteDialog} showCloseButton={false}>
          <DialogFormState
            dirty={otpCode !== "" || Object.keys(reassignments).length > 0}
            onDiscard={() => {
              setOtpCode("");
              setReassignments({});
            }}
            submitting={
              sendOtpMutation.isPending || verifyDeleteMutation.isPending
            }
          />
          <DialogHeader>
            <div className="flex items-center">
              {dialogStep === "confirm" && activeTasks.length > 0 && (
                <Button
                  aria-label={t("common.back")}
                  className="-ms-2"
                  disabled={sendOtpMutation.isPending}
                  disabledReason={t("common.sending")}
                  onClick={() => {
                    setOtpError(null);
                    goToStep("loading");
                  }}
                  size="icon"
                  variant="ghost"
                >
                  <DirectionalIcon className="size-4" icon={ArrowLeftIcon} />
                </Button>
              )}
              <DialogTitle>
                <span className="leading-snug">{dialogTitle}</span>
              </DialogTitle>
            </div>
            <DialogDescription>{resolveDialogDescription()}</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {/* The field stands as near the buttons as in the other typed
                confirmations. */}
            <div className="-mb-2 flex flex-col gap-4">
              {otpError && (
                <div className="border-destructive/20 bg-destructive/10 text-destructive-foreground rounded-lg border p-3 text-sm">
                  {otpError}
                </div>
              )}
              {dialogStep === "loading" && (
                <div className="flex justify-center py-4">
                  <Loader
                    className="size-6"
                    label={t("common.loading")}
                    size="sm"
                  />
                </div>
              )}
              {dialogStep === "pendingTasksError" && (
                <div className="flex flex-col items-start gap-3">
                  <div className="border-destructive/20 bg-destructive/10 text-destructive-foreground rounded-lg border p-3 text-sm">
                    {pendingTasksErrorMessage}
                  </div>
                  <Button
                    loading={isPendingTasksFetching}
                    variant="outline"
                    onClick={() => {
                      // The button leaves once the tasks are there.
                      deleteDialog.current?.focus();
                      detached(
                        refetchPendingTasks(),
                        "settings-account-profile.refetch-pending-tasks",
                      );
                    }}
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              )}
              {dialogStep === "tasks" && (
                <DeletionTaskReassignments
                  groups={activeTaskGroups}
                  onReassignmentsChange={setReassignments}
                  reassignments={currentReassignments}
                />
              )}
              {dialogStep === "confirm" && (
                <DestructiveActionConfirmation
                  autoFocus
                  confirmation={deletionPhrase}
                  // The phrase stays on one line, also on a phone.
                  label={t("common.typeWordsToConfirm", {
                    words: deletionPhrase.replaceAll(" ", "\u00A0"),
                  })}
                  onValueChange={(value) => {
                    // Copied out of the label it brings its hard spaces, and
                    // a full stop after a sentence is no mistake.
                    const typed = value.replaceAll("\u00A0", " ");
                    deleteAccountConfirmation.onValueChange(
                      typed === `${deletionPhrase}.` ? deletionPhrase : typed,
                    );
                  }}
                  phrase="in-label"
                  value={deleteAccountConfirmation.value}
                />
              )}
              {dialogStep === "otp" && (
                <div className="flex flex-col gap-2">
                  <Label htmlFor="otp-input">
                    {t("settings.account.enterOtp")}
                  </Label>
                  <Input
                    // On a touch screen it would open a keyboard over the text.
                    autoFocus={!window.matchMedia("(pointer: coarse)").matches}
                    dir="ltr"
                    id="otp-input"
                    placeholder="123456"
                    maxLength={CONFIRMATION_OTP_LENGTH}
                    inputMode="numeric"
                    pattern="[0-9]*"
                    value={otpCode}
                    onChange={(e) =>
                      setOtpCode(e.target.value.replace(/\D/gu, ""))
                    }
                    className="max-w-[200px] text-center text-lg tracking-widest"
                  />
                </div>
              )}
            </div>
          </DialogPanel>
          <DialogFooter>
            <DecisionBar
              footer
              cancel={
                <Button
                  variant="outline"
                  onClick={() => {
                    setIsDeleteDialogOpen(false);
                    setOtpCode("");
                    setOtpError(null);
                    setReassignments({});
                    setStep("loading");
                    deleteAccountConfirmation.reset();
                  }}
                  disabled={
                    sendOtpMutation.isPending || verifyDeleteMutation.isPending
                  }
                  disabledReason={
                    sendOtpMutation.isPending
                      ? t("common.sending")
                      : t("common.deleting")
                  }
                >
                  {t("common.cancel")}
                </Button>
              }
              main={
                dialogStep === "tasks" ? (
                  <Button
                    onClick={() => {
                      // What goes on is what the pickers show.
                      setReassignments(currentReassignments);
                      goToStep("confirm");
                    }}
                  >
                    {t("onboarding.continue")}
                  </Button>
                ) : (
                  renderDeletionButton()
                )
              }
            />
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </ProfilePageShell>
  );
}

/** What goes, what stays, what to do first. */
const AccountDeletionConsequences = () => {
  const t = useTranslations();
  const b = (chunks: React.ReactNode) => (
    <strong className="font-medium">{chunks}</strong>
  );
  return (
    <>
      <span className="text-foreground block">
        {t.rich("settings.account.deleteAccountConfirmDescription", { b })}
      </span>
      <span className="text-foreground mt-2 block">
        {t.rich("settings.account.deleteAccountKeptInMatters", { b })}
      </span>
      <span className="text-foreground mt-2 block">
        {t("settings.account.deleteAccountWarningExplanation")}
      </span>
    </>
  );
};

function DeleteAccountRow({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations();
  const warning = t("settings.account.deleteAccountWarning");
  return (
    <SettingsRow
      title={
        <ProfileHint
          title={t("settings.account.deleteAccount")}
          detail={warning}
        />
      }
      description={t("common.cannotBeUndone")}
      control="end"
    >
      <Button
        className="relative -end-2.5"
        variant="destructive-ghost"
        size="sm"
        onClick={onOpen}
        aria-haspopup="dialog"
      >
        {t("common.delete")}
      </Button>
    </SettingsRow>
  );
}

function ProfileTimeZone({ children }: { children: React.ReactNode }) {
  const t = useTranslations();
  const detail = t("settings.account.timezoneDescription");
  return (
    <SettingsRow
      control="value"
      title={
        <ProfileHint
          title={t("settings.organization.timeZone.title")}
          detail={detail}
        />
      }
    >
      {children}
    </SettingsRow>
  );
}

const ProfileLanguage = () => {
  const queryClient = useQueryClient();
  const t = useTranslations();
  const lang = useI18nStore(selectLang);
  const label = t(LOCALE_PREFERENCE_LABELS.language);
  return (
    <SettingsRow control="value" title={label}>
      <ProfileLanguagePicker
        id="language-select"
        label={label}
        onValueChange={(value) =>
          detached(
            setLang(queryClient, value),
            "settings-account-profile.set-lang",
          )
        }
        value={lang}
      />
    </SettingsRow>
  );
};
const LocalePreferences = () => {
  const t = useTranslations();
  const format = useFormatter();
  const regionalFormat = useI18nStore((s) => s.regionalFormat);
  const setRegionalFormat = useI18nStore((s) => s.setRegionalFormat);
  const calendar = useI18nStore((s) => s.calendar);
  const setCalendar = useI18nStore((s) => s.setCalendar);
  const weekStart = useI18nStore((s) => s.weekStart);
  const setWeekStart = useI18nStore((s) => s.setWeekStart);
  const numberingSystem = useI18nStore((s) => s.numberingSystem);
  const setNumberingSystem = useI18nStore((s) => s.setNumberingSystem);

  // The calendar select collapses "auto" to its resolved value because it has
  // no Auto option; the numbering select binds to the raw store value so its
  // own Auto option can round-trip.
  const activeCalendar = calendar === "auto" ? "gregory" : calendar;

  const formats = [
    { value: "auto", label: t("appearance.regionalFormatAuto") },
    ...REGIONAL_FORMATS.map((value) => ({
      value,
      label: REGIONAL_FORMAT_LABELS[value],
    })),
  ] as const;
  const calendars = [
    { value: "gregory", label: t("appearance.calendarGregorian") },
    {
      value: "islamic-umalqura",
      label: t("appearance.calendarHijri"),
    },
  ] as const;
  const starts = [
    { value: "auto", label: t("appearance.weekStartAuto") },
    { value: "saturday", label: t("appearance.weekStartSaturday") },
    { value: "sunday", label: t("appearance.weekStartSunday") },
    { value: "monday", label: t("appearance.weekStartMonday") },
  ] as const;
  const numbers = [
    { value: "auto", label: t("appearance.numbersAuto") },
    { value: "latn", label: t("appearance.numbersWestern") },
    { value: "arab", label: t("appearance.numbersEastern") },
  ] as const;
  const summary = (
    options: readonly { value: string; label: string }[],
    selected: string,
  ) =>
    selected === "auto"
      ? undefined
      : options.find((item) => item.value === selected)?.label;
  const custom = [
    summary(formats, regionalFormat),
    summary(calendars, calendar),
    summary(starts, weekStart),
    summary(numbers, numberingSystem),
  ].filter((value) => value !== undefined);
  return (
    <SettingsPanel inset="flush">
      <Collapsible>
        <SettingsFoldTrigger
          label={t("settings.account.datesAndNumbers")}
          status={
            <TruncatedText className="max-w-1/2 min-w-0 font-normal">
              {custom.length
                ? format.list(custom)
                : t("appearance.regionalFormatAuto")}
            </TruncatedText>
          }
        />
        <CollapsiblePanel hiddenUntilFound>
          <ul className="divide-border divide-y border-t">
            <ProfileChoice
              controlId="regional-format-select"
              title={t(LOCALE_PREFERENCE_LABELS.regionalFormat)}
              value={regionalFormat}
              options={formats}
              onChange={setRegionalFormat}
            />
            <ProfileChoice
              controlId="calendar-select"
              title={t(LOCALE_PREFERENCE_LABELS.calendar)}
              value={activeCalendar}
              options={calendars}
              onChange={setCalendar}
            />
            <ProfileChoice
              controlId="week-start-select"
              title={t(LOCALE_PREFERENCE_LABELS.weekStart)}
              value={weekStart}
              options={starts}
              onChange={setWeekStart}
            />
            <ProfileChoice
              controlId="numbers-select"
              title={t(LOCALE_PREFERENCE_LABELS.numbers)}
              value={numberingSystem}
              options={numbers}
              onChange={setNumberingSystem}
            />
          </ul>
        </CollapsiblePanel>
      </Collapsible>
    </SettingsPanel>
  );
};
