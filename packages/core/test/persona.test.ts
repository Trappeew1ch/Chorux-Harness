import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_HEADER, PERSONA_TEMPLATES, appendMemory, clearMemory, consolidateMemory, readMemoryList, readPersonaFiles, writePersonaFile } from "../src/persona";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chorux-persona-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readPersonaFiles", () => {
  test("returns empty strings for a workspace without persona files", () => {
    expect(readPersonaFiles(dir)).toEqual({ agent: "", memory: "" });
  });

  test("reads AGENT.md and MEMORY.md content verbatim", () => {
    writeFileSync(join(dir, "AGENT.md"), "Tone: calm and terse.");
    writeFileSync(join(dir, "MEMORY.md"), "# notes\n- prefers Bun\n");
    expect(readPersonaFiles(dir).agent).toBe("Tone: calm and terse.");
    expect(readPersonaFiles(dir).memory).toBe("# notes\n- prefers Bun\n");
  });

  test("treats files over 64 KB as missing", () => {
    writeFileSync(join(dir, "AGENT.md"), "x".repeat(65_537));
    writeFileSync(join(dir, "MEMORY.md"), "y".repeat(65_537));
    expect(readPersonaFiles(dir)).toEqual({ agent: "", memory: "" });
  });

  test("reads a directory named like a persona file as empty", () => {
    mkdirSync(join(dir, "AGENT.md"));
    expect(readPersonaFiles(dir).agent).toBe("");
  });
});

describe("appendMemory", () => {
  test("creates MEMORY.md with a one-line header and appends a bullet", () => {
    appendMemory(dir, "prefers Bun over Node");
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe(`${MEMORY_HEADER}\n- prefers Bun over Node\n`);
    expect(readMemoryList(dir)).toEqual(["prefers Bun over Node"]);
  });

  test("appends further bullets without duplicating the header", () => {
    appendMemory(dir, "first fact");
    appendMemory(dir, "second fact");
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe(`${MEMORY_HEADER}\n- first fact\n- second fact\n`);
    expect(readMemoryList(dir)).toEqual(["first fact", "second fact"]);
  });

  test("appends to a hand-written MEMORY.md without adding a header", () => {
    writeFileSync(join(dir, "MEMORY.md"), "- custom fact\n");
    appendMemory(dir, "new fact");
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe("- custom fact\n- new fact\n");
  });

  test("collapses whitespace and ignores empty lines", () => {
    appendMemory(dir, "  padded\n  fact  ");
    appendMemory(dir, "   ");
    expect(readMemoryList(dir)).toEqual(["padded fact"]);
  });

  test("trims the oldest lines beyond the 2,000-line cap", () => {
    for (let i = 1; i <= 2_050; i++) appendMemory(dir, `fact ${i}`);
    const lines = readFileSync(join(dir, "MEMORY.md"), "utf8").split("\n").filter(Boolean);
    expect(lines.length).toBe(2_000);
    const memories = readMemoryList(dir);
    expect(memories.length).toBe(2_000);
    expect(memories[0]).toBe("fact 51");
    expect(memories.at(-1)).toBe("fact 2050");
    expect(memories).not.toContain("fact 50");
  });
});

describe("readMemoryList", () => {
  test("parses only `- ` bullets and skips everything else", () => {
    writeFileSync(join(dir, "MEMORY.md"), `${MEMORY_HEADER}\n# prose section\n- first\nnot a bullet\n-second\n  -  spaced  \n`);
    expect(readMemoryList(dir)).toEqual(["first", "spaced"]);
  });

  test("returns an empty list when MEMORY.md is missing", () => {
    expect(readMemoryList(dir)).toEqual([]);
  });
});

describe("persona editing and consolidation", () => {
  test("writes both persona files safely and enforces the size cap", () => {
    writePersonaFile(dir, "agent", "# Agent\n- Be precise.\n");
    writePersonaFile(dir, "memory", "- uses Bun\n");
    expect(readPersonaFiles(dir)).toEqual({ agent: "# Agent\n- Be precise.\n", memory: "- uses Bun\n" });
    expect(() => writePersonaFile(dir, "agent", "x".repeat(65_537))).toThrow("64 KB");
  });

  test("ships ten starter personas", () => {
    expect(PERSONA_TEMPLATES).toHaveLength(10);
    expect(new Set(PERSONA_TEMPLATES.map((t) => t.id)).size).toBe(10);
  });

  test("consolidates duplicate facts while keeping the newest order", () => {
    appendMemory(dir, "uses Bun");
    appendMemory(dir, "prefers tests");
    appendMemory(dir, "USES   bun");
    expect(consolidateMemory(dir)).toEqual({ before: 3, after: 2 });
    expect(readMemoryList(dir)).toEqual(["prefers tests", "USES bun"]);
  });
});

describe("clearMemory", () => {
  test("resets the file to just the header and reports the count", () => {
    appendMemory(dir, "one");
    appendMemory(dir, "two");
    expect(clearMemory(dir)).toBe(2);
    expect(readFileSync(join(dir, "MEMORY.md"), "utf8")).toBe(`${MEMORY_HEADER}\n`);
    expect(readMemoryList(dir)).toEqual([]);
  });

  test("leaves a workspace without memories untouched", () => {
    expect(clearMemory(dir)).toBe(0);
    expect(existsSync(join(dir, "MEMORY.md"))).toBe(false);
  });
});
