// Passive regression fixture for `form-layout-owner`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

import { Field } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { cn } from "@stll/ui/lib/utils";

// --- Flagged: the children's layout set at the call site ---
export const _flagged = ({ rowClass, wide }: { rowClass: string; wide: boolean }) => (
  <>
    {/* oxlint-disable-next-line form-layout-owner/form-layout-owner */}
    <Form className="flex flex-col gap-4">
      {/* oxlint-disable-next-line form-layout-owner/form-layout-owner */}
      <Field className="min-h-11 flex-row items-center gap-2" />
    </Form>
    {/* oxlint-disable-next-line form-layout-owner/form-layout-owner */}
    <Form className="contents" />
    {/* oxlint-disable-next-line form-layout-owner/form-layout-owner */}
    <Form className={cn("mt-3", wide && "rounded-md border p-3")} />
    {/* oxlint-disable-next-line form-layout-owner/form-layout-owner */}
    <Form className={rowClass} />
  </>
);

// --- Allowed: placement only, layout through the props ---
export const _allowed = ({ wide }: { wide: boolean }) => (
  <>
    <Form
      // expect-clean: form-layout-owner/form-layout-owner
      className="mt-7 min-h-0 flex-1"
      layout="sections"
    >
      <Field
        // expect-clean: form-layout-owner/form-layout-owner
        className={cn("min-w-0", wide && "sm:col-span-2")}
        layout="inline"
      />
    </Form>
    <Form density="compact" layout="inline" />
  </>
);
