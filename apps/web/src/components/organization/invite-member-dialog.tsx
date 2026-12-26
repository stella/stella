import { useId, useState } from "react";
import type { ComponentProps } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { assignableRoles } from "@stll/permissions";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "@stll/ui/dialog";
import { useLatest } from "@stll/ui/effects";
import { Field, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { stellaToast } from "@stll/ui/toast";

import { InviteAddressField } from "@/components/organization/invite-address-field";
import {
  INVITE_MEMBER_BUTTON_SIZE,
  INVITE_MEMBER_BUTTON_VARIANT,
  InviteMemberTriggerContent,
} from "@/components/organization/invite-member-trigger.pending";
import { InviteOutcomeList } from "@/components/organization/invite-outcome-list";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import type { Role } from "@/lib/auth-client";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { roleTranslationKeys } from "@/lib/organization/consts";
import {
  inviteDraft,
  takeInviteText,
} from "@/lib/organization/invite-addresses.logic";
import { useSendInvitations } from "@/lib/organization/mutations";
import { organizationOptions } from "@/lib/organization/queries";
import {
  defaultInviteRole,
  roleAssignmentOptions,
} from "@/lib/organization/role-assignment.logic";
import { unsentAddresses } from "@/lib/organization/send-invitations";
import type { InviteOutcomes } from "@/lib/organization/send-invitations";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type InviteMemberDialogProps = {
  buttonLabel?: string;
  buttonSize?: ComponentProps<typeof Button>["size"];
  buttonVariant?: ComponentProps<typeof Button>["variant"];
  description?: string;
  onInvited?: () => void;
  showIcon?: boolean;
  /**
   * Text the dialog opens with in its address field (what the reader typed
   * into a search), used only when it is an email address.
   */
  suggestedEmail?: string | undefined;
};

export const InviteMemberDialog = (props: InviteMemberDialogProps) => {
  const currentUserRoleQuery = useQuery({
    ...roleOptions,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const currentUserRoleView = queryView(currentUserRoleQuery);
  useQueryViewError(currentUserRoleView, "InviteMemberDialog:query");
  const currentUserRole =
    currentUserRoleView.type === "items"
      ? currentUserRoleView.items
      : undefined;
  if (currentUserRoleQuery.status !== "success") {
    return <QueryViewFeedback view={currentUserRoleView} />;
  }
  const defaultRole =
    currentUserRole === undefined
      ? undefined
      : defaultInviteRole(assignableRoles(currentUserRole));
  if (currentUserRole === undefined || defaultRole === undefined) {
    return null;
  }
  return (
    <InviteMemberForm
      key={currentUserRole}
      {...props}
      currentUserRole={currentUserRole}
      defaultRole={defaultRole}
    />
  );
};

type InviteMemberFormProps = InviteMemberDialogProps & {
  currentUserRole: Role;
  defaultRole: Role;
};

/** A list on its way: what the server has said about each address so far. */
type InviteRun = { outcomes: InviteOutcomes; role: Role; settled: boolean };

/** Who needs no invitation, read when the dialog opens. The server has the
 *  last word, so a list that cannot be read only costs the early hint. */
const useAddressNote = (isOpen: boolean) => {
  const t = useTranslations();
  const { activeOrganizationId } = useAuthenticatedUser();
  const directory = queryView(
    useQuery({
      ...organizationOptions(activeOrganizationId),
      enabled: isOpen,
    }),
  );
  useQueryViewError(directory, "InviteMemberDialog:directory");
  const notes = new Map<string, string>();
  if (directory.type === "items") {
    const { invitations, members } = directory.items;
    for (const { email, status } of invitations) {
      if (status === "pending") {
        notes.set(
          email.toLowerCase(),
          t("organization.invitations.alreadyInvited"),
        );
      }
    }
    for (const { user } of members) {
      notes.set(
        user.email.toLowerCase(),
        t("organization.invitations.alreadyMember"),
      );
    }
  }
  return (email: string) => notes.get(email);
};

const InviteMemberForm = ({
  buttonLabel,
  buttonSize = INVITE_MEMBER_BUTTON_SIZE,
  buttonVariant = INVITE_MEMBER_BUTTON_VARIANT,
  description,
  currentUserRole,
  defaultRole,
  onInvited,
  showIcon = true,
  suggestedEmail,
}: InviteMemberFormProps) => {
  const t = useTranslations();
  const [isOpen, setIsOpen] = useState(false);
  const openNow = useLatest(isOpen);
  const [opening, setOpening] = useState(() => inviteDraft());
  const [draft, setDraft] = useState(opening);
  const [role, setRole] = useState(defaultRole);
  const [run, setRun] = useState<InviteRun | null>(null);
  const sendInvitations = useSendInvitations();
  const noteOf = useAddressNote(isOpen);
  const roles = roleAssignmentOptions(currentUserRole).map(({ value }) => ({
    label: t(roleTranslationKeys[value].labelKey),
    value,
  }));

  // Text still being typed counts, as it does when the list is sent.
  const taken = takeInviteText(draft, draft.text);
  const invitable = (addresses: readonly string[]) =>
    addresses.filter((email) => noteOf(email) === undefined);
  const count = invitable(taken.addresses).length;
  const dirty =
    run === null &&
    (role !== defaultRole ||
      draft.text.trim() !== "" ||
      draft.addresses.join(",") !== opening.addresses.join(","));

  const start = (from: string | undefined) => {
    const read = takeInviteText(inviteDraft(), from ?? "");
    const next = inviteDraft(read.invalid.length > 0 ? [] : read.addresses);
    setOpening(next);
    setDraft(next);
    setRole(defaultRole);
    setRun(null);
  };

  const finish = (outcomes: InviteOutcomes) => {
    const unsent = unsentAddresses(outcomes);
    const invited = [...outcomes.values()].filter(
      ({ type }) => type === "invited",
    ).length;
    const everyoneInvited = invited === outcomes.size;
    if (everyoneInvited) {
      setIsOpen(false);
      start(undefined);
    }
    // While the dialog is open its list says it all.
    if (everyoneInvited || !openNow.current) {
      stellaToast.add(
        unsent.length === 0
          ? {
              title: t("organization.invitations.peopleInvited", {
                count: invited,
              }),
              type: "success",
            }
          : {
              description: unsent.join(", "),
              title: t("organization.invitations.peopleNotInvited", {
                count: unsent.length,
              }),
              type: "warning",
            },
      );
    }
    if (invited > 0) {
      onInvited?.();
    }
  };

  const send = async (
    emails: readonly string[],
    before: InviteOutcomes,
    as: Role,
  ) => {
    const withBefore = (outcomes: InviteOutcomes): InviteOutcomes =>
      new Map([...before, ...outcomes]);
    const outcomes = withBefore(
      await sendInvitations.mutateAsync({
        emails,
        onProgress: (progress) =>
          setRun({
            outcomes: withBefore(progress),
            role: as,
            settled: false,
          }),
        role: as,
      }),
    );
    setRun({ outcomes, role: as, settled: true });
    finish(outcomes);
  };

  const submit = () => {
    setDraft(taken);
    const emails = invitable(taken.addresses);
    if (run !== null || taken.invalid.length > 0 || emails.length === 0) {
      return;
    }
    detached(send(emails, new Map(), role), "invite-member-dialog.submit");
  };

  const unsent = run === null ? [] : unsentAddresses(run.outcomes);

  return (
    <Dialog
      onOpenChange={(open) => {
        setIsOpen(open);
        // A list still on its way keeps going, and is shown again on return.
        if (run === null || run.settled) {
          start(open ? suggestedEmail : undefined);
        }
      }}
      open={isOpen}
    >
      <DialogTrigger
        render={<Button size={buttonSize} variant={buttonVariant} />}
      >
        <InviteMemberTriggerContent
          label={buttonLabel ?? t("common.invite")}
          showIcon={showIcon}
        />
      </DialogTrigger>
      <DialogPopup>
        <Form
          dirty={dirty}
          layout="sections"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t("organization.invitations.invitePeople")}
            </DialogTitle>
            <DialogDescription>
              {description ??
                t("organization.invitations.invitePeopleDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            {run === null ? (
              <>
                <AddressSection
                  draft={draft}
                  noteOf={noteOf}
                  onDraftChange={setDraft}
                />
                <Field>
                  <FieldLabel>
                    {t("organization.invitations.roleForAll")}
                  </FieldLabel>
                  <Select
                    items={roles}
                    onValueChange={(value) => {
                      if (value) {
                        setRole(value);
                      }
                    }}
                    value={role}
                  >
                    <SelectTrigger>
                      <SelectValue placeholder={t("common.selectARole")} />
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {roles.map((item) => (
                        <SelectItem key={item.value} value={item.value}>
                          {item.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              </>
            ) : (
              <InviteOutcomeList outcomes={run.outcomes} />
            )}
          </DialogPanel>
          <DialogFooter>
            {run === null ? (
              <>
                <DialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </DialogClose>
                <Button
                  disabled={count === 0 && taken.invalid.length === 0}
                  disabledReason={t("organization.invitations.nobodyToInvite")}
                  type="submit"
                >
                  {t("organization.invitations.sendInvitations", {
                    count: Math.max(count, 1),
                  })}
                </Button>
              </>
            ) : (
              <>
                <DialogClose
                  render={
                    <Button
                      variant={
                        run.settled && unsent.length === 0
                          ? "default"
                          : "outline"
                      }
                    />
                  }
                >
                  {run.settled ? t("common.done") : t("common.close")}
                </DialogClose>
                {(!run.settled || unsent.length > 0) && (
                  <Button
                    loading={!run.settled}
                    onClick={() =>
                      detached(
                        send(unsent, run.outcomes, run.role),
                        "invite-member-dialog.retry",
                      )
                    }
                    type="button"
                  >
                    {run.settled
                      ? t("organization.invitations.retryAddresses", {
                          count: unsent.length,
                        })
                      : t("common.sending")}
                  </Button>
                )}
              </>
            )}
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};

const AddressSection = (
  props: Pick<
    ComponentProps<typeof InviteAddressField>,
    "draft" | "noteOf" | "onDraftChange"
  >,
) => {
  const t = useTranslations();
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>
        {t("organization.invitations.emailAddressesLabel")}
      </Label>
      <InviteAddressField {...props} id={id} />
    </div>
  );
};
