import { SILENT_DBFS } from "../dictation/dot-scope.logic";

/** Loudness of the made-up phrase at its loudest syllable, in dBFS. */
const SPEECH_DBFS = -20;
/** How far a syllable falls between its peaks. */
const SYLLABLE_DEPTH_DB = 22;
const SYLLABLES_PER_SECOND = 4.2;
/** One phrase and the breath after it. */
const PHRASE_SECONDS = 3.4;
const BREATH_SECONDS = 0.5;

/** How loud the sample phrase is `seconds` in, as a microphone would hear
 *  it. The same time always gives the same loudness. */
export const sampleSpeechLoudness = (seconds: number): number => {
  if (seconds % PHRASE_SECONDS > PHRASE_SECONDS - BREATH_SECONDS) {
    return SILENT_DBFS;
  }
  const syllable = Math.abs(Math.sin(Math.PI * SYLLABLES_PER_SECOND * seconds));
  const stress = 0.7 + 0.3 * Math.sin(seconds * 2.3);
  return SPEECH_DBFS - SYLLABLE_DEPTH_DB * (1 - syllable * stress);
};

const MS_PER_SECOND = 1000;

/** The sample phrase, read by the bubble whenever it draws. */
export const SAMPLE_SPEECH = {
  get current() {
    return sampleSpeechLoudness(performance.now() / MS_PER_SECOND);
  },
};
