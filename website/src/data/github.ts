export const REPOSITORY = "Trappeew1ch/Chorux-Harness";
export const REPOSITORY_URL = `https://github.com/${REPOSITORY}`;
export const REPOSITORY_NAME = REPOSITORY.split("/")[1];
export const SITE_URL = "https://trappeew1ch.github.io/Chorux-Harness/";

export const QUICKSTART_COMMANDS = [
  `git clone ${REPOSITORY_URL}.git`,
  `cd ${REPOSITORY_NAME}`,
  "bun install --frozen-lockfile",
  "bun run build:ui",
  "CHORUX_PROVIDER=mock bun run dev",
];
