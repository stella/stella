import { useState } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { ContactType } from "@stll/api-contract";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { ContactMark } from "@stll/ui/contact-mark";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "@stll/ui/dialog";
import { Heading } from "@stll/ui/heading";
import { LockIcon, PlusIcon, TrashIcon, XIcon } from "@stll/ui/icons";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Skeleton } from "@stll/ui/skeleton";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  CONTACT_PICKER_SUGGESTIONS,
  ContactPicker,
} from "@/components/contact-picker";
import { MATTER_INFO_ICON_SLOT_CLASS } from "@/components/workspaces/matter-info-layout";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { useCreateContact } from "@/lib/contacts/mutations";
import { contactsKeys } from "@/lib/contacts/queries";
import { detached } from "@/lib/detached";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { useVisibleData } from "@/lib/errors/use-visible-data";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { workspaceContactsQueryRoot } from "@/lib/resource-query-roots.logic";
import { toSafeId } from "@/lib/safe-id";
import { useUpdateWorkspace } from "@/lib/workspaces/mutations";
import {
  PARTY_ROLE_LABEL_KEYS,
  PARTY_ROLES,
  toPartyRole,
} from "@/lib/workspaces/party-roles";
import type { PartyRole } from "@/lib/workspaces/party-roles";
import { workspaceOptions, workspacesKeys } from "@/lib/workspaces/queries";
import { workspaceContactsOptions } from "@/lib/workspaces/queries/workspace-contacts";

type PartiesSectionProps = {
  workspaceId: string;
};

export const PartiesSection = ({ workspaceId }: PartiesSectionProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const workspaceQuery = useQuery(workspaceOptions(workspaceId));
  const workspace = useVisibleData(
    workspaceOptions(workspaceId).queryKey,
    workspaceQuery,
  );
  const updateWorkspace = useUpdateWorkspace();
  const createContact = useCreateContact();

  const createOnce = useSingleFlight();
  const createAndSetClient = (
    name: string,
    type: ContactType,
    settled: () => void,
  ) => {
    createContact.mutate(
      { type, displayName: name },
      {
        onSettled: settled,
        onSuccess: (contact) => {
          detached(
            queryClient.invalidateQueries({
              queryKey: contactsKeys.all,
            }),
            "parties-section.invalidate",
          );
          handleSetClient({ id: contact.id, displayName: name });
        },
      },
    );
  };
  const handleCreateAndSetClient = (name: string, type: ContactType) => {
    detached(
      createOnce.runSettled((settled) =>
        createAndSetClient(name, type, settled),
      ),
      "parties-section.create-client",
    );
  };

  const handleSetClient = (contact: { id: string; displayName: string }) => {
    if (!workspace) {
      return;
    }
    updateWorkspace.mutate(
      {
        workspaceId,
        update: {
          type: "clientId",
          value: contact.id,
          expectedClientId: workspace.client?.id ?? null,
        },
      },
      {
        onSuccess: () => {
          stellaToast.add({
            title: t("success.clientUpdated"),
            type: "success",
          });
          detached(
            queryClient.invalidateQueries({
              queryKey: workspacesKeys.byId(workspaceId),
            }),
            "parties-section.invalidate",
          );
        },
      },
    );
  };

  if (!workspace) {
    return null;
  }

  const { client } = workspace;
  const personalSection = !client ? (
    <div className="flex flex-col p-3">
      <section className="bg-muted-subtle flex flex-col gap-2 rounded-md border p-3">
        <div className="flex items-center gap-2">
          <LockIcon className="text-muted-foreground size-4" />
          <Heading level={3} variant="label">
            {t("workspaces.parties.personalLabel")}
          </Heading>
        </div>
        <p className="text-muted-foreground text-sm">
          {t("workspaces.parties.personalDescription")}
        </p>
        <PromoteDialog workspaceId={workspaceId} />
      </section>
    </div>
  ) : null;

  return (
    <div className="flex flex-col">
      {personalSection}
      {/* Client sub-section */}
      {client && (
        <section>
          <div
            className={cn(
              "flex items-center justify-between gap-2 px-3",
              TOOLBAR_ROW_HEIGHT,
            )}
          >
            <Heading level={3} tone="muted" variant="label">
              {t("workspaces.parties.client")}
            </Heading>
            <ChangeClientDialog
              onCreate={handleCreateAndSetClient}
              onSelect={handleSetClient}
            />
          </div>
          <div
            className={cn("flex items-center gap-2 px-3", TOOLBAR_ROW_HEIGHT)}
          >
            <span className={MATTER_INFO_ICON_SLOT_CLASS}>
              <ContactMark name={client.displayName} type={client.type} />
            </span>
            <TruncatedText
              className="text-sm font-medium hover:underline"
              render={
                <Link
                  params={{ contactId: client.id }}
                  to="/contacts/$contactId"
                />
              }
            >
              <BidiText>{client.displayName}</BidiText>
            </TruncatedText>
          </div>
        </section>
      )}

      {/* Parties sub-section */}
      <section>
        <div
          className={cn(
            "flex items-center justify-between gap-2 px-3",
            TOOLBAR_ROW_HEIGHT,
          )}
        >
          <Heading level={3} tone="muted" variant="label">
            {t("workspaces.sections.parties")}
          </Heading>
          <AddPartyDialog showTriggerLabel={false} workspaceId={workspaceId} />
        </div>
        <PartiesList workspaceId={workspaceId} />
      </section>
    </div>
  );
};

const PartiesList = ({ workspaceId }: PartiesSectionProps) => {
  const t = useTranslations();
  const { activeOrganizationId: organizationId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(workspaceContactsOptions({ workspaceId, organizationId })),
    {
      isEmpty: ({ contacts, overflow }) => contacts.length === 0 && !overflow,
    },
  );
  switch (view.type) {
    case "pending":
      return (
        <div
          aria-label={t("common.loading")}
          className="px-3 py-2"
          role="status"
        >
          <Skeleton className="h-4 w-full" />
        </div>
      );
    case "error":
      return (
        <PartiesReadError
          error={view.error}
          onRetry={() => detached(view.retry(), "parties-section.retry")}
        />
      );
    case "empty":
      return (
        <p
          className={cn(
            "text-muted-foreground flex items-center px-3 text-sm italic",
            TOOLBAR_ROW_HEIGHT,
          )}
        >
          {t("workspaces.parties.noParties")}
        </p>
      );
    case "items":
      return (
        <>
          {view.refetchError !== undefined && (
            <PartiesReadError
              error={view.refetchError}
              onRetry={() => detached(view.retry(), "parties-section.retry")}
            />
          )}
          {view.items.overflow && (
            <p
              className="text-muted-foreground px-3 py-2 text-sm"
              role="status"
            >
              {t("errors.apiCodes.matterContactCapacityExceeded")}
            </p>
          )}
          <ul>
            {view.items.contacts.map((party) => (
              <PartyRow
                key={party.id}
                party={party}
                workspaceId={workspaceId}
              />
            ))}
          </ul>
        </>
      );
    default:
      view satisfies never;
      return panic("Unhandled parties query state");
  }
};

type PartiesReadErrorProps = {
  error: unknown;
  onRetry: () => void;
};

const PartiesReadError = ({ error, onRetry }: PartiesReadErrorProps) => {
  const t = useTranslations();
  return (
    <div className="flex items-center gap-2 px-3 py-2" role="alert">
      <p className="text-destructive text-sm">
        {userErrorFromThrown(error, t("errors.actionFailed"))}
      </p>
      <Button onClick={onRetry} size="xs" variant="ghost">
        {t("common.retry")}
      </Button>
    </div>
  );
};

type ChangeClientDialogProps = {
  onCreate: (name: string, type: ContactType) => void;
  onSelect: (contact: { id: string; displayName: string }) => void;
};

const ChangeClientDialog = ({
  onCreate,
  onSelect,
}: ChangeClientDialogProps) => {
  const t = useTranslations();
  const [isOpen, setIsOpen] = useState(false);

  return (
    <Dialog onOpenChange={setIsOpen} open={isOpen}>
      <DialogTrigger
        render={
          <Button
            aria-label={t("workspaces.parties.changeClient")}
            size="icon-xs"
            title={t("workspaces.parties.changeClient")}
            variant="ghost"
          />
        }
      >
        <PlusIcon className="size-3.5" />
      </DialogTrigger>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("workspaces.parties.changeClient")}</DialogTitle>
          <DialogDescription />
        </DialogHeader>
        <DialogPanel>
          <ContactPicker
            aria-label={t("workspaces.parties.searchContacts")}
            autoFocus
            onCreate={(name, type) => {
              onCreate(name, type);
              setIsOpen(false);
            }}
            onSelect={(contact) => {
              onSelect(contact);
              setIsOpen(false);
            }}
            placeholder={t("workspaces.parties.changeClient")}
            suggestions={CONTACT_PICKER_SUGGESTIONS.recentClients}
          />
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
};

type PromoteDialogProps = {
  workspaceId: string;
};

const PromoteDialog = ({ workspaceId }: PromoteDialogProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const updateWorkspace = useUpdateWorkspace();
  const createContact = useCreateContact();
  const [isOpen, setIsOpen] = useState(false);
  const [selectedContact, setSelectedContact] = useState<{
    id: string;
    displayName: string;
  } | null>(null);

  const handleClose = () => {
    setIsOpen(false);
    setSelectedContact(null);
  };

  const createOnce = useSingleFlight();
  const createPartyContact = (
    name: string,
    type: ContactType,
    settled: () => void,
  ) => {
    createContact.mutate(
      { type, displayName: name },
      {
        onSettled: settled,
        onSuccess: (contact) => {
          detached(
            queryClient.invalidateQueries({
              queryKey: contactsKeys.all,
            }),
            "parties-section.invalidate",
          );
          setSelectedContact({ id: contact.id, displayName: name });
        },
      },
    );
  };
  const handleCreateContact = (name: string, type: ContactType) => {
    detached(
      createOnce.runSettled((settled) =>
        createPartyContact(name, type, settled),
      ),
      "parties-section.create-contact",
    );
  };

  const handleSubmit = () => {
    if (!selectedContact) {
      return;
    }

    updateWorkspace.mutate(
      {
        workspaceId,
        update: {
          type: "clientId",
          value: selectedContact.id,
          expectedClientId: null,
        },
      },
      {
        onSuccess: () => {
          stellaToast.add({
            title: t("workspaces.parties.promotedSuccess"),
            type: "success",
          });
          detached(
            queryClient.invalidateQueries({
              queryKey: workspacesKeys.byId(workspaceId),
            }),
            "parties-section.invalidate",
          );
          detached(
            queryClient.invalidateQueries({
              queryKey: workspacesKeys.all,
            }),
            "parties-section.invalidate",
          );
          handleClose();
        },
      },
    );
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) {
          handleClose();
          return;
        }
        setIsOpen(true);
      }}
      open={isOpen}
    >
      <DialogTrigger render={<Button size="sm" variant="outline" />}>
        {t("workspaces.parties.promoteCta")}
      </DialogTrigger>
      <DialogPopup>
        <DialogFormState
          dirty={selectedContact !== null}
          onDiscard={() => {
            setSelectedContact(null);
          }}
        />
        <DialogHeader>
          <DialogTitle>{t("workspaces.parties.promoteCta")}</DialogTitle>
          <DialogDescription>
            {t("workspaces.parties.promoteDescription")}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <div>
            <span className="mb-1.5 block text-sm font-medium">
              {t("workspaces.parties.client")}
            </span>
            {selectedContact ? (
              <div className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm">
                <BidiText>{selectedContact.displayName}</BidiText>
                <Button
                  aria-label={t("common.remove")}
                  className="ms-auto"
                  onClick={() => setSelectedContact(null)}
                  size="icon-xs"
                  variant="ghost"
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            ) : (
              <ContactPicker
                aria-label={t("workspaces.parties.searchContacts")}
                autoFocus
                onCreate={handleCreateContact}
                onSelect={(contact) =>
                  setSelectedContact({
                    id: contact.id,
                    displayName: contact.displayName,
                  })
                }
                suggestions={CONTACT_PICKER_SUGGESTIONS.recentClients}
              />
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              <Button
                disabled={!selectedContact}
                disabledReason={t("workspaces.parties.chooseContact")}
                loading={updateWorkspace.isPending}
                onClick={handleSubmit}
              >
                {t("workspaces.parties.promoteCta")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

type PartyData = NonNullable<
  Awaited<
    ReturnType<
      NonNullable<ReturnType<typeof workspaceContactsOptions>["queryFn"]>
    >
  >
>["contacts"][number];

type PartyRowProps = {
  party: PartyData;
  workspaceId: string;
};

const PartyRow = ({ party, workspaceId }: PartyRowProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const removeParty = useMutation({
    mutationFn: async (vars: {
      workspaceId: string;
      workspaceContactId: string;
    }) => {
      const response = await api
        .workspaces({ workspaceId: toSafeId<"workspace">(vars.workspaceId) })
        .contacts({
          workspaceContactId: toSafeId<"workspaceContact">(
            vars.workspaceContactId,
          ),
        })
        .delete({});

      if (response.error) {
        throw toAPIError(response.error);
      }
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "PartyRow:failure",
        scope: { type: "handler", handlerId: "PartyRow:failure" },
      });
    },
  });

  if (!party.contact) {
    return null;
  }

  const { contact } = party;

  const handleRemove = async (): Promise<DestructiveConfirmOutcome> => {
    await removeParty.mutateAsync(
      {
        workspaceId,
        workspaceContactId: party.id,
      },
      {
        onSuccess: () => {
          stellaToast.add({
            title: t("success.partyRemoved"),
            type: "success",
          });
          detached(
            queryClient.invalidateQueries({
              queryKey: workspaceContactsQueryRoot(workspaceId),
            }),
            "parties-section.invalidate",
          );
        },
      },
    );
    return "done";
  };

  const parsedRole = toPartyRole(party.role);
  const roleKey = parsedRole
    ? PARTY_ROLE_LABEL_KEYS[parsedRole]
    : PARTY_ROLE_LABEL_KEYS.other;

  return (
    <li className={cn("flex items-center gap-2 px-3", TOOLBAR_ROW_HEIGHT)}>
      <span className={MATTER_INFO_ICON_SLOT_CLASS}>
        <ContactMark name={contact.displayName} type={contact.type} />
      </span>
      <Link
        className="text-sm font-medium hover:underline"
        params={{ contactId: contact.id }}
        to="/contacts/$contactId"
      >
        <BidiText>{contact.displayName}</BidiText>
      </Link>
      <span className="bg-muted text-muted-foreground rounded-md px-2 py-0.5 text-xs">
        {t(roleKey)}
      </span>
      <DestructiveConfirm
        cancelLabel={t("common.cancel")}
        confirmLabel={t("workspaces.parties.removeParty")}
        description={t("workspaces.parties.removePartyConsequence")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        onConfirm={handleRemove}
        title={t("workspaces.parties.removePartyTitle", {
          name: contact.displayName,
        })}
        trigger={
          <Button
            aria-label={t("workspaces.parties.removeParty")}
            className="ms-auto"
            disabled={removeParty.isPending}
            disabledReason={t("common.removing")}
            size="icon-xs"
            variant="ghost"
          >
            <TrashIcon className="size-3.5" />
          </Button>
        }
      />
    </li>
  );
};

type AddPartyDialogProps = {
  workspaceId: string;
  showTriggerLabel?: boolean | undefined;
};

const AddPartyDialog = ({
  workspaceId,
  showTriggerLabel = true,
}: AddPartyDialogProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const addParty = useMutation({
    mutationFn: async ({
      workspaceId: ws,
      ...body
    }: {
      workspaceId: string;
      contactId: string;
      role: PartyRole;
      isPrimary?: boolean;
      notes?: string | null;
    }) => {
      const response = await idempotentSubmit.run({
        operation: JSON.stringify([
          'api.workspaces({workspaceId:toSafeId<"workspace">(ws)}).contacts',
          { workspaceId: toSafeId<"workspace">(ws) },
        ]),
        body: {
          ...body,
          contactId: toSafeId<"contact">(body.contactId),
        },
        send: api.workspaces({ workspaceId: toSafeId<"workspace">(ws) })
          .contacts.put,
      });

      return unwrapApiResponse(response);
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "AddPartyDialog:failure",
        scope: { type: "handler", handlerId: "AddPartyDialog:failure" },
      });
    },
  });
  const [isOpen, setIsOpen] = useState(false);
  const [selectedContact, setSelectedContact] = useState<{
    id: string;
    displayName: string;
  } | null>(null);
  const [selectedRole, setSelectedRole] = useState<PartyRole | null>(null);

  const roleItems = PARTY_ROLES.map((role) => ({
    label: t(PARTY_ROLE_LABEL_KEYS[role]),
    value: role,
  }));

  const submitOnce = useSingleFlight();
  const addSelectedParty = (settled: () => void) => {
    if (!selectedContact || !selectedRole) {
      settled();
      return;
    }

    addParty.mutate(
      {
        workspaceId,
        contactId: selectedContact.id,
        role: selectedRole,
      },
      {
        onSettled: settled,
        onSuccess: () => {
          stellaToast.add({
            title: t("success.partyAdded"),
            type: "success",
          });
          detached(
            queryClient.invalidateQueries({
              queryKey: workspaceContactsQueryRoot(workspaceId),
            }),
            "parties-section.invalidate",
          );
          setIsOpen(false);
          setSelectedContact(null);
          setSelectedRole(null);
        },
        onError: (error) => {
          notifyUserError(error, t("errors.actionFailed"));
        },
      },
    );
  };
  const handleSubmit = () => {
    detached(
      submitOnce.runSettled(addSelectedParty),
      "parties-section.add-party",
    );
  };

  const handleRoleChange = (value: string | null) => {
    setSelectedRole(value ? toPartyRole(value) : null);
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        setIsOpen(open);
        if (!open) {
          setSelectedContact(null);
          setSelectedRole(null);
        }
      }}
      open={isOpen}
    >
      <DialogTrigger
        render={
          <Button
            aria-label={t("workspaces.parties.addParty")}
            size={showTriggerLabel ? "sm" : "icon-xs"}
            title={t("workspaces.parties.addParty")}
            variant={showTriggerLabel ? "outline" : "ghost"}
          />
        }
      >
        <PlusIcon className="size-3.5" />
        {showTriggerLabel ? t("workspaces.parties.addParty") : null}
      </DialogTrigger>
      <DialogPopup>
        <DialogFormState
          dirty={selectedContact !== null || selectedRole !== null}
          onDiscard={() => {
            setSelectedContact(null);
            setSelectedRole(null);
          }}
        />
        <DialogHeader>
          <DialogTitle>{t("workspaces.parties.addParty")}</DialogTitle>
          <DialogDescription />
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <div>
            <span className="mb-1.5 block text-sm font-medium">
              {t("contacts.title")}
            </span>
            {selectedContact ? (
              <div className="flex items-center gap-2 rounded-md border px-3 py-2 text-sm">
                <BidiText>{selectedContact.displayName}</BidiText>
                <Button
                  aria-label={t("common.remove")}
                  className="ms-auto"
                  onClick={() => setSelectedContact(null)}
                  size="icon-xs"
                  variant="ghost"
                >
                  <XIcon className="size-3.5" />
                </Button>
              </div>
            ) : (
              <ContactPicker
                aria-label={t("workspaces.parties.searchContacts")}
                autoFocus
                onSelect={(contact) =>
                  setSelectedContact({
                    id: contact.id,
                    displayName: contact.displayName,
                  })
                }
              />
            )}
          </div>
          <div>
            <span className="mb-1.5 block text-sm font-medium">
              {t("common.role")}
            </span>
            <Select
              items={roleItems}
              onValueChange={handleRoleChange}
              value={selectedRole}
            >
              <SelectTrigger aria-label={t("common.role")}>
                <SelectValue>
                  {(current: PartyRole | null) =>
                    current !== null
                      ? roleItems.find((r) => r.value === current)?.label
                      : t("common.selectARole")
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {roleItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </DialogPanel>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              <Button
                disabled={!selectedContact || !selectedRole}
                disabledReason={
                  selectedContact
                    ? t("common.selectARole")
                    : t("workspaces.parties.chooseContact")
                }
                loading={addParty.isPending}
                onClick={handleSubmit}
              >
                {t("workspaces.parties.addParty")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
