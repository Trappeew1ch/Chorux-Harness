import { describe, expect, test } from "bun:test";
import { parseDsmlToolCalls, StreamMarkupFilter, stripLeakedToolMarkup } from "../src/index";

describe("DSML pseudo tool-call parser & sanitizer", () => {
  test("parses double fullwidth pipe DSML calls exactly as emitted by deepseek-v4.1-flash", () => {
    const raw = `<｜｜DSML｜｜ calls> <｜｜DSML｜｜ invoke name="Read"> <｜｜DSML｜｜ parameter name="file_path" string="true">/Users/bogdandrukovskij/Documents/Chorux/public-chorux/CHANGELOG.md</｜｜DSML｜｜ parameter> </｜｜DSML｜｜ invoke> <｜｜DSML｜｜ invoke name="Read"> <｜｜DSML｜｜ parameter name="file_path" string="true">/Users/bogdandrukovskij/Documents/Chorux/public-chorux/TODO.md</｜｜DSML｜｜ parameter> <｜｜DSML｜｜ parameter name="limit" string="false">50</｜｜DSML｜｜ parameter> </｜｜DSML｜｜ invoke> </｜｜DSML｜｜ calls>`;

    const parsed = parseDsmlToolCalls(raw);
    expect(parsed).toEqual([
      {
        id: "call_dsml_1",
        name: "Read",
        input: { file_path: "/Users/bogdandrukovskij/Documents/Chorux/public-chorux/CHANGELOG.md" },
      },
      {
        id: "call_dsml_2",
        name: "Read",
        input: { file_path: "/Users/bogdandrukovskij/Documents/Chorux/public-chorux/TODO.md", limit: 50 },
      },
    ]);
    expect(stripLeakedToolMarkup(raw)).toBe("");
  });

  test("parses single fullwidth and ASCII DSML function_calls plus coerces types and XML entities", () => {
    const raw = `Checking repo.\n<|DSML|function_calls>\n<|DSML|invoke name="Search">\n<|DSML|parameter name="query" string="true">a &lt; b &amp; c</|DSML|parameter>\n<|DSML|parameter name="caseSensitive" string="false">true</|DSML|parameter>\n<|DSML|parameter name="opts" string="false">{"max":10}</|DSML|parameter>\n</|DSML|invoke>\n</|DSML|function_calls>\nDone.`;
    expect(parseDsmlToolCalls(raw)).toEqual([
      {
        id: "call_dsml_1",
        name: "Search",
        input: { query: "a < b & c", caseSensitive: true, opts: { max: 10 } },
      },
    ]);
    expect(stripLeakedToolMarkup(raw)).toBe("Checking repo.\n\nDone.");
  });

  test("StreamMarkupFilter holds back split DSML tokens while streaming normal HTML/text immediately", () => {
    const filter = new StreamMarkupFilter();
    const chunks = [
      "Note: 1 < 2 is true.\n",
      "<",
      "｜｜DSML",
      "｜｜ calls>\n<｜｜DSML｜｜ invoke name=\"Read\">",
      "<｜｜DSML｜｜ parameter name=\"file_path\" string=\"true\">README.md</｜｜DSML｜｜ parameter>",
      "</｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>",
      "\nSummary follows.",
    ];
    let emitted = "";
    for (const c of chunks) emitted += filter.push(c);
    const { tailText, leakedMarkup } = filter.finish();
    emitted += tailText;

    expect(emitted).toBe("Note: 1 < 2 is true.\n\nSummary follows.");
    expect(parseDsmlToolCalls(leakedMarkup)).toEqual([
      { id: "call_dsml_1", name: "Read", input: { file_path: "README.md" } },
    ]);
  });

  test("stripLeakedToolMarkup handles unclosed streaming DSML tails and minimax/tool_call tags", () => {
    expect(stripLeakedToolMarkup("Hi <｜DSML｜ invoke name=\"Bash\"><｜DSML｜ parameter name=\"command\"")).toBe("Hi");
    expect(stripLeakedToolMarkup("<tool_call>{\"name\":\"Read\"}</tool_call>Ready")).toBe("Ready");
    expect(stripLeakedToolMarkup("Before\n<minimax:tool_call>foo</minimax:tool_call>\nAfter")).toBe("Before\n\nAfter");
  });
});
