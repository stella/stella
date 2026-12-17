/** Native maxLength only applies to edits, not values already in state. */
const requiredText = (maxLength: number) => ({
  maxLength,
  read(value: string) {
    return value.length <= maxLength ? value.trim() : "";
  },
});

export const groupNameInput = requiredText(80);
export const counterpartyNoteInput = requiredText(2000);
