import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { PlusIcon } from "@stll/ui/icons";

import { CollectionEmpty } from "@/components/collection-empty";
import { EmptyScreen } from "@/components/empty-screen";
import {
  ClausesPreview,
  ContactsPreview,
  DocumentsPreview,
  ExpensesPreview,
  InvoicesPreview,
  MailPreview,
  MattersPreview,
  TemplatesPreview,
  TimePreview,
  WorkflowsPreview,
} from "@/components/empty-screen-scenes";
import type { TranslationKey } from "@/i18n/types";

const SCREENS = [
  {
    description: "workspaces.emptyMatters.description",
    label: "workspaces.emptyMatters.title",
    scene: <MattersPreview />,
  },
  {
    description: "templates.emptyDescription",
    label: "templates.newTemplate",
    scene: <TemplatesPreview />,
  },
  {
    description: "workspaces.emptyDocuments.description",
    label: "workspaces.emptyDocuments.title",
    scene: <DocumentsPreview />,
  },
  {
    description: "billing.invoices.emptyDescription",
    label: "billing.invoices.createInvoice",
    scene: <InvoicesPreview />,
  },
  {
    description: "correspondence.emptyDescription",
    label: "correspondence.createAddress",
    scene: <MailPreview />,
  },
  {
    description: "flows.emptyDescription",
    label: "flows.createFlow",
    scene: <WorkflowsPreview />,
  },
  {
    description: "contacts.emptyDescription",
    label: "contacts.emptyTitle",
    scene: <ContactsPreview />,
  },
  {
    description: "clauses.emptyDescription",
    label: "clauses.createClause",
    scene: <ClausesPreview />,
  },
  {
    description: "billing.month.timeDescription",
    label: "common.logTime",
    scene: <TimePreview />,
  },
  {
    description: "billing.month.expensesDescription",
    label: "billing.expenses.addExpense",
    scene: <ExpensesPreview />,
  },
] as const satisfies readonly {
  description: TranslationKey;
  label: TranslationKey;
  scene: ReactNode;
}[];

/** Every page before its first record, one under the other. */
export const EmptyScreensPlayground = () => {
  const t = useTranslations();
  return (
    <div className="flex flex-col">
      {SCREENS.map(({ description, label, scene }) => (
        <CollectionEmpty
          elsewhere={null}
          filters={null}
          key={description}
          layout="page"
          noRecords={
            <EmptyScreen
              description={t(description)}
              icon={PlusIcon}
              label={t(label)}
              onClick={() => undefined}
              preview={scene}
            />
          }
          search={null}
        />
      ))}
    </div>
  );
};
