import { useState } from "react";

import { panic } from "better-result";

import { useLatestCallback, useMountEffect } from "@stll/ui/effects";

type FileWrite = {
  skillId: string;
  expectedUpdatedAt: string;
  updatedAt: string;
};
const fileWrites = new EventTarget();
const FILE_SAVED = "skill-file-saved";
class SkillFileSaved extends Event {
  readonly write: FileWrite;
  constructor(write: FileWrite) {
    super(FILE_SAVED);
    this.write = write;
  }
}

// An inspector file save changes the parent timestamp, but not its instructions.
// Only an exact predecessor can advance an open editor across this change.
export const acknowledgeSkillFile = (write: FileWrite) => {
  fileWrites.dispatchEvent(new SkillFileSaved(write));
};

// The editor reads its initial text once. Only our own acknowledged writes
// may advance that snapshot, even when realtime invalidates the query.
const skillWrites = (id: string, initial: string | undefined) => {
  let base = initial;
  let tail = Promise.resolve();
  // File responses can arrive out of order even between two editor saves.
  // Limit unmatched successors when a different editor replaces the body.
  const pending = new Map<string, string>();
  const applyAcknowledgements = () => {
    while (base && pending.has(base)) {
      const previous: string = base;
      base = pending.get(previous);
      pending.delete(previous);
    }
  };
  const run = async <T extends { updatedAt: string } | null>(
    send: (expectedUpdatedAt: string) => Promise<T>,
    expectedUpdatedAt?: string,
  ) => {
    const previous = tail;
    const turn = Promise.withResolvers<undefined>();
    tail = turn.promise;
    await previous;
    try {
      const expected =
        expectedUpdatedAt ?? base ?? panic("Skill write before initial read");
      const result = await send(expected);
      if (
        result !== null &&
        (expectedUpdatedAt === undefined || expectedUpdatedAt === base)
      ) {
        base = result.updatedAt;
        applyAcknowledgements();
      }
      return result;
    } finally {
      turn.resolve(undefined);
    }
  };
  const advance = (write: FileWrite) => {
    if (write.skillId !== id) {
      return;
    }
    pending.set(write.expectedUpdatedAt, write.updatedAt);
    applyAcknowledgements();
    if (pending.size > 64) {
      const oldest = pending.keys().next();
      if (!oldest.done) {
        pending.delete(oldest.value);
      }
    }
  };
  return { run, advance };
};

export const useSkillWrites = (id: string, initial: string | undefined) => {
  const [writes, setWrites] = useState(() => skillWrites(id, initial));
  const advance = useLatestCallback((write: FileWrite) =>
    writes.advance(write),
  );
  useMountEffect(() => {
    const onSaved = (event: Event) => {
      if (event instanceof SkillFileSaved) {
        advance(event.write);
      }
    };
    fileWrites.addEventListener(FILE_SAVED, onSaved);
    return () => {
      fileWrites.removeEventListener(FILE_SAVED, onSaved);
    };
  });
  const key = initial ? id : undefined;
  const [previous, setPrevious] = useState(key);
  if (previous !== key) {
    setPrevious(key);
    const next = skillWrites(id, initial);
    setWrites(next);
    return next.run;
  }
  return writes.run;
};
