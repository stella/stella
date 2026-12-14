import { useSyncExternalStore } from "react";

import * as v from "valibot";

import { browserStateStorage } from "@/lib/account/browser-storage";
import { MATTER_SKILL_PINS_PREFIX } from "@/lib/account/storage-keys";
import { useStorageOwner } from "@/lib/account/use-owner-scoped-state";
import {
  isCurrentStorageOwner,
  userStorageKey,
} from "@/lib/account/user-scoped-storage";

const pinList = v.pipe(v.string(), v.parseJson(), v.array(v.string()));
const PINS_CHANGED = "stella:skill-pins-changed";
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
  const owner = useStorageOwner();
  const key =
    workspaceId !== undefined &&
    owner.kind === "user" &&
    owner.userId === userId
      ? userStorageKey(
          `${MATTER_SKILL_PINS_PREFIX}${organizationId}:${workspaceId}`,
          owner,
        )
      : null;
  const read = () =>
    key === null ? null : browserStateStorage("local").getItem(key);
  const value = useSyncExternalStore(
    (notify) => {
      if (key === null) {
        return () => undefined;
      }
      const changed = (event: StorageEvent) => {
        if (event.key === null || event.key === key) {
          notify();
        }
      };
      window.addEventListener("storage", changed);
      window.addEventListener(PINS_CHANGED, notify);
      return () => {
        window.removeEventListener("storage", changed);
        window.removeEventListener(PINS_CHANGED, notify);
      };
    },
    read,
    noPins,
  );
  if (key === null) {
    return null;
  }
  return {
    ids: readPins(value),
    toggle: (id: string) => {
      if (!isCurrentStorageOwner(owner)) {
        return;
      }
      // A second tab may have written before its storage event arrives here.
      const ids = readPins(read());
      if (!ids.delete(id)) {
        ids.add(id);
      }
      const area = browserStateStorage("local");
      if (ids.size === 0) {
        area.removeItem(key);
      } else {
        area.setItem(key, JSON.stringify([...ids]));
      }
      // Native storage events only fire in other documents.
      window.dispatchEvent(new Event(PINS_CHANGED));
    },
  };
};
