import { useRef, useState } from "react";

import {
  createAudioPlayer,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
} from "expo-audio";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import type { WaitingRecording } from "@/components/use-dictation";

/**
 * Plays one kept recording at a time, its pieces one after another, so a
 * person hears what would be lost before they discard it.
 */
export const useRecordingPlayback = () => {
  const player = useAudioPlayer(null);
  const { playing } = useAudioPlayerStatus(player);
  const [id, setId] = useState<string>();
  const upcoming = useRef<readonly string[]>([]);

  const playNext = () => {
    const [next, ...later] = upcoming.current;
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

  return {
    /** The recording that sounds now. */
    playingId: playing ? id : undefined,
    stop: () => {
      upcoming.current = [];
      player.pause();
      setId(undefined);
    },
    toggle: async (recording: WaitingRecording) => {
      if (playing && id === recording.id) {
        player.pause();
        return;
      }
      // Heard with the ringer off too: the person asked for the sound.
      await setAudioModeAsync({
        allowsRecording: false,
        playsInSilentMode: true,
      });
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
