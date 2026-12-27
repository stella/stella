// Passive regression fixture for `no-early-effect-read/no-early-effect-read`.
//
// `oxlint-disable-next-line` directives suppress cases the rule MUST flag; if
// the rule regresses the directive goes unused and
// `--report-unused-disable-directives-severity=error` fails CI. Lines without a
// directive cover the allow-list and must keep passing.

import { useLayoutEffect } from "react";

import { render, screen, waitFor } from "@testing-library/react";
import { expect } from "bun:test";

import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";

// --- Flagged: read as soon as the page shows the state ---
export const readsAtOnce = async () => {
  const seen: string[] = [];
  const latest: { room: string | null } = { room: null };
  let mounts = 0;
  const Page = ({ room }: { room: string }) => {
    useExternalSyncEffect(() => {
      seen.push(room);
      latest.room = room;
    }, [room]);
    useMountEffect(() => {
      mounts += 1;
    });
    return <p>{room}</p>;
  };
  render(<Page room="one" />);
  await screen.findByText("one");
  // oxlint-disable-next-line no-early-effect-read/no-early-effect-read
  expect(seen).toEqual(["one"]);
  // oxlint-disable-next-line no-early-effect-read/no-early-effect-read
  expect(latest.room).toBe("one");
  // oxlint-disable-next-line no-early-effect-read/no-early-effect-read
  expect(mounts).toBe(1);
};

// --- Allowed: read in the wait, started anew, or written before the page ---
export const readsWhenThere = async () => {
  let seen: string[] = [];
  const painted: string[] = [];
  const Page = ({ room }: { room: string }) => {
    useExternalSyncEffect(() => {
      seen.push(room);
    }, [room]);
    useLayoutEffect(() => {
      painted.push(room);
    }, [room]);
    return <p>{room}</p>;
  };
  seen = [];
  render(<Page room="one" />);
  // expect-clean: no-early-effect-read/no-early-effect-read
  await waitFor(() => expect(seen).toEqual(["one"]));
  expect(painted).toEqual(["one"]);
};
