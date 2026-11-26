import type { DocPage } from "./docs";
import { DOCS_RU_1 } from "./docs.ru.part1";
import { DOCS_RU_2 } from "./docs.ru.part2";
import { DOCS_RU_3 } from "./docs.ru.part3";

/** Russian documentation, same order and slugs as the English set. */
export const DOCS_RU: DocPage[] = [...DOCS_RU_1, ...DOCS_RU_2, ...DOCS_RU_3];

export function docBySlugRu(slug: string): DocPage | undefined {
  return DOCS_RU.find((d) => d.slug === slug);
}
