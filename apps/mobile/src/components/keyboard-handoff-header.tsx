import { useTranslations } from "use-intl";

import { LinkedScreenHeader } from "@/components/linked-screen-header";
import type { handoffSession } from "@/state/keyboard-dictation";

export const KeyboardHandoffHeader = ({
  session,
  beforeClose,
}: {
  session: ReturnType<typeof handoffSession> | undefined;
  beforeClose?: () => void;
}) => {
  const t = useTranslations("keyboardDictation");
  // Only the system's app switch returns to typing with capture still running.
  return (
    <LinkedScreenHeader
      presentation="modal"
      title={t("title")}
      hideClose={session?.type === "warm" && session.phase === "recording"}
      {...(beforeClose ? { beforeClose } : {})}
    />
  );
};
