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

export function Mark({ size = 20, pupil = "#8a8a8a" }: { size?: number; pupil?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 18 18"
      role="img"
      aria-label="Chorux"
      shapeRendering="crispEdges"
    >
      {GRID.flatMap((row, y) =>
        [...row].map((cell, x) => {
          if (cell === ".") return null;
          return (
            <rect
              key={`${x}-${y}`}
              x={x}
              y={y}
              width={1}
              height={1}
              fill={cell === "o" ? pupil : "currentColor"}
            />
          );
        }),
      )}
    </svg>
  );
}
