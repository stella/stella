/**
 * Pure simulation and rendering math for the dictation preview's dot-matrix
 * speech visualizer (`DotScope`). Runs at a fixed 240 Hz internal timestep
 * so motion and phosphor persistence are independent of display refresh rate.
 */

export const SILENT_DBFS = -120;

export const DOT_SCOPE_PHASES = {
  hidden: "hidden",
  listening: "listening",
  finishing: "finishing",
} as const;

export type DotScopePhase = keyof typeof DOT_SCOPE_PHASES;

type DotSpringSpec = {
  readonly duration: number;
  readonly bounce: number;
};

export type DotSpring = {
  x: number;
  v: number;
  target: number;
};

export type AutoLevel = {
  peak: number;
  room: number;
};

export type DotScopeConfig = {
  readonly columns: number;
  readonly rows: number;
  readonly pitch: number;
  readonly width: number;
  readonly height: number;
  readonly edgeFade: number;
  readonly braidSpeed: number;
  readonly helixCycles: number;
  readonly gain: number;
  readonly response: number;
  readonly release: number;
  readonly historySpeed: number;
  readonly phosphor: number;
  readonly shimmerPass: number;
  readonly shimmer: number;
  readonly transition: number;
  readonly bounce: number;
  readonly autoRelease: number;
  readonly noiseFloor: number;
};

export type DotScopeFrame = {
  readonly phase: DotScopePhase;
  readonly loudness: number;
  readonly reduceMotion: boolean;
};

export type DotScopePose = {
  readonly opacity: number;
  readonly cool: number;
  readonly grid: number;
  readonly live: number;
  readonly level: number;
};

export type RgbColor = readonly [number, number, number];

export type DotScopePalette = {
  readonly base: RgbColor;
  readonly core: RgbColor;
};

type VoiceState = {
  level: number;
  reservoir: number;
  energy: number;
  kick: number;
  kickVelocity: number;
  band: number;
};

type TraceState = {
  envelope: number;
  amplitude: number;
  amplitudeVelocity: number;
  phases: [number, number, number, number];
  history: Float32Array;
  head: number;
};

type ScanEnvelope =
  | {
      readonly kind: "enter";
      readonly reach: number;
      readonly head: number;
      readonly unfold: number;
    }
  | {
      readonly kind: "work";
      readonly offset: number;
      readonly spacing: number;
      readonly head: number;
      readonly swell: number;
    };

type ScanState = {
  readonly helix: number;
  readonly decay: number;
  readonly tail: number;
  readonly grid: number;
  readonly envelope: ScanEnvelope;
};

export type DotScopeState = {
  readonly config: DotScopeConfig;
  phase: DotScopePhase;
  elapsed: number;
  time: number;
  pending: number;
  steps: number;
  reduceMotion: boolean;
  auto: AutoLevel;
  level: number;
  live: number;
  carrier: number;
  flowOffset: number;
  flowTurn: number;
  grid: number;
  readonly voices: [VoiceState, VoiceState];
  readonly traces: [TraceState, TraceState];
  readonly head: [Float32Array, Float32Array];
  readonly tail: [Float32Array, Float32Array];
  /** Interleaved `[power, fresh]` pairs, row by row (`columns * rows * 2`). */
  readonly dots: Float32Array;
  readonly ys: [Float32Array, Float32Array];
  readonly brightness: [Float32Array, Float32Array];
  readonly opacity: DotSpring;
  readonly cool: DotSpring;
};

const PI = Math.PI;
const TAU = 2 * Math.PI;
const STEP = 1 / 240;
const HISTORY = 256;
const HISTORY_STRIDE = 5;
const SAMPLES_PER_COLUMN = 3;
const SPEEDS = [0.8, 1.25, 1.85, 2.6] as const;
const BASE_HARMONICS = [0.55, 0.42, 0.3, 0.2] as const;
const SPATIAL_FREQS = [1.4, 2.4, 3.8, 5.6] as const;
const ENTER_DURATION = 0.42;
const PHOSPHOR_HEAD = 0.15;
const BREATH_PERIOD = 5.5;
const WORK_HELIX = 2.4;
const FLOW_SPACING_RATIO = 0.7;
const CARRIER_REST = 0.14;
const CRITICAL_TOLERANCE = 1e-4;
const SETTLED_EPSILON = 0.002;
const REDUCED_FADE: DotSpringSpec = { duration: 0.18, bounce: 0 };

const AUTO_MIN_SPAN = 16;
const AUTO_RANGE = 24;
const AUTO_ROOM_MARGIN = 5;
const AUTO_ATTACK = 0.04;
const AUTO_ROOM_FALL = 0.3;
const AUTO_ROOM_RISE = 6;

export const DEFAULT_DOT_SCOPE_CONFIG: DotScopeConfig = {
  columns: 39,
  rows: 7,
  pitch: 2.6,
  width: 108,
  height: 20,
  edgeFade: 14,
  braidSpeed: 1,
  helixCycles: 1.6,
  gain: 1,
  response: 6.5,
  release: 0.15,
  historySpeed: 150,
  phosphor: 0.6,
  shimmerPass: 0.72,
  shimmer: 1,
  transition: 0.24,
  bounce: 0.12,
  autoRelease: 2.4,
  noiseFloor: -58,
};

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

const mix = (a: number, b: number, t: number): number => a + (b - a) * t;

const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const span = edge1 - edge0;
  if (Math.abs(span) < 1e-6) {
    return x < edge0 ? 0 : 1;
  }
  const t = clamp((x - edge0) / span, 0, 1);
  return t * t * (3 - 2 * t);
};

const bump = (distance: number, width: number): number => {
  const scaled = distance / width;
  return Math.exp(-(scaled * scaled));
};

const passPosition = (progress: number): number =>
  0.5 - 0.5 * Math.cos(PI * clamp(progress, 0, 1));

export const createSpring = (value: number): DotSpring => ({
  x: value,
  v: 0,
  target: value,
});

type StepSpringArgs = {
  readonly target: number;
  readonly spec: DotSpringSpec;
  readonly dt: number;
};

/** Exact closed-form analytical damped harmonic oscillator step. */
export const stepSpring = (
  spring: DotSpring,
  { target, spec, dt }: StepSpringArgs,
): void => {
  spring.target = target;
  if (dt <= 0 || !Number.isFinite(dt)) {
    return;
  }
  const omega = TAU / Math.max(spec.duration, 0.01);
  const zeta =
    spec.bounce >= 0
      ? Math.max(1 - spec.bounce, 0)
      : 1 / Math.max(1 + spec.bounce, 0.01);
  const x0 = spring.x - target;
  const v0 = spring.v;

  if (zeta < 1 - CRITICAL_TOLERANCE) {
    const decay = zeta * omega;
    const omegaD = omega * Math.sqrt(1 - zeta * zeta);
    const expTerm = Math.exp(-decay * dt);
    const s = Math.sin(omegaD * dt);
    const c = Math.cos(omegaD * dt);
    const sinOverD = s / omegaD;
    spring.x = target + expTerm * (x0 * (c + decay * sinOverD) + v0 * sinOverD);
    spring.v =
      expTerm * (-x0 * omega * omega * sinOverD + v0 * (c - decay * sinOverD));
  } else if (zeta > 1 + CRITICAL_TOLERANCE) {
    const root = Math.sqrt(zeta * zeta - 1);
    const rootSum = zeta + root;
    const slowRoot = -omega / rootSum;
    const fastRoot = -omega * rootSum;
    const denom = slowRoot - fastRoot;
    const slowExp = Math.exp(slowRoot * dt);
    const fastExp = Math.exp(fastRoot * dt);
    const p00 = (-fastRoot * slowExp + slowRoot * fastExp) / denom;
    const p01 = (slowExp - fastExp) / denom;
    const p10 = (slowRoot * fastRoot * (fastExp - slowExp)) / denom;
    const p11 = (slowRoot * slowExp - fastRoot * fastExp) / denom;
    spring.x = target + p00 * x0 + p01 * v0;
    spring.v = p10 * x0 + p11 * v0;
  } else {
    const expTerm = Math.exp(-omega * dt);
    const c = v0 + omega * x0;
    spring.x = target + (x0 + c * dt) * expTerm;
    spring.v = (v0 - omega * c * dt) * expTerm;
  }
};

export const createAutoLevel = (): AutoLevel => ({
  peak: -30,
  room: -55,
});

type StepAutoLevelArgs = {
  readonly loudness: number;
  readonly dt: number;
  readonly release: number;
  readonly noiseFloor: number;
};

/** Adapts to room noise floor and speaker peak, returning a 0..1 voice level. */
export const stepAutoLevel = (
  auto: AutoLevel,
  { loudness, dt, release, noiseFloor }: StepAutoLevelArgs,
): number => {
  const db = Number.isFinite(loudness)
    ? Math.max(loudness, SILENT_DBFS)
    : SILENT_DBFS;
  const follow = (current: number, target: number, time: number): number =>
    current + (target - current) * (1 - Math.exp(-dt / Math.max(time, 1e-3)));

  auto.room = follow(
    auto.room,
    db,
    db < auto.room ? AUTO_ROOM_FALL : AUTO_ROOM_RISE,
  );
  const lowest = Math.max(auto.room, noiseFloor) + AUTO_MIN_SPAN;
  auto.peak =
    db > auto.peak
      ? follow(auto.peak, db, AUTO_ATTACK)
      : follow(auto.peak, lowest, release);
  auto.peak = Math.max(auto.peak, lowest);
  const low = Math.max(
    Math.max(auto.room, noiseFloor) + AUTO_ROOM_MARGIN,
    auto.peak - AUTO_RANGE,
  );
  return clamp((db - low) / Math.max(auto.peak - low, 1), 0, 1);
};

const createVoice = (): VoiceState => ({
  level: 0,
  reservoir: 0,
  energy: 0,
  kick: 0,
  kickVelocity: 0,
  band: 0,
});

const stepVoice = (voice: VoiceState, raw: number, h: number): void => {
  const previous = voice.level;
  const levelTime = raw > voice.level ? 0.035 : 0.095;
  voice.level += (raw - voice.level) * (1 - Math.exp(-h / levelTime));
  const rise = Math.max((voice.level - previous) / h, 0);
  voice.reservoir +=
    (1.75 * voice.level * voice.level - voice.reservoir / 1.8) * h;
  voice.energy = 1 - Math.exp(-voice.reservoir * 1.45);
  const w = TAU * 1.3;
  const z = 0.22;
  voice.kickVelocity +=
    (-w * w * voice.kick -
      2 * z * w * voice.kickVelocity +
      15 * rise +
      2.2 * voice.level) *
    h;
  voice.kick += voice.kickVelocity * h;
  const bandTime = raw > voice.band ? 0.025 : 0.14;
  voice.band += (raw - voice.band) * (1 - Math.exp(-h / bandTime));
};

const createTrace = (
  phases: readonly [number, number, number, number],
): TraceState => ({
  envelope: 0,
  amplitude: 0,
  amplitudeVelocity: 0,
  phases: [phases[0], phases[1], phases[2], phases[3]],
  history: new Float32Array(HISTORY * HISTORY_STRIDE),
  head: 0,
});

type TickTraceArgs = {
  readonly voice: VoiceState;
  readonly live: number;
  readonly speed: number;
  readonly config: DotScopeConfig;
  readonly h: number;
};

const tickTrace = (
  trace: TraceState,
  { voice, live, speed, config, h }: TickTraceArgs,
): void => {
  const envTime = voice.level > trace.envelope ? 0.022 : config.release;
  trace.envelope +=
    (voice.level - trace.envelope) * (1 - Math.exp(-h / envTime));

  const w = TAU * config.response;
  const z = 0.52;
  trace.amplitudeVelocity +=
    (-w * w * (trace.amplitude - trace.envelope) -
      2 * z * w * trace.amplitudeVelocity) *
    h;
  trace.amplitude += trace.amplitudeVelocity * h;

  const go = 0.6 + 1.1 * Math.min(trace.envelope * 1.6, 1);
  for (let c = 0; c < 4; c += 1) {
    const speedHz = SPEEDS[c] ?? 1;
    const current = trace.phases[c] ?? 0;
    trace.phases[c] = (current + h * TAU * speedHz * go * speed) % TAU;
  }

  const emphasis = 0.35 + 0.65 * Math.min(voice.band / (voice.band + 0.06), 2);
  const offset = trace.head * HISTORY_STRIDE;
  const amplitude = Math.max(trace.amplitude, 0) * live;
  trace.history[offset] = amplitude;
  for (let c = 0; c < 4; c += 1) {
    const base = BASE_HARMONICS[c] ?? 0.2;
    trace.history[offset + 1 + c] = amplitude * base * emphasis;
  }
  trace.head = (trace.head + 1) % HISTORY;
};

const tracePast = (
  trace: TraceState,
  delay: number,
  channel: number,
): number => {
  const d = Math.min(delay / STEP, HISTORY - 2);
  const i = Math.floor(d);
  const k = d - i;
  const a = (trace.head + 2 * HISTORY - 1 - i) % HISTORY;
  const b = (a + HISTORY - 1) % HISTORY;
  const va = trace.history[a * HISTORY_STRIDE + channel] ?? 0;
  const vb = trace.history[b * HISTORY_STRIDE + channel] ?? 0;
  return va * (1 - k) + vb * k;
};

export const createDotScopeState = (
  overrides?: Partial<DotScopeConfig>,
): DotScopeState => {
  const config: DotScopeConfig = {
    ...DEFAULT_DOT_SCOPE_CONFIG,
    ...overrides,
  };
  const dotCount = config.columns * config.rows;
  const sampleCount = (config.columns - 1) * SAMPLES_PER_COLUMN + 1;
  return {
    config,
    phase: DOT_SCOPE_PHASES.hidden,
    elapsed: 0,
    time: 0,
    pending: 0,
    steps: 0,
    reduceMotion: false,
    auto: createAutoLevel(),
    level: 0,
    live: 0,
    carrier: 0,
    flowOffset: 0,
    flowTurn: 0,
    grid: 0,
    voices: [createVoice(), createVoice()],
    traces: [
      createTrace([0.1, 1.7, 3.3, 4.6]),
      createTrace([2.4, 0.6, 5.1, 1.9]),
    ],
    head: [new Float32Array(dotCount), new Float32Array(dotCount)],
    tail: [new Float32Array(dotCount), new Float32Array(dotCount)],
    dots: new Float32Array(dotCount * 2),
    ys: [new Float32Array(sampleCount), new Float32Array(sampleCount)],
    brightness: [new Float32Array(sampleCount), new Float32Array(sampleCount)],
    opacity: createSpring(0),
    cool: createSpring(0),
  };
};

const flowSpacing = (config: DotScopeConfig): number =>
  FLOW_SPACING_RATIO * config.width;

const flowSpeed = (config: DotScopeConfig): number =>
  flowSpacing(config) / (2 * Math.max(config.shimmerPass, 0.05));

const scanAt = (
  envelope: ScanEnvelope,
  x: number,
): readonly [amplitude: number, brightness: number, swell: number] => {
  if (envelope.kind === "enter") {
    const d = Math.abs(x);
    const drawn =
      envelope.unfold *
      (1 -
        smoothstep(
          Math.max(envelope.reach - 14, 0),
          Math.max(envelope.reach, 0.001),
          d,
        ));
    const amplitude =
      drawn *
      (1 -
        smoothstep(
          Math.max(envelope.reach - 22, 0),
          Math.max(envelope.reach - 3, 0.001),
          d,
        ));
    const beam = envelope.head * bump(d - envelope.reach, 6);
    const swell =
      1.8 *
      envelope.unfold *
      (envelope.head / 2.8) *
      bump(d - Math.max(envelope.reach - 14, 0), 14);
    return [amplitude, amplitude + beam, swell];
  }
  const wrapped =
    ((((x - envelope.offset + envelope.spacing / 2) % envelope.spacing) +
      envelope.spacing) %
      envelope.spacing) -
    envelope.spacing / 2;
  const light = bump(wrapped, 7);
  return [1, 1 + envelope.head * light, envelope.swell * light];
};

const currentScan = (state: DotScopeState): ScanState => {
  const { config, elapsed, phase, reduceMotion } = state;
  if (reduceMotion) {
    return {
      helix: 1,
      decay: 1,
      tail: 1,
      grid: 1,
      envelope: {
        kind: "enter",
        reach: 1e4,
        head: 0,
        unfold: 1,
      },
    };
  }
  if (phase === DOT_SCOPE_PHASES.finishing) {
    const enter = smoothstep(0, 0.35, elapsed);
    return {
      helix: 1 + (WORK_HELIX - 1) * enter,
      decay: 1,
      tail: 1,
      grid: 1,
      envelope: {
        kind: "work",
        offset: state.flowOffset,
        spacing: flowSpacing(config),
        head: 2.5 * smoothstep(0.05, 0.3, elapsed) * config.shimmer,
        swell: 0.9 * enter,
      },
    };
  }
  return {
    helix: 1,
    decay: 1,
    tail: 1,
    grid: Math.min(elapsed / 0.3, 1),
    envelope: {
      kind: "enter",
      reach: (config.width / 2 + 12) * passPosition(elapsed / ENTER_DURATION),
      head: 2.8 * (1 - smoothstep(0.08, ENTER_DURATION, elapsed)),
      unfold: smoothstep(0, 0.1, elapsed),
    },
  };
};

const sampleTraces = (state: DotScopeState, scan: ScanState): void => {
  const { columns, rows, pitch, width, helixCycles, historySpeed } =
    state.config;
  const sub = SAMPLES_PER_COLUMN;
  const samples = (columns - 1) * sub + 1;
  const mid = (rows - 1) / 2;
  const half = Math.max(mid - 0.45, 0.5);
  const breath = state.reduceMotion
    ? 0.5
    : 0.5 + 0.5 * Math.sin((state.time * TAU) / BREATH_PERIOD);
  const rest = (0.55 + 0.35 * breath) * (0.4 + 0.6 * state.live) * scan.helix;
  const halfWidth = width / 2;

  for (let k = 0; k < 2; k += 1) {
    const trace = state.traces[k];
    const ys = state.ys[k];
    const brightness = state.brightness[k];
    if (!trace || !ys || !brightness) {
      continue;
    }
    const sign = k === 0 ? 1 : -1;
    for (let s = 0; s < samples; s += 1) {
      const x = (s / sub - (columns - 1) / 2) * pitch;
      if (Math.abs(x) > halfWidth) {
        ys[s] = mid;
        brightness[s] = 0;
        continue;
      }
      const [amplitude, bright, swell] = scanAt(scan.envelope, x);
      const own = Math.abs(x);
      const xn = (x + halfWidth) / width;
      const ends = Math.min(
        smoothstep(-halfWidth + 3, -halfWidth + 17, x),
        smoothstep(-halfWidth + 3, -halfWidth + 17, -x),
      );
      const reach = 1 - 0.8 * smoothstep(14, halfWidth, own);
      const delay = own / historySpeed;
      const a = tracePast(trace, delay, 0);
      let spread = 0;
      for (let c = 0; c < 4; c += 1) {
        const spatial = SPATIAL_FREQS[c] ?? 1.4;
        const phase = trace.phases[c] ?? 0;
        spread +=
          tracePast(trace, delay, 1 + c) * Math.sin(TAU * spatial * xn - phase);
      }
      const helix =
        (rest + swell + half * 0.55 * a * reach) *
        Math.sin(TAU * helixCycles * xn - state.carrier);
      const y =
        half *
        Math.tanh((helix + half * 0.7 * spread * reach) / half) *
        ends *
        amplitude;
      ys[s] = mid - sign * y;
      const spatial = (0.3 + 0.7 * Math.min(a * 1.8, 1)) * (0.45 + 0.55 * ends);
      brightness[s] =
        spatial * amplitude + 0.36 * Math.max(bright - amplitude, 0);
    }
    for (let s = 0; s < samples; s += 1) {
      const nextY = ys[Math.min(s + 1, samples - 1)] ?? mid;
      const prevY = ys[Math.max(s - 1, 0)] ?? mid;
      const slope = ((nextY - prevY) * sub) / 2;
      const current = brightness[s] ?? 0;
      brightness[s] =
        current * (1 - 0.55 + 0.55 / Math.sqrt(1 + 0.22 * slope * slope));
    }
  }
};

const rasterizeDots = (
  state: DotScopeState,
  scan: ScanState,
  hb: number,
): void => {
  const { columns, rows, phosphor } = state.config;
  const sub = SAMPLES_PER_COLUMN;
  const samples = (columns - 1) * sub + 1;
  const mid = (rows - 1) / 2;
  const headKeep = Math.exp(-hb / (PHOSPHOR_HEAD * scan.decay));
  const tailKeep = Math.exp(-hb / (phosphor * scan.decay));
  const dx = 1 / sub;

  for (let i = 0; i < columns; i += 1) {
    const s0 = Math.max(i - 3, 0) * sub;
    const s1 = Math.min((i + 3) * sub, samples - 1);
    for (let j = 0; j < rows; j += 1) {
      const n = j * columns + i;
      let now = 0;
      let total = 0;
      let lit0 = 0;
      let lit1 = 0;
      for (let k = 0; k < 2; k += 1) {
        const ys = state.ys[k];
        const brightness = state.brightness[k];
        const headBuf = state.head[k];
        const tailBuf = state.tail[k];
        if (!ys || !brightness || !headBuf || !tailBuf) {
          continue;
        }
        let best = Number.POSITIVE_INFINITY;
        let nearest = i * sub;
        for (let s = s0; s < s1; s += 1) {
          const ay = ys[s] ?? mid;
          const dy = (ys[s + 1] ?? mid) - ay;
          const px = i - s * dx;
          const py = j - ay;
          const t = clamp((px * dx + py * dy) / (dx * dx + dy * dy), 0, 1);
          const ex = px - t * dx;
          const ey = py - t * dy;
          const d2 = ex * ex + ey * ey;
          if (d2 < best) {
            best = d2;
            nearest = s;
          }
        }
        const bright = brightness[nearest] ?? 0;
        const onBeam = Math.exp(-best / 0.25);
        const instant =
          Math.min(onBeam + 0.5 * Math.exp(-Math.sqrt(best) / 0.8), 1.2) *
          bright;
        const core = onBeam * bright;
        const headVal = Math.max((headBuf[n] ?? 0) * headKeep, core);
        headBuf[n] = headVal;
        const tailVal = Math.max((tailBuf[n] ?? 0) * tailKeep, core);
        tailBuf[n] = tailVal;
        const light = Math.max(instant, headVal, 0.55 * scan.tail * tailVal);
        if (k === 0) {
          lit0 = light;
        } else {
          lit1 = light;
        }
        now += instant;
        total += light;
      }
      const power = 1 - (1 - Math.min(lit0, 1)) * (1 - Math.min(lit1, 1));
      state.dots[n * 2] = clamp(power, 0, 1);
      state.dots[n * 2 + 1] = Math.min(now / Math.max(total, 1e-4), 1);
    }
  }
};

const stepBeam = (state: DotScopeState, hb: number): void => {
  const scan = currentScan(state);
  state.grid = scan.grid;
  sampleTraces(state, scan);
  rasterizeDots(state, scan, hb);
};

const stepSimulation = (state: DotScopeState, frame: DotScopeFrame): void => {
  const h = STEP;
  const { config } = state;
  const listening = state.phase === DOT_SCOPE_PHASES.listening;
  const level =
    listening && !frame.reduceMotion
      ? clamp(
          (state.level = stepAutoLevel(state.auto, {
            loudness: frame.loudness,
            dt: h,
            release: config.autoRelease,
            noiseFloor: config.noiseFloor,
          })) * config.gain,
          0,
          1,
        )
      : ((state.level = 0), 0);

  stepVoice(state.voices[0], level, h);
  stepVoice(state.voices[1], level * 0.85, h);

  const liveTarget = listening ? 1 : 0;
  state.live = frame.reduceMotion
    ? liveTarget
    : state.live + (liveTarget - state.live) * (1 - Math.exp(-h / 0.55));

  const speed = frame.reduceMotion ? 0 : config.braidSpeed;
  tickTrace(state.traces[0], {
    voice: state.voices[0],
    live: state.live,
    speed,
    config,
    h,
  });
  tickTrace(state.traces[1], {
    voice: state.voices[1],
    live: state.live,
    speed,
    config,
    h,
  });

  const energy = Math.max(state.voices[0].energy, state.voices[1].energy);
  const finishing = state.phase === DOT_SCOPE_PHASES.finishing;
  state.flowTurn +=
    ((finishing ? 1 : 0) - state.flowTurn) * (1 - Math.exp(-h / 0.25));
  if (finishing && !frame.reduceMotion) {
    state.flowOffset += flowSpeed(config) * h;
  }
  const restTurn = CARRIER_REST + 0.22 * energy;
  const flowTurnHz =
    (flowSpeed(config) * config.helixCycles) / Math.max(config.width, 1);
  const turn = restTurn + (flowTurnHz - restTurn) * state.flowTurn;
  state.carrier = (state.carrier + h * TAU * turn * speed) % TAU;

  const shownTarget = state.phase === DOT_SCOPE_PHASES.hidden ? 0 : 1;
  const coolTarget = finishing ? 1 : 0;
  const spec = frame.reduceMotion
    ? REDUCED_FADE
    : { duration: config.transition, bounce: 0 };
  stepSpring(state.opacity, { target: shownTarget, spec, dt: h });
  stepSpring(state.cool, { target: coolTarget, spec, dt: h });

  state.elapsed += h;
  state.time += h;
  state.steps += 1;
  if (state.steps % 2 === 0) {
    stepBeam(state, 2 * h);
  }
};

const INITIAL_TRACE_PHASES: readonly [
  readonly [number, number, number, number],
  readonly [number, number, number, number],
] = [
  [0.1, 1.7, 3.3, 4.6],
  [2.4, 0.6, 5.1, 1.9],
];

const clearSpeechBuffers = (state: DotScopeState): void => {
  state.level = 0;
  state.carrier = 0;
  state.flowOffset = 0;
  state.flowTurn = 0;
  for (let k = 0; k < 2; k += 1) {
    const voice = state.voices[k];
    if (voice) {
      voice.level = 0;
      voice.reservoir = 0;
      voice.energy = 0;
      voice.kick = 0;
      voice.kickVelocity = 0;
      voice.band = 0;
    }
    const trace = state.traces[k];
    const initialPhases = INITIAL_TRACE_PHASES[k];
    if (trace && initialPhases) {
      trace.envelope = 0;
      trace.amplitude = 0;
      trace.amplitudeVelocity = 0;
      trace.phases[0] = initialPhases[0];
      trace.phases[1] = initialPhases[1];
      trace.phases[2] = initialPhases[2];
      trace.phases[3] = initialPhases[3];
      trace.history.fill(0);
      trace.head = 0;
    }
    state.head[k]?.fill(0);
    state.tail[k]?.fill(0);
  }
  state.dots.fill(0);
};

/** Advances the simulation by `dt` seconds in fixed 240 Hz steps. */
export const advanceDotScope = (
  state: DotScopeState,
  dt: number,
  frame: DotScopeFrame,
): void => {
  if (frame.phase !== state.phase) {
    if (frame.phase === DOT_SCOPE_PHASES.finishing) {
      state.flowOffset = -state.config.width / 2 - 4;
    }
    state.phase = frame.phase;
    state.elapsed = 0;
  }
  const enteredReducedMotion = frame.reduceMotion && !state.reduceMotion;
  state.reduceMotion = frame.reduceMotion;
  if (enteredReducedMotion) {
    clearSpeechBuffers(state);
    state.live = state.phase === DOT_SCOPE_PHASES.listening ? 1 : 0;
    stepBeam(state, 0);
  }
  state.pending += clamp(Number.isFinite(dt) ? dt : 0, 0, 0.25);
  while (state.pending >= STEP) {
    state.pending -= STEP;
    stepSimulation(state, frame);
  }
};

export const readDotScopePose = (state: DotScopeState): DotScopePose => ({
  opacity: clamp(state.opacity.x, 0, 1),
  cool: clamp(state.cool.x, 0, 1),
  grid: state.grid,
  live: state.live,
  level: clamp(state.voices[0].level, 0, 1),
});

/** Whether the animation loop can pause without missing visual updates. */
export const isDotScopeSettled = (state: DotScopeState): boolean => {
  if (state.phase === DOT_SCOPE_PHASES.hidden) {
    return (
      state.opacity.target === 0 &&
      state.opacity.x < SETTLED_EPSILON &&
      Math.abs(state.opacity.v) < 0.05
    );
  }
  if (state.reduceMotion) {
    return (
      state.steps >= 2 &&
      Math.abs(state.opacity.x - state.opacity.target) < SETTLED_EPSILON &&
      Math.abs(state.cool.x - state.cool.target) < SETTLED_EPSILON
    );
  }
  return false;
};

/** Soft horizontal edge fade so dots dissolve cleanly at both strip ends. */
export const dotEdgeMask = (
  x: number,
  halfWidth: number,
  edgeFade: number,
): number => {
  if (edgeFade <= 0.01) {
    return 1;
  }
  const fromLeft = x + halfWidth;
  const fromRight = halfWidth - x;
  return Math.min(
    smoothstep(0, edgeFade, fromLeft),
    smoothstep(0, edgeFade, fromRight),
  );
};

export type DotVisualInput = {
  readonly power: number;
  readonly fresh: number;
  readonly rowNorm: number;
  readonly mask: number;
  readonly live: number;
  readonly cool: number;
  readonly grid: number;
  readonly isDark: boolean;
};

export type DotVisual = {
  readonly alpha: number;
  readonly radiusScale: number;
  readonly coreMix: number;
};

/** Computes per-dot opacity, radius factor (relative to pitch), and core blend. */
export const computeDotVisual = ({
  power,
  fresh,
  rowNorm,
  mask,
  live,
  cool,
  grid,
  isDark,
}: DotVisualInput): DotVisual => {
  const clampedPower = clamp(power, 1e-5, 1);
  const clampedFresh = clamp(fresh, 0, 1);
  const unlit = isDark ? 0.07 : 0.095;
  const full = isDark ? 0.94 : 0.92;
  const curveExp = isDark ? 0.9 : 0.76;
  const presence = 0.5 + 0.5 * Math.max(live, cool);
  const floorAlpha =
    unlit * (1 - 0.7 * smoothstep(0.35, 0.95, rowNorm)) * presence * grid;
  const exponent = curveExp * mix(1.4, 1, clampedFresh);
  const rawAlpha = floorAlpha + (full - floorAlpha) * clampedPower ** exponent;
  const alpha = clamp(rawAlpha * mask, 0, 1);
  const radiusScale =
    (0.25 + 0.17 * clampedPower ** 0.6) *
    mix(1, mix(0.82, 1, clampedFresh), smoothstep(0.03, 0.2, clampedPower));
  const coreMix =
    clamp(clampedPower * clampedPower * 1.1, 0, 0.9) *
    mix(0.3, 1, clampedFresh);
  return { alpha, radiusScale, coreMix };
};

export const mixRgb = (a: RgbColor, b: RgbColor, t: number): RgbColor => {
  const k = clamp(t, 0, 1);
  return [
    Math.round(mix(a[0], b[0], k)),
    Math.round(mix(a[1], b[1], k)),
    Math.round(mix(a[2], b[2], k)),
  ];
};

const DARK_ACTIVE_BASE: RgbColor = [219, 212, 196];
const DARK_ACTIVE_CORE: RgbColor = [250, 245, 235];
const DARK_COOL_BASE: RgbColor = [166, 194, 224];
const DARK_COOL_CORE: RgbColor = [226, 238, 250];

const LIGHT_ACTIVE_BASE: RgbColor = [82, 74, 64];
const LIGHT_ACTIVE_CORE: RgbColor = [28, 25, 23];
const LIGHT_COOL_BASE: RgbColor = [76, 108, 146];
const LIGHT_COOL_CORE: RgbColor = [42, 68, 102];

/** Theme-aware dot palette transitioning from warm neutral while listening to
 *  cool slate-blue while finishing. */
export const resolveDotScopePalette = (
  isDark: boolean,
  cool: number,
): DotScopePalette => {
  const activeBase = isDark ? DARK_ACTIVE_BASE : LIGHT_ACTIVE_BASE;
  const activeCore = isDark ? DARK_ACTIVE_CORE : LIGHT_ACTIVE_CORE;
  const coolBase = isDark ? DARK_COOL_BASE : LIGHT_COOL_BASE;
  const coolCore = isDark ? DARK_COOL_CORE : LIGHT_COOL_CORE;
  return {
    base: mixRgb(activeBase, coolBase, cool),
    core: mixRgb(activeCore, coolCore, cool),
  };
};
