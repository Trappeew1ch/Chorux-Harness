export const prompt = `Fix invoice.js. Only modify invoice.js. Preserve its ESM export summarizeInvoice(lines). Each input line is { quantity, unitCents, discountBasisPoints? }, with nonnegative safe integer quantities and unit prices. All monetary intermediates stay within the safe integer range. Discount basis points are integers from 0 to 10000. A missing discount means zero. Calculate subtotalCents as the sum of quantity times unitCents. Discounts are applied to each whole line and rounded half up to the nearest cent before adding. Return { subtotalCents, discountCents, totalCents }. Empty input yields zero for all fields. Preserve the input. Make the change in the workspace. You may run node --test example.test.js to check it. The evaluator will run additional tests after you finish.`;

export const files = {
  "invoice.js": `export function summarizeInvoice(lines) {
  let subtotalCents = 0;
  let discountCents = 0;
  for (const { quantity, unitCents, discountBasisPoints = 0 } of lines) {
    subtotalCents += quantity * unitCents;
    discountCents += Math.floor(unitCents * discountBasisPoints / 10000);
  }
  return { subtotalCents, discountCents, totalCents: subtotalCents - discountCents };
}
`,
  "example.test.js": `import assert from "node:assert/strict";
import test from "node:test";
import { summarizeInvoice } from "./invoice.js";
test("round the pair discount after calculating the line total", () => {
  assert.deepEqual(summarizeInvoice([{ quantity: 2, unitCents: 25, discountBasisPoints: 1000 }]),
    { subtotalCents: 50, discountCents: 5, totalCents: 45 });
});
`,
  "package.json": '{"type":"module"}\n',
};

export function cases() {
  const samples = [
    { lines: [], expected: [0, 0, 0] },
    { lines: [{ quantity: 1, unitCents: 99 }], expected: [99, 0, 99] },
    { lines: [{ quantity: 1, unitCents: 5, discountBasisPoints: 1000 }], expected: [5, 1, 4] },
    { lines: Array.from({ length: 2 }, () => ({ quantity: 1, unitCents: 5, discountBasisPoints: 1000 })), expected: [10, 2, 8] },
    { lines: [{ quantity: 3, unitCents: 1299, discountBasisPoints: 1500 }, { quantity: 2, unitCents: 2499, discountBasisPoints: 2000 }], expected: [8895, 1585, 7310] },
    { lines: [{ quantity: 0, unitCents: 900, discountBasisPoints: 10000 }, { quantity: 2, unitCents: 89, discountBasisPoints: 10000 }], expected: [178, 178, 0] },
  ];
  return samples.map(({ lines, expected }) => ({
    lines, expected: { subtotalCents: expected[0], discountCents: expected[1], totalCents: expected[2] },
  }));
}
