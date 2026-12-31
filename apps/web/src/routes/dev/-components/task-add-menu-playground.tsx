import { useState } from "react";

import { useTranslations } from "use-intl";

import {
  MetadataGrid,
  MetadataRow,
} from "@/components/inspector/metadata-section";
import {
  TaskActionRow,
  TaskAddMenuView,
  TaskFacts,
} from "@/components/workspaces/tasks/task-add-menu";
import { TaskNameField } from "@/components/workspaces/tasks/task-name-field";
import { useMessageLocale } from "@/i18n/message-locale";

const finish = () => undefined;

export const TaskAddMenuPlayground = () => {
  const t = useTranslations();
  const locale = useMessageLocale();
  const [name, setName] = useState(
    locale === "ar"
      ? "مراجعة تجديد عقد الإيجار وتأكيد مهلة الإشعار المعدلة مع المستأجر قبل توقيع الاتفاقية النهائية"
      : "Review the lease renewal and confirm the revised notice period with the tenant before signing the final agreement",
  );
  const rename = async (next: string) => {
    setName(next);
    return await Promise.resolve(null);
  };
  return (
    <section
      className="mx-auto w-full max-w-[464px] px-4 pt-24"
      data-playground-section="task-add-menu"
    >
      <TaskNameField
        autoEdit={false}
        name={name}
        onRename={rename}
        tabId="playground"
        updatedAt="2026-01-03T09:00:00.000Z"
      />
      <MetadataGrid>
        <TaskFacts>
          <div
            className="col-span-full grid grid-cols-subgrid"
            data-slot="task-fact"
          >
            <MetadataRow as="div" label={t("inbox.evidence.dueAt")}>
              {t("common.today")}
            </MetadataRow>
          </div>
        </TaskFacts>
      </MetadataGrid>
      {[0, 2].map((count) => (
        <TaskActionRow
          key={count}
          subtasks={count}
          links={count}
          section={null}
          toggle={finish}
        >
          <TaskAddMenuView
            pending={false}
            onCreate={finish}
            onPickLink={finish}
          />
        </TaskActionRow>
      ))}
    </section>
  );
};
