import { expect, test } from "bun:test";

import {
  composerEditModeMenuFor,
  docxEditModeOfNextTurn,
} from "@/components/chat/chat-edit-mode-menu";
import {
  CHAT_EDIT_MODE_OPTION_ID,
  CHAT_EDIT_MODE_OPTION_IDS,
  chatEditModeSelectionForOptionId,
} from "@/lib/chat-edit-mode";

test.each([...CHAT_EDIT_MODE_OPTION_IDS])(
  "on the computer the menu names manual review alone and leaves the member's %s for the cloud",
  (optionId) => {
    const chosen: string[] = [];
    const options = {
      onChange: (next: string) => {
        chosen.push(next);
      },
      optionId,
      state: {
        type: "selectable",
        selection: chatEditModeSelectionForOptionId(optionId),
      },
    } as const;
    const onComputer = composerEditModeMenuFor({
      ...options,
      runsOnComputer: true,
    });
    expect(onComputer).toMatchObject({
      optionId: CHAT_EDIT_MODE_OPTION_ID.manual,
      options: [CHAT_EDIT_MODE_OPTION_ID.manual],
    });
    onComputer?.onChange(CHAT_EDIT_MODE_OPTION_ID.manual);
    expect(chosen).toEqual([]);
    expect(
      docxEditModeOfNextTurn({ runsOnComputer: true, state: options.state }),
    ).toEqual({ type: "manual", selection: { editApplyMode: "manual" } });

    expect(
      composerEditModeMenuFor({ ...options, runsOnComputer: false }),
    ).toMatchObject({ optionId, options: CHAT_EDIT_MODE_OPTION_IDS });
    expect(
      docxEditModeOfNextTurn({ runsOnComputer: false, state: options.state }),
    ).toBe(options.state);
  },
);
