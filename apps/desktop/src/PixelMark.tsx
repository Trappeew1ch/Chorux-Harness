interface PixelMarkProps {
  size?: number;
  className?: string;
  title?: string;
  accent?: string;
}

// 18×18 Eye of Horus. A silver pupil distinguishes the center.
const GRID = [
  "..................",
  "..................",
  "...############...",
  "..##..........##..",
  "..##..........##..",
  "..................",
  ".....########.....",
  "....##......##....",
  "...##..####..##...",
  "...##.##oo##.##...",
  "...##.##oo##.##...",
  "...##..####..##...",
  "....##......##....",
  ".....########.....",
  "........##........",
  ".......####.......",
  ".....###..###.....",
  "..................",
];

export function PixelMark({ size = 24, className, title = "Chorux", accent = "var(--agent-accent, #b9bec8)" }: PixelMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      className={className}
      role="img"
      aria-label={title}
      shapeRendering="crispEdges"
      style={{ display: "block" }}
    >
      {GRID.flatMap((row, y) => [...row].map((cell, x) => {
        if (cell === ".") return null;
        return (
          <rect
            key={`${x}-${y}`}
            x={x}
            y={y}
            width={1}
            height={1}
            fill={cell === "o" ? accent : "currentColor"}
          />
        );
      }))}
    </svg>
  );
}
