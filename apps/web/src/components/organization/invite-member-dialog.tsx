import { useId, useState } from "react";
import type { ComponentProps } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { assignableRoles } from "@stll/permissions";
import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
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
import { useSingleFlight } from "@/hooks/use-single-flight";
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
import {
  refusedAddresses,
  retryableAddresses,
} from "@/lib/organization/send-invitations";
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
  const query = useQuery({
    ...organizationOptions(activeOrganizationId),
    enabled: isOpen,
    staleTime: 0,
  });
  const directory = queryView(query);
  useQueryViewError(directory, "InviteMemberDialog:directory");
  const notes = new Map<string, string>();
  // Who is named here is left out, so an old answer will not do.
  const isCurrent = query.isSuccess && !query.isFetching;
  if (isCurrent && directory.type === "items") {
    const { invitations, members } = directory.items;
    const now = Temporal.Now.instant().epochMilliseconds;
    for (const { email, expiresAt, status } of invitations) {
      // An invitation that ran out keeps its status; the server takes a new one.
      if (status === "pending" && new Date(expiresAt).getTime() > now) {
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
  const flight = useSingleFlight();
  /** Addresses the server will not take, for as long as the list is open. */
  const [refusals, setRefusals] = useState<InviteOutcomes>(new Map());
  const directoryNote = useAddressNote(isOpen);
  const noteOf = (email: string) =>
    refusals.has(email)
      ? t("organization.invitations.outcomeRefused")
      : directoryNote(email);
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
    setRefusals(new Map());
    setRun(null);
  };

  const finish = (outcomes: InviteOutcomes) => {
    const others = [...outcomes].flatMap(([email, { type }]) =>
      type === "invited" ? [] : [email],
    );
    const invited = outcomes.size - others.length;
    const everyoneInvited = others.length === 0;
    if (everyoneInvited) {
      setIsOpen(false);
      start(undefined);
    }
    // While the dialog is open its list says it all.
    if (everyoneInvited || !openNow.current) {
      stellaToast.add(
        everyoneInvited
          ? {
              title: t("organization.invitations.peopleInvited", {
                count: invited,
              }),
              type: "success",
            }
          : {
              description: others.join(", "),
              title: t("organization.invitations.checkThese"),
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
    // Refused before and still the same: not asked for, but not forgotten.
    const refusedAgain = new Map(
      [...refusals].filter(([email]) => taken.addresses.includes(email)),
    );
    detached(
      flight.run(async () => await send(emails, refusedAgain, role)),
      "invite-member-dialog.submit",
    );
  };

  const retryable = run === null ? [] : retryableAddresses(run.outcomes);

  /** Back to the list with everyone not invited yet: the refused addresses in
   *  the field, `email` first, and the rest as they were. */
  const edit = ({ outcomes, role: as }: InviteRun, email: string) => {
    const refused = refusedAddresses(outcomes);
    setRefusals(
      new Map([...outcomes].filter(([, { type }]) => type === "refused")),
    );
    setOpening(inviteDraft());
    setDraft({
      ...inviteDraft(retryableAddresses(outcomes)),
      text: [...new Set([email, ...refused])].join(", "),
    });
    setRole(as);
    setRun(null);
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        setIsOpen(open);
        // A list closed on its way keeps going, and is shown again on return.
        if (run === null || (run.settled && !open)) {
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
              <InviteOutcomeList
                onEdit={run.settled ? (email) => edit(run, email) : undefined}
                outcomes={run.outcomes}
              />
            )}
          </DialogPanel>
          <DialogFooter>
            {run === null ? (
              <DecisionBar
                footer
                cancel={
                  <DialogClose render={<Button variant="outline" />}>
                    {t("common.cancel")}
                  </DialogClose>
                }
                main={
                  <Button
                    disabled={count === 0 && taken.invalid.length === 0}
                    disabledReason={t(
                      "organization.invitations.nobodyToInvite",
                    )}
                    type="submit"
                  >
                    {t("organization.invitations.sendInvitations", {
                      count: Math.max(count, 1),
                    })}
                  </Button>
                }
              />
            ) : (
              <DecisionBar
                footer
                cancel={
                  <DialogClose
                    render={
                      <Button
                        variant={
                          run.settled && retryable.length === 0
                            ? "default"
                            : "outline"
                        }
                      />
                    }
                  >
                    {run.settled ? t("common.done") : t("common.close")}
                  </DialogClose>
                }
                main={
                  (!run.settled || retryable.length > 0) && (
                    <Button
                      loading={!run.settled}
                      onClick={() =>
                        detached(
                          flight.run(
                            async () =>
                              await send(retryable, run.outcomes, run.role),
                          ),
                          "invite-member-dialog.retry",
                        )
                      }
                      type="button"
                    >
                      {run.settled
                        ? t("organization.invitations.retryAddresses", {
                            count: retryable.length,
                          })
                        : t("common.sending")}
                    </Button>
                  )
                }
              />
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
