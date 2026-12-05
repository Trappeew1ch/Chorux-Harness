import { useId } from "react";
import type { BotAppearance } from "../../../packages/core/src/bot-identity";
import { classNames } from "./util";

export const BOT_SHAPE_PATHS: Record<BotAppearance["shape"], string> = {
  round: "M48 6a42 42 0 1 1 0 84a42 42 0 1 1 0-84Z",
  square: "M24 10h48a14 14 0 0 1 14 14v48a14 14 0 0 1-14 14H24a14 14 0 0 1-14-14V24a14 14 0 0 1 14-14Z",
  triangle: "M36 13c5-10 19-10 24 0l27 46c8 14-2 26-15 26H24C11 85 1 73 9 59Z",
  diamond: "M35 12q13-11 26 0l23 22q14 14 0 28L61 84q-13 11-26 0L12 62q-14-14 0-28Z",
  hex: "M32 10h32c5 0 9 3 11 7l15 25c2 4 2 8 0 12L75 79c-2 4-6 7-11 7H32c-5 0-9-3-11-7L6 54c-2-4-2-8 0-12l15-25c2-4 6-7 11-7Z",
  clover: "M48 18C52 6 72 6 72 24C90 24 90 44 78 48C90 52 90 72 72 72C72 90 52 90 48 78C44 90 24 90 24 72C6 72 6 52 18 48C6 44 6 24 24 24C24 6 44 6 48 18Z",
};

const FACES: Record<BotAppearance["gaze"], { eyes: string; smile: string; y: number }> = {
  calm: { eyes: "M38 39v9m20-9v9", smile: "M45 58q3 3 6 0", y: 0 },
  side: { eyes: "M44 39v9m16-9v9", smile: "M49 57q3 3 6 0", y: 1 },
  bright: { eyes: "M38 41v6m20-7v9", smile: "M43 57q5 6 10 0", y: 6 },
  focused: { eyes: "M37 40l4 6m18-6-4 6", smile: "M46 58h4", y: 0 },
};

export function BotFace({ appearance, working = false, size = 36 }: { appearance: BotAppearance; working?: boolean; size?: number }) {
  const gradient = useId();
  const shine = useId();
  const glint = useId();
  const { hue, shape, gaze } = appearance;
  const face = FACES[gaze] ?? FACES.calm;
  const path = BOT_SHAPE_PATHS[shape] ?? BOT_SHAPE_PATHS.round;
  return (
    <svg className={classNames("bot-orb", working && "working")} viewBox="0 0 96 96"
      width={size} height={size} aria-hidden="true" data-shape={shape} data-gaze={gaze} data-hue={hue.toFixed(2)}>
      <defs>
        <radialGradient id={gradient} cx=".3" cy=".2" r=".86">
          <stop stopColor={`hsl(${hue} 62% 84%)`} />
          <stop offset=".5" stopColor={`hsl(${hue} 50% 58%)`} />
          <stop offset="1" stopColor={`hsl(${hue} 42% 35%)`} />
        </radialGradient>
        <linearGradient id={shine} x2=".7" y2="1">
          <stop stopColor="#fff" stopOpacity=".66" />
          <stop offset=".55" stopColor="#fff" stopOpacity=".08" />
          <stop offset="1" stopColor="#fff" stopOpacity=".24" />
        </linearGradient>
        <radialGradient id={glint} cx=".5" cy=".35" r=".5">
          <stop stopColor="#fff" stopOpacity=".45" />
          <stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <path d={path} fill={`url(#${gradient})`} stroke={`url(#${shine})`} strokeWidth="1.6" />
      <ellipse cx="40" cy="24" rx="18" ry="8" fill={`url(#${glint})`} opacity=".55" />
      <g transform={`translate(0 ${face.y})`} fill="none" stroke="#151722" strokeLinecap="round">
        <path className="bot-orb-eyes" d={face.eyes} strokeWidth="7" />
        <path d={face.smile} strokeWidth="4.4" />
      </g>
    </svg>
  );
}
