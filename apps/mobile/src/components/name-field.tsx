import type { ComponentProps } from "react";

import { Input } from "@stll/ui/input";

import { useTextStart } from "@/components/use-text-start";

/**
 * What a new thing is called, at the top of its form: large, without a box,
 * and over as many lines as the name needs. Return submits it.
 */
export const NameField = ({
  label,
  ...props
}: Pick<
  ComponentProps<typeof Input>,
  | "autoFocus"
  | "disabled"
  | "onChangeText"
  | "onSelectionChange"
  | "onSubmitEditing"
  | "ref"
  | "selection"
> & {
  label: string;
  value: string;
}) => {
  const textAlign = useTextStart();
  return (
    <Input
      accessibilityLabel={label}
      className="min-h-12 text-2xl"
      multiline
      placeholder={label}
      returnKeyType="done"
      scrollEnabled={false}
      style={{ textAlign }}
      submitBehavior="blurAndSubmit"
      textAlignVertical="top"
      unstyled
      {...props}
    />
  );
};
