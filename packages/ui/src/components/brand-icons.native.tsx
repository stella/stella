import Svg, { Path, Rect } from "react-native-svg";

import {
  APPLE_PATH,
  GOOGLE_PATHS,
  MICROSOFT_TILES,
} from "./brand-icons.shared";

export const AppleIcon = ({ size, color }: BrandIconProps) => (
  <Svg accessible={false} height={size} width={size} viewBox="0 0 24 24">
    <Path d={APPLE_PATH} fill={color} />
  </Svg>
);

export const GoogleIcon = ({ size }: BrandIconProps) => (
  <Svg accessible={false} height={size} width={size} viewBox="0 0 24 24">
    {GOOGLE_PATHS.map((path) => (
      <Path key={path.fill} {...path} />
    ))}
  </Svg>
);

export const MicrosoftIcon = ({ size }: BrandIconProps) => (
  <Svg accessible={false} height={size} width={size} viewBox="0 0 21 21">
    {MICROSOFT_TILES.map((tile) => (
      <Rect key={tile.fill} height={9} width={9} {...tile} />
    ))}
  </Svg>
);

type BrandIconProps = { size: number; color: string };
