import * as v from "valibot";

import { browserStateStorage } from "@/lib/account/browser-storage";
import { MATTER_SKILL_PINS_PREFIX } from "@/lib/account/storage-keys";
import { useOwnerScopedState } from "@/lib/account/use-owner-scoped-state";
import {
  type StorageOwner,
  userStorageKey,
} from "@/lib/account/user-scoped-storage";

const pinList = v.pipe(v.string(), v.parseJson(), v.array(v.string()));
const noPins = (): string | null => null;

const readPins = (raw: string | null) => {
  const parsed = v.safeParse(pinList, raw);
  return new Set(parsed.success ? parsed.output : []);
};

type MatterSkillPinsOptions = {
  organizationId: string;
  userId: string;
  workspaceId: string | undefined;
};

/** Only an open, matter-owned composer has a pin list. Its owning matter
 * stays put even when the user changes route or adds other chat sources. */
export const useMatterSkillPins = ({
  organizationId,
  userId,
  workspaceId,
}: MatterSkillPinsOptions) => {
  const keyFor = (owner: StorageOwner) =>
    workspaceId !== undefined &&
    owner.kind === "user" &&
    owner.userId === userId
      ? userStorageKey(
          `${MATTER_SKILL_PINS_PREFIX}${organizationId}:${workspaceId}`,
          owner,
        )
      : null;
  const { owner, value, updateValue } = useOwnerScopedState({
    getDefaultValue: noPins,
    read: (current) => {
      const key = keyFor(current);
      return key === null ? null : browserStateStorage("local").getItem(key);
    },
    write: (raw, current) => {
      const key = keyFor(current);
      if (key === null) {
        return;
      }
      const area = browserStateStorage("local");
      if (raw === null) {
        area.removeItem(key);
      } else {
        area.setItem(key, raw);
      }
    },
  });
  if (keyFor(owner) === null) {
    return null;
  }
  return {
    ids: readPins(value),
    toggle: (id: string) => {
      updateValue((raw) => {
        const ids = readPins(raw);
        if (!ids.delete(id)) {
          ids.add(id);
        }
        return ids.size === 0 ? null : JSON.stringify([...ids]);
      });
    },
  };
};
