import { useState } from "react";
import type { ComponentProps } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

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
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { stellaToast } from "@stll/ui/toast";

import {
  INVITE_MEMBER_BUTTON_SIZE,
  INVITE_MEMBER_BUTTON_VARIANT,
  InviteMemberTriggerContent,
} from "@/components/organization/invite-member-trigger.pending";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import type { Role } from "@/lib/auth-client";
import { roleOptions } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { AuthClientError } from "@/lib/errors/auth";
import { notifyUserError } from "@/lib/errors/user-toast";
import { roleTranslationKeys } from "@/lib/organization/consts";
import { inviteMemberSchema } from "@/lib/organization/invite-member-schema.logic";
import { useInviteMember } from "@/lib/organization/mutations";
import {
  defaultInviteRole,
  roleAssignmentOptions,
} from "@/lib/organization/role-assignment.logic";
import { queryView } from "@/lib/query-view.logic";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";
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
  const visit = useAsyncOwner(isOpen);
  const inviteMember = useInviteMember("dialog");
  const schema = inviteMemberSchema(
    currentUserRole,
    t("validation.invalidEmail"),
  );
  // The address the dialog opened with; it is the form's default, so a
  // prefilled address is not an unsaved change.
  const [openingEmail, setOpeningEmail] = useState("");
  const defaultValues = { email: openingEmail, role: defaultRole };
  const roles = roleAssignmentOptions(currentUserRole).map(({ value }) => ({
    description: t(roleTranslationKeys[value].descriptionKey),
    label: t(roleTranslationKeys[value].labelKey),
    value,
  }));

  const form = useForm(
    schemaFormOptions({
      schema,
      defaultValues,
      submitValues: "schema-output",
      onSubmit: async ({ value, formApi }) => {
        // The form stays editable and can reopen before the response arrives.
        // Editing back to the same email still starts a new draft.
        const submitted = formApi.state.values;
        const inviteResult = await Result.tryPromise(
          async () =>
            await inviteMember.mutateAsync({
              email: value.email,
              role: value.role,
            }),
        );

        const current = visit.isCurrent() && formApi.state.values === submitted;
        if (Result.isError(inviteResult)) {
          const { cause } = inviteResult.error;
          // A transport failure says nothing about the address. A field error
          // would prevent retrying until the user changed a valid address.
          if (!current || !AuthClientError.is(cause)) {
            notifyUserError(inviteResult.error, t("errors.actionFailed"));
            return;
          }
          const { message } = cause;
          formApi.setErrorMap({
            onSubmit: { fields: { email: message } },
          });
          return;
        }

        stellaToast.add({
          title: t("success.invitationSent"),
          type: "success",
        });
        if (!current) {
          return;
        }
        formApi.reset();
        setIsOpen(false);
        onInvited?.();
      },
    }),
  );

  const { formErrors, dirty } = useSelector(form.store, (s) => ({
    formErrors: toFormErrors(s.fieldMeta),
    dirty: !s.isDefaultValue,
  }));

  return (
    <Dialog
      onOpenChange={(open) => {
        setIsOpen(open);
        if (!open) {
          form.reset();
          return;
        }
        const suggested = v.safeParse(schema.entries.email, suggestedEmail);
        const email = suggested.success ? suggested.output : "";
        setOpeningEmail(email);
        form.reset({ email, role: defaultRole });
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
          errors={formErrors}
          onSubmit={(e) => {
            e.preventDefault();
            detached(form.handleSubmit(), "invite-member-dialog.submit");
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {t("organization.invitations.inviteMember")}
            </DialogTitle>
            <DialogDescription>
              {description ??
                t("organization.invitations.inviteMemberDescription")}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="flex flex-col gap-4">
            <form.Field name="email">
              {(field) => (
                <Field name={field.name}>
                  <FieldLabel>
                    {t("organization.invitations.emailAddressLabel")}
                  </FieldLabel>
                  <Input
                    autoFocus
                    onBlur={field.handleBlur}
                    onChange={(e) => field.handleChange(e.target.value)}
                    placeholder={t(
                      "organization.invitations.emailAddressPlaceholder",
                    )}
                    required
                    type="email"
                    value={field.state.value}
                  />
                  <FieldError />
                </Field>
              )}
            </form.Field>

            <form.Field name="role">
              {(field) => (
                <Field name={field.name}>
                  <FieldLabel>{t("common.role")}</FieldLabel>
                  <Select
                    items={roles}
                    onValueChange={(val) => {
                      if (val) {
                        field.handleChange(val);
                      }
                    }}
                    value={field.state.value}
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
                  <FieldError />
                </Field>
              )}
            </form.Field>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button variant="outline" />}>
              {t("common.cancel")}
            </DialogClose>
            <form.Subscribe selector={(s) => s.isSubmitting}>
              {(isSubmitting) => (
                <Button loading={isSubmitting} type="submit">
                  {t("organization.invitations.sendInvitation")}
                </Button>
              )}
            </form.Subscribe>
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};
