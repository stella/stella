import { useState } from "react";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { PlusIcon } from "@stll/ui/icons";
import {
  ListEmpty,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import { SettingsPanel } from "@stll/ui/settings";

import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  sellerProfilesOptions,
  sendSellerProfileCommand,
} from "@/lib/organization/seller-profiles";
import type {
  SellerProfile,
  SellerProfileCommand,
  SellerProfileInput,
} from "@/lib/organization/seller-profiles";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SellerProfilesCardShell } from "@/routes/_protected.settings/-organization.billing.pending";
import { SellerLogoRow } from "@/routes/_protected.settings/organization/-components/organization/seller-logo-row";
import { SellerProfileForm } from "@/routes/_protected.settings/organization/-components/organization/seller-profile-form";
import { sellerProfilePatch } from "@/routes/_protected.settings/organization/-components/organization/seller-profile-form.logic";
import { SellerProfileRefusal } from "@/routes/_protected.settings/organization/-components/organization/seller-profile-refusal";
import { SettlementAccountsSection } from "@/routes/_protected.settings/organization/-components/organization/settlement-accounts-section";

type ProfileDialog =
  | { type: "closed" }
  | { type: "create" }
  | { type: "edit"; profile: SellerProfile }
  | { type: "archive"; profile: SellerProfile };

export const SellerProfilesCard = () => {
  const preview = useTimeBillingPreviewEnabled();
  const canUpdate = usePermissions({ organizationSettings: ["update"] });
  const user = useAuthenticatedUser();
  if (!preview || !canUpdate) {
    return null;
  }
  return (
    <SellerProfilesCardBody
      key={user.activeOrganizationId}
      organizationId={user.activeOrganizationId}
    />
  );
};

type SellerProfileRowProps = {
  profile: SellerProfile;
  /** Another change is being saved. */
  busy: boolean;
  onEdit: () => void;
  onSetDefault: () => void;
  onArchive: () => void;
};

const SellerProfileRow = ({
  profile,
  busy,
  onEdit,
  onSetDefault,
  onArchive,
}: SellerProfileRowProps) => {
  const t = useTranslations();
  const actions: readonly EntityAction[] = [
    { label: t("common.edit"), onClick: onEdit },
    ...(profile.isDefault
      ? []
      : [
          {
            label: t("billing.sellerProfiles.setDefault"),
            onClick: onSetDefault,
          },
        ]),
    { label: t("common.archive"), onClick: onArchive },
  ];
  return (
    <EntityActions
      actions={actions}
      disabledReason={busy ? t("common.saving") : undefined}
      label={t("common.actions")}
      render={<ListItem className="relative" surface="pressable" />}
    >
      <ListItemContent>
        <Button
          className="static min-w-0 justify-start after:absolute after:inset-0"
          disabled={busy}
          disabledReason={t("common.saving")}
          onClick={onEdit}
          variant="plain"
        >
          <ListItemTitle>
            <BidiText>{profile.legalName}</BidiText>
          </ListItemTitle>
        </Button>
        <ListItemDescription>
          <BidiText>{profile.defaultCurrency}</BidiText>
          {profile.isDefault && <> · {t("billing.sellerProfiles.default")}</>}
        </ListItemDescription>
      </ListItemContent>
      <ListItemActions className="relative z-10">
        <EntityActionsButton />
      </ListItemActions>
    </EntityActions>
  );
};

const SellerProfilesCardBody = ({
  organizationId,
}: {
  organizationId: string;
}) => {
  const t = useTranslations();
  const query = useInfiniteQuery(sellerProfilesOptions(organizationId));
  const [dialog, setDialog] = useState<ProfileDialog>({ type: "closed" });
  const queryClient = useQueryClient();
  const saveProfile = resourceMutation({
    mutation: "changeSellerProfile",
    queryClient,
    scope: { type: "organization" },
    mutationFn: sendSellerProfileCommand,
  });
  const mutation = useSettingsMutation({
    exceptionScope: (command) => ({
      type: "handler",
      handlerId: `settings.seller-profile.${command.type}`,
    }),
    mutationFn: saveProfile,
    saveOrder: SETTINGS_SAVE_ORDER.sellerProfiles(organizationId),
  });
  const profiles =
    query.data === undefined
      ? []
      : query.data.pages.flatMap((page) => page.items);
  // A dialog keeps the profile it opened with, while a logo write changes the
  // listed one under it; a profile archived meanwhile keeps its opened copy.
  const listed = (opened: SellerProfile) =>
    profiles.find(({ id }) => id === opened.id) ?? opened;
  const close = () => {
    if (!mutation.isPending) {
      setDialog({ type: "closed" });
      mutation.reset();
    }
  };
  const run = async (command: SellerProfileCommand) => {
    if (mutation.isPending) {
      return;
    }
    const result = await Result.tryPromise(async () =>
      mutation.mutateAsync(command),
    );
    if (Result.isOk(result)) {
      setDialog({ type: "closed" });
      mutation.reset();
    }
  };
  const save = async (values: SellerProfileInput) => {
    switch (dialog.type) {
      case "create":
        await run({ type: "create", values });
        return;
      case "edit":
        await run({
          type: "update",
          id: dialog.profile.id,
          values: sellerProfilePatch({
            original: dialog.profile,
            next: values,
          }),
        });
        return;
      case "closed":
      case "archive":
        return;
    }
  };
  const open = (next: ProfileDialog) => {
    mutation.reset();
    setDialog(next);
  };

  return (
    <SellerProfilesCardShell
      action={
        <Button
          onClick={() => open({ type: "create" })}
          disabled={mutation.isPending}
          disabledReason={t("common.saving")}
          size="sm"
          variant="ghost"
        >
          <PlusIcon />
          {t("billing.sellerProfiles.add")}
        </Button>
      }
    >
      {query.isPending && <ListItemSkeleton index={0} />}
      {query.error !== null && (
        <SettingsPanel>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <SellerProfileRefusal error={query.error} />
            <Button
              variant="outline"
              onClick={() => detached(query.refetch(), "seller-profiles.retry")}
            >
              {t("common.retry")}
            </Button>
          </div>
        </SettingsPanel>
      )}
      {mutation.error !== null && dialog.type === "closed" && (
        <SettingsPanel>
          <SellerProfileRefusal error={mutation.error} />
        </SettingsPanel>
      )}
      {query.isSuccess && profiles.length === 0 && (
        <ListEmpty>{t("billing.sellerProfiles.empty")}</ListEmpty>
      )}
      {profiles.map((profile) => (
        <SellerProfileRow
          busy={mutation.isPending}
          key={profile.id}
          onArchive={() => open({ type: "archive", profile })}
          onEdit={() => open({ type: "edit", profile })}
          onSetDefault={() =>
            detached(
              run({ type: "default", id: profile.id }),
              "seller-profiles.default",
            )
          }
          profile={profile}
        />
      ))}
      {query.hasNextPage && (
        <SettingsPanel>
          <Button
            variant="outline"
            disabled={query.isFetchingNextPage}
            disabledReason={t("common.loading")}
            onClick={() =>
              detached(query.fetchNextPage(), "seller-profiles.load-more")
            }
          >
            {t("common.loadMore")}
          </Button>
        </SettingsPanel>
      )}
      <Dialog
        open={dialog.type !== "closed"}
        onOpenChange={(isOpen) => {
          if (!isOpen) {
            close();
          }
        }}
      >
        {dialog.type !== "closed" && (
          <DialogPopup className="max-w-xl">
            <DialogHeader>
              <DialogTitle>
                {dialog.type === "create" && t("billing.sellerProfiles.add")}
                {dialog.type === "archive" && t("common.archive")}
                {dialog.type === "edit" && t("billing.sellerProfiles.edit")}
              </DialogTitle>
            </DialogHeader>
            {mutation.error !== null && (
              <DialogPanel>
                <SellerProfileRefusal error={mutation.error} />
              </DialogPanel>
            )}
            {dialog.type === "archive" ? (
              <>
                <DialogPanel className="flex flex-col gap-4">
                  <p className="text-sm">
                    {t("billing.sellerProfiles.archiveConfirm")}
                  </p>
                  <BidiText>{dialog.profile.legalName}</BidiText>
                </DialogPanel>
                <DialogFooter>
                  <DecisionBar
                    footer
                    cancel={
                      <Button
                        variant="outline"
                        disabled={mutation.isPending}
                        disabledReason={t("common.archiving")}
                        onClick={close}
                      >
                        {t("common.cancel")}
                      </Button>
                    }
                    main={
                      <Button
                        variant="destructive"
                        disabled={mutation.isPending}
                        disabledReason={t("common.archiving")}
                        onClick={() =>
                          detached(
                            run({ type: "archive", id: dialog.profile.id }),
                            "seller-profiles.archive",
                          )
                        }
                      >
                        {t("common.archive")}
                      </Button>
                    }
                  />
                </DialogFooter>
              </>
            ) : (
              <SellerProfileForm
                key={dialog.type === "edit" ? dialog.profile.id : "new"}
                subject={
                  dialog.type === "edit"
                    ? {
                        type: "saved",
                        profile: dialog.profile,
                        logo: (
                          <div className="flex flex-col gap-5">
                            <SellerLogoRow
                              organizationId={organizationId}
                              profileId={dialog.profile.id}
                              logoFormat={listed(dialog.profile).logoFormat}
                            />
                            <SettlementAccountsSection
                              organizationId={organizationId}
                              sellerProfileId={dialog.profile.id}
                              defaultCurrency={dialog.profile.defaultCurrency}
                              sellerCountry={dialog.profile.country}
                            />
                          </div>
                        ),
                      }
                    : { type: "new" }
                }
                pending={mutation.isPending}
                onCancel={close}
                onSubmit={save}
              />
            )}
          </DialogPopup>
        )}
      </Dialog>
    </SellerProfilesCardShell>
  );
};
