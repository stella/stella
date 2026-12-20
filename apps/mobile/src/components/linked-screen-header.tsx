import { Stack, useRouter } from "expo-router";
import { useTranslations } from "use-intl";

import { barGlyph } from "@/components/ui/bar-glyph";

/** A system link can present a screen without a previous stack entry. */
export const LinkedScreenHeader = ({
  title,
  beforeClose,
}: {
  title: string;
  beforeClose?: () => void;
}) => {
  const tabs = useTranslations("tabs");
  const router = useRouter();
  return (
    <>
      <Stack.Screen options={{ headerBackVisible: false, title }} />
      <Stack.Toolbar placement="left">
        <Stack.Toolbar.Button
          onPress={() => {
            beforeClose?.();
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace("/more");
            }
          }}
        >
          {barGlyph("x")}
          <Stack.Toolbar.Label>{tabs("close")}</Stack.Toolbar.Label>
        </Stack.Toolbar.Button>
      </Stack.Toolbar>
    </>
  );
};
