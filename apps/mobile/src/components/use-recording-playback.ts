import { useCallback, useRef, useState } from "react";

import {
  createAudioPlayer,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
} from "expo-audio";
import { useFocusEffect } from "expo-router";

import {
  useExternalSyncEffect,
  useLatest,
  useLatestCallback,
} from "@stll/ui/effects";

import type { WaitingRecording } from "@/components/use-dictation";

/** Silences the recording that plays, wherever it does. */
const sounding: { stop: (() => void) | null } = { stop: null };

/** A microphone about to open must not hear a recording being played. */
export const stopRecordingPlayback = () => {
  sounding.stop?.();
};

/**
 * Plays one kept recording at a time, its pieces one after another, so a
 * person hears what would be lost before they discard it. It falls silent
 * as the person leaves the screen or starts to dictate. `recordings` are the
 * ones there are now: a piece transcribed meanwhile is gone, and passed over.
 */
export const useRecordingPlayback = (
  recordings: readonly WaitingRecording[],
) => {
  const player = useAudioPlayer(null);
  const { playing } = useAudioPlayerStatus(player);
  const [id, setId] = useState<string>();
  const upcoming = useRef<readonly string[]>([]);
  const present = useLatest(recordings);
  // The newest wish to play; stopping takes back one still on its way.
  const wish = useRef(0);

  const playNext = () => {
    const there = new Set(present.current.flatMap(({ uris }) => uris));
    const [next, ...later] = upcoming.current.filter((uri) => there.has(uri));
    upcoming.current = later;
    if (next === undefined) {
      setId(undefined);
      return;
    }
    player.replace(next);
    player.play();
  };
  const onPieceEnd = useLatestCallback(playNext);
  useExternalSyncEffect(() => {
    const finished = player.addListener(
      "playbackStatusUpdate",
      ({ didJustFinish }) => {
        if (didJustFinish) {
          onPieceEnd();
        }
      },
    );
    return () => {
      finished.remove();
    };
  }, [player, onPieceEnd]);

  const stop = useCallback(() => {
    wish.current += 1;
    upcoming.current = [];
    player.pause();
    setId(undefined);
  }, [player]);
  useFocusEffect(
    useCallback(
      () => () => {
        if (sounding.stop === stop) {
          sounding.stop = null;
          stop();
        }
      },
      [stop],
    ),
  );

  return {
    /** The recording that sounds now. */
    playingId: playing ? id : undefined,
    stop,
    toggle: async (recording: WaitingRecording) => {
      if (playing && id === recording.id) {
        player.pause();
        return;
      }
      if (sounding.stop !== stop) {
        stopRecordingPlayback();
        sounding.stop = stop;
      }
      wish.current += 1;
      const wished = wish.current;
      // Heard with the ringer off too: the person asked for the sound.
      await setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
      });
      if (wish.current !== wished) {
        return;
      }
      if (id === recording.id) {
        player.play();
        return;
      }
      setId(recording.id);
      upcoming.current = recording.uris;
      playNext();
    },
  };
};

/** How long these recordings are together; undefined until all are read. */
export const useRecordingLength = (
  uris: readonly string[],
): number | undefined => {
  const pieces = uris.join("\n");
  const [read, setRead] = useState<{ pieces: string; lengthMs: number }>();
  useExternalSyncEffect(() => {
    const seconds = new Map<string, number>();
    const all = pieces === "" ? [] : pieces.split("\n");
    const players = all.map((uri) => {
      const player = createAudioPlayer(uri);
      const loading = player.addListener(
        "playbackStatusUpdate",
        ({ duration, isLoaded }) => {
          if (!isLoaded || duration <= 0) {
            return;
          }
          seconds.set(uri, duration);
          if (seconds.size === all.length) {
            let total = 0;
            for (const length of seconds.values()) {
              total += length;
            }
            setRead({ pieces, lengthMs: total * 1000 });
          }
        },
      );
      return { loading, player };
    });
    return () => {
      for (const { loading, player } of players) {
        loading.remove();
        player.remove();
      }
    };
  }, [pieces]);
  return read?.pieces === pieces ? read.lengthMs : undefined;
};
