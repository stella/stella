import {
  AlignLeftIcon,
  ArrowRightLeftIcon,
  BabyIcon,
  BackpackIcon,
  BoxesIcon,
  CalculatorIcon,
  CarFrontIcon,
  ChartCandlestickIcon,
  ChessKnightIcon,
  ClapperboardIcon,
  CoinsIcon,
  CombineIcon,
  CpuIcon,
  EraserIcon,
  FlaskConicalIcon,
  FootprintsIcon,
  HandCoinsIcon,
  HandshakeIcon,
  HardHatIcon,
  HourglassIcon,
  HouseIcon,
  IdCardIcon,
  KeyRoundIcon,
  LandmarkIcon,
  LanguagesIcon,
  LeafIcon,
  LightbulbIcon,
  ListChecksIcon,
  LockKeyholeIcon,
  type LucideIcon,
  LuggageIcon,
  MailOpenIcon,
  MapIcon,
  MegaphoneIcon,
  MergeIcon,
  MicroscopeIcon,
  MilestoneIcon,
  NetworkIcon,
  NotebookPenIcon,
  PercentIcon,
  PiggyBankIcon,
  PlaneIcon,
  PresentationIcon,
  RadarIcon,
  ShieldCheckIcon,
  ShipIcon,
  ShoppingCartIcon,
  SignatureIcon,
  SirenIcon,
  SkillIcon,
  SpeechIcon,
  StampIcon,
  StethoscopeIcon,
  SwordsIcon,
  TagIcon,
  TreeDeciduousIcon,
  TrendingDownIcon,
  TrophyIcon,
  TruckIcon,
  UmbrellaIcon,
  WheatIcon,
  ZapIcon,
} from "../icons";
import { cn } from "../lib/utils";
import type { SkillIconName } from "../skill-icon";

/** The glyph of every icon a skill can carry. */
const SKILL_GLYPHS = {
  accident: CarFrontIcon,
  advertising: MegaphoneIcon,
  agriculture: WheatIcon,
  arbitration: MergeIcon,
  argument: SwordsIcon,
  aviation: PlaneIcon,
  banking: PiggyBankIcon,
  calculation: CalculatorIcon,
  cap: SkillIcon,
  checklist: ListChecksIcon,
  company: NetworkIcon,
  compare: ArrowRightLeftIcon,
  construction: HardHatIcon,
  consumer: ShoppingCartIcon,
  contract: SignatureIcon,
  court: LandmarkIcon,
  criminal: SirenIcon,
  deadline: HourglassIcon,
  education: BackpackIcon,
  employment: IdCardIcon,
  energy: ZapIcon,
  enforcement: HandCoinsIcon,
  environment: LeafIcon,
  evidence: FootprintsIcon,
  family: BabyIcon,
  health: StethoscopeIcon,
  hearing: SpeechIcon,
  immigration: LuggageIcon,
  inheritance: TreeDeciduousIcon,
  insolvency: TrendingDownIcon,
  insurance: UmbrellaIcon,
  invention: LightbulbIcon,
  investment: ChartCandlestickIcon,
  lease: KeyRoundIcon,
  letter: MailOpenIcon,
  media: ClapperboardIcon,
  medicine: FlaskConicalIcon,
  meeting: NotebookPenIcon,
  merger: CombineIcon,
  money: CoinsIcon,
  negotiation: HandshakeIcon,
  notary: StampIcon,
  planning: MapIcon,
  presentation: PresentationIcon,
  privacy: LockKeyholeIcon,
  procurement: BoxesIcon,
  property: HouseIcon,
  redaction: EraserIcon,
  research: MicroscopeIcon,
  risk: RadarIcon,
  security: ShieldCheckIcon,
  shipping: ShipIcon,
  sport: TrophyIcon,
  strategy: ChessKnightIcon,
  summary: AlignLeftIcon,
  tax: PercentIcon,
  technology: CpuIcon,
  timeline: MilestoneIcon,
  trademark: TagIcon,
  translation: LanguagesIcon,
  transport: TruckIcon,
} as const satisfies Record<SkillIconName, LucideIcon>;

/** The chip in a sentence: below this the drawing no longer reads. */
const SMALLEST_TILE = 16;

/** The tile is a quarter round, and its drawing leaves a fifth free around. */
const CORNER_SHARE = 0.25;
const GLYPH_SHARE = 0.625;

type SkillMarkProps = {
  /** Where the tile sits. Its look is the same everywhere. */
  className?: string | undefined;
  icon: SkillIconName;
  /** The tile's side in pixels, or `prose` inside running text, where it scales with the text. */
  size: number | "prose";
};

/**
 * One skill's own icon, always on the sky-blue tile that says "a skill". The
 * glyphs stay in this file, so none can be drawn without it, and nothing but a
 * skill wears the tile. Skills as a kind draw `SkillIcon`.
 */
export const SkillMark = ({ className, icon, size }: SkillMarkProps) => {
  const Glyph = SKILL_GLYPHS[icon];
  if (size === "prose") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-grid size-[1em] shrink-0 place-items-center bg-(--sky-day-tint) text-(--sky-day-text)",
          className,
        )}
        data-slot="skill-mark"
        style={{ borderRadius: `${CORNER_SHARE * 100}%` }}
      >
        {/* Menus and buttons size and fade the svgs inside them. */}
        <Glyph
          style={{
            height: `${GLYPH_SHARE * 100}%`,
            margin: 0,
            opacity: 1,
            width: `${GLYPH_SHARE * 100}%`,
          }}
        />
      </span>
    );
  }
  const side = Math.max(size, SMALLEST_TILE);
  const glyph = Math.round(side * GLYPH_SHARE);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-grid shrink-0 place-items-center bg-(--sky-day-tint) text-(--sky-day-text)",
        className,
      )}
      data-slot="skill-mark"
      style={{ borderRadius: side * CORNER_SHARE, height: side, width: side }}
    >
      {/* Menus and buttons size and fade the svgs inside them. */}
      <Glyph style={{ height: glyph, margin: 0, opacity: 1, width: glyph }} />
    </span>
  );
};
