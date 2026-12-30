import type { ComponentProps } from "react";

import { breakableFileName } from "@stll/api-contract/file-name-edit";
import { Text } from "@stll/ui/text";

import { useTextStart } from "@/components/use-text-start";

/**
 * A file's name, which breaks between its words and never inside its
 * extension. A name the person can select stays plain `Text`, so what they
 * copy is the name alone.
 */
export const FileName = ({
  name,
  variant,
}: {
  name: string;
  variant: NonNullable<ComponentProps<typeof Text>["variant"]>;
}) => {
  // A name in Latin script still starts where the list's language does.
  const textAlign = useTextStart();
  return (
    <Text
      accessibilityLabel={name}
      numberOfLines={2}
      style={{ textAlign }}
      variant={variant}
    >
      {breakableFileName(name)}
    </Text>
  );
};
