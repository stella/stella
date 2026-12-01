import { useId, useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Field, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";

import { useSingleFlight } from "@/hooks/use-single-flight";
import { detached } from "@/lib/detached";

type CreateNamedItemDialogProps = {
  title: string;
  maxLength: number;
  onCreate: (name: string) => Promise<boolean>;
  onClose: () => void;
};

/** Mount for one create request. The name always starts as user input. */
export const CreateNamedItemDialog = ({
  title,
  maxLength,
  onCreate,
  onClose,
}: CreateNamedItemDialogProps) => {
  const t = useTranslations();
  const nameId = useId();
  const [name, setName] = useState("");
  const { pending, run } = useSingleFlight();
  const submittedName = name.trim();

  const submit = async () => {
    if (submittedName !== "" && (await run(() => onCreate(submittedName)))) {
      onClose();
    }
  };

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !pending) {
          onClose();
        }
      }}
      open
    >
      <DialogPopup>
        <DialogFormState dirty={name !== ""} onDiscard={() => setName("")} />
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <Form
          className="gap-0"
          onSubmit={(event) => {
            event.preventDefault();
            detached(submit(), "create-named-item-dialog.submit");
          }}
        >
          <DialogPanel>
            <Field>
              <FieldLabel htmlFor={nameId}>{t("common.name")}</FieldLabel>
              <Input
                autoFocus
                disabled={pending}
                id={nameId}
                maxLength={maxLength}
                onChange={(event) => setName(event.target.value)}
                value={name}
              />
            </Field>
          </DialogPanel>
          <DialogFooter>
            <DialogClose
              render={
                <Button
                  disabled={pending}
                  disabledReason={t("common.creating")}
                  variant="outline"
                />
              }
            >
              {t("common.cancel")}
            </DialogClose>
            <Button
              disabled={pending || submittedName === ""}
              disabledReason={t(
                pending ? "common.creating" : "common.enterName",
              )}
              type="submit"
            >
              {t("common.create")}
            </Button>
          </DialogFooter>
        </Form>
      </DialogPopup>
    </Dialog>
  );
};
