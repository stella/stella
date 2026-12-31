import { TabsList, TabsTab } from "@stll/ui/tabs";

import type { SkillEditorTab } from "@/lib/knowledge/skill-view.logic";

type SkillPageToolsProps = {
  views: readonly { label: string; value: SkillEditorTab }[];
  titleId: string;
  listRef: React.Ref<HTMLDivElement>;
};

export const SkillPageTools = ({
  views,
  listRef,
  titleId,
}: SkillPageToolsProps) => (
  <div className="w-full min-w-0 border-b" data-slot="skill-page-tools">
    <TabsList
      ref={listRef}
      activateOnFocus={false}
      aria-labelledby={titleId}
      variant="flush"
      className="w-full justify-between sm:justify-start"
    >
      {views.map(({ label, value }) => (
        <TabsTab className="grow-0" key={value} data-view={value} value={value}>
          {label}
        </TabsTab>
      ))}
    </TabsList>
  </div>
);
