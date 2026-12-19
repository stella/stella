import { useRef } from "react";

import { useForm, useSelector } from "@tanstack/react-form";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import { ORGANIZATION_NAME_MAX_LENGTH } from "@stll/api-contract/organization-create";
import { Button } from "@stll/ui/button";
import { Field, FieldError, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { cn } from "@stll/ui/utils";

import { usePulse } from "@/hooks/use-pulse";
import { detached } from "@/lib/detached";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";

import {
  OrganizationStepFooter,
  OrganizationStepHeading,
} from "./organization-step.pending";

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
  const schema = makeSchema(t("common.required"));

  const form = useForm(
    schemaFormOptions({
      schema,
      defaultValues: { name: defaultName },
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

  const flashInput = () => {
    inputRef.current?.focus();
    pulse();
  };

  return (
    <>
      <OrganizationStepHeading
        title={t("onboarding.orgTitle")}
        description={t("onboarding.orgSubtitle")}
      />
      <Form
        className="mt-8 flex-1"
        errors={formErrors}
        onSubmit={(e) => {
          e.preventDefault();
          if (!currentName.trim()) {
            flashInput();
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
              <FieldError />
            </Field>
          )}
        </form.Field>
        <OrganizationStepFooter>
          <Button
            aria-disabled={!currentName.trim() || undefined}
            className={cn(
              !currentName.trim() && "cursor-not-allowed opacity-64",
            )}
            onClick={() => {
              if (!currentName.trim()) {
                flashInput();
              }
            }}
            type="submit"
          >
            {currentName.trim()
              ? t("common.next")
              : t("onboarding.enterTeamName")}
          </Button>
        </OrganizationStepFooter>
      </Form>
    </>
  );
};
