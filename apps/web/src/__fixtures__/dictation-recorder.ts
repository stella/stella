/** A microphone track as the page meets one; the test mutes and ends it. */
export class FakeTrack extends EventTarget {
  readonly kind = "audio";
  muted = false;
  stopped = false;

  mute() {
    this.muted = true;
    this.dispatchEvent(new Event("mute"));
  }

  unmute() {
    this.muted = false;
    this.dispatchEvent(new Event("unmute"));
  }

  stop() {
    this.stopped = true;
  }
}

export class FakeRecorder {
  static readonly made: FakeRecorder[] = [];
  mimeType = "audio/webm";
  state: RecordingState = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor() {
    FakeRecorder.made.push(this);
  }

  start() {
    this.state = "recording";
  }

  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob(["recorded"]) });
      this.onstop?.();
    });
  }
}
