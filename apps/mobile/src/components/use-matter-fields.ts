import { startTransition, useRef, useState } from "react";

import { useMatterWrite } from "@/components/use-matter-write";
import type { AccessTokenSource } from "@/connection/session";
import { updateMatter } from "@/state/matter-detail";
import {
  type MatterDrafts,
  type MatterField,
  settleMatterField,
} from "@/state/matter-fields";

export const useMatterFields = (
  source: AccessTokenSource,
  matterId: string,
) => {
  const { saving, write } = useMatterWrite(source);
  const [drafts, setDrafts] = useState<MatterDrafts>({
    name: null,
    reference: null,
  });
  const pending = useRef<MatterField | null>(null);

  const busy = () => saving || pending.current !== null;

  const edit = (field: MatterField, text: string) => {
    const issue = busy() ? "unsaved" : null;
    setDrafts((current) =>
      current[field]?.text === text
        ? current
        : { ...current, [field]: { text, issue } },
    );
  };
  const discard = (field: MatterField) => {
    setDrafts((current) => ({ ...current, [field]: null }));
  };
  const save = (field: MatterField, text: string, reload: () => void) => {
    if (busy()) {
      edit(field, text);
      return;
    }
    const submitted = { text, issue: null };
    pending.current = field;
    setDrafts((current) => ({ ...current, [field]: submitted }));
    write(async () => {
      const saved = await updateMatter({
        change: { type: field, value: text.trim() },
        fetch,
        matterId,
        source,
      });
      pending.current = null;
      startTransition(() => {
        setDrafts((current) =>
          settleMatterField(current, { field, submitted, saved }),
        );
      });
      return saved;
    }, reload);
  };
  return { drafts, saving, edit, discard, save, busy };
};
