import { useRef, useState } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { ORGANIZATION_NAME_MAX_LENGTH } from "@stll/api-contract/organization-create";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";
import { cn } from "@stll/ui/utils";

import { usePulse } from "@/hooks/use-pulse";
import { detached } from "@/lib/detached";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";

type OrganizationStepProps = {
  defaultName: string;
  onNext: (data: { name: string }) => void;
  onNameChange: (name: string) => void;
};

const makeSchema = (required: string) =>
  v.strictObject({
    name: v.pipe(
      v.string(),
      v.trim(),
      v.nonEmpty(required),
      v.maxLength(ORGANIZATION_NAME_MAX_LENGTH),
    ),
  });

export const OrganizationStep = ({
  defaultName,
  onNext,
  onNameChange,
}: OrganizationStepProps) => {
  const t = useTranslations();
  const inputRef = useRef<HTMLInputElement>(null);
  // The wizard follows the name as it is typed; the form keeps the one it
  // opened with.
  const [initialName] = useState(defaultName);
  const schema = makeSchema(t("common.required"));

  const form = useForm(
    schemaFormOptions({
      schema,
      defaultValues: { name: initialName },
      submitValues: "schema-output",
      onSubmit: ({ value }) => {
        onNext({ name: value.name });
        return "local";
      },
    }),
  );

  const formErrors = useSelector(form.store, (s) => toFormErrors(s.fieldMeta));
  const currentName = useSelector(form.store, (s) => s.values.name);

  const { isPulsing: isInputPulsing, pulse } = usePulse(600);

  return (
    <>
      <SetupHeading
        reason={t("onboarding.orgReason")}
        title={t("onboarding.orgTitle")}
      />
      <Form
        className="mt-8 flex-1"
        errors={formErrors}
        onSubmit={(e) => {
          e.preventDefault();
          // Nothing typed yet: the action answers by showing where to type.
          if (!currentName.trim()) {
            inputRef.current?.focus();
            pulse();
            return;
          }
          detached(form.handleSubmit(), "organization-step.submit");
        }}
      >
        <form.Field name="name">
          {(field) => (
            <Field name={field.name}>
              <FieldLabel>{t("onboarding.orgNameLabel")}</FieldLabel>
              <Input
                autoFocus
                className={cn(isInputPulsing && "ring-primary ring-2")}
                maxLength={ORGANIZATION_NAME_MAX_LENGTH}
                onBlur={field.handleBlur}
                onChange={(e) => {
                  field.handleChange(e.target.value);
                  onNameChange(e.target.value);
                }}
                placeholder={t("onboarding.orgNamePlaceholder")}
                ref={inputRef}
                value={field.state.value}
              />
              <FieldDescription>{t("onboarding.orgSubtitle")}</FieldDescription>
              <FieldError />
            </Field>
          )}
        </form.Field>
        <SetupFooter
          primary={{ label: t("onboarding.continue"), submits: true }}
        />
      </Form>
    </>
  );
};
