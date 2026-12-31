import type { ComponentProps } from "react";

import { Input } from "@stll/ui/input";

import {
  MetadataGrid,
  MetadataRow,
} from "@/components/inspector/metadata-section";
import { MEMBER_CHOICE, MemberCombobox } from "@/components/member-combobox";
import { ItemTypeSelect } from "@/components/workspaces/tasks/item-type-select";
import {
  DatePickerPopover,
  PrioritySelect,
  StatusSelect,
  WorkTypeSelect,
} from "@/components/workspaces/tasks/task-metadata";

const STATUS = {
  value: "open",
  onChange: () => undefined,
} satisfies ComponentProps<typeof StatusSelect>;
const PRIORITY = {
  value: "none",
  onChange: () => undefined,
} satisfies ComponentProps<typeof PrioritySelect>;
const WORK_TYPE = {
  value: "task",
  onChange: () => undefined,
} satisfies ComponentProps<typeof WorkTypeSelect>;
const ITEM_TYPE = {
  ariaLabel: "Item type",
  placement: "inspector",
  value: "task",
  onChange: () => undefined,
} satisfies ComponentProps<typeof ItemTypeSelect>;

export const TaskMetadataPlayground = () => (
  <div
    className="mx-auto w-full max-w-md space-y-3 p-4"
    data-playground-section="task-metadata"
  >
    <MetadataGrid>
      <MetadataRow as="div" label="Status">
        <StatusSelect {...STATUS} />
      </MetadataRow>
      <MetadataRow as="div" label="Priority">
        <PrioritySelect {...PRIORITY} />
      </MetadataRow>
      <MetadataRow as="div" label="Work type">
        <WorkTypeSelect {...WORK_TYPE} />
      </MetadataRow>
      <MetadataRow as="div" label="Item type">
        <ItemTypeSelect {...ITEM_TYPE} />
      </MetadataRow>
      <MetadataRow as="div" label="Owner">
        <MemberCombobox
          choice={{ type: MEMBER_CHOICE.member }}
          label="Owner"
          members={[
            { userId: "owner", name: "Eva Nová", email: null, image: null },
          ]}
          onValueChange={() => undefined}
          placeholder="Owner"
          value="owner"
        />
      </MetadataRow>
      <MetadataRow as="div" label="Verbindliche Frist">
        <DatePickerPopover
          day="personal"
          dateInputLabel="Verbindliche Frist"
          onChange={() => undefined}
          value={null}
          yearlessDate="next"
          variant="field"
        />
      </MetadataRow>
      <MetadataRow as="div" label="Grund für die Änderung">
        <Input aria-label="Grund für die Änderung" className="min-h-11" />
      </MetadataRow>
    </MetadataGrid>
  </div>
);
