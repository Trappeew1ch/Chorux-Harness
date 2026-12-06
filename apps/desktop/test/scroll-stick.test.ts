import { describe, expect, test } from "bun:test";
import {
  computeBottomScrollTop,
  isScrollbarPointerDown,
  isUpwardScrollKey,
  resolveScrollStick,
} from "../src/scroll-stick";

describe("resolveScrollStick", () => {
  test("stays stuck when content shrinks and WebKit clamps scrollTop downward", () => {
    const res = resolveScrollStick({
      wasStuck: true,
      prev: { top: 2000, height: 2600, clientHeight: 600 },
      next: { top: 1850, height: 2450, clientHeight: 600 },
      inProgrammatic: false,
      recentUserUp: false,
    });
    expect(res).toEqual({ stick: true, rePin: false, scrolledUpByUser: false });
  });

  test("stays stuck and requests rePin when content grows during streaming", () => {
    const res = resolveScrollStick({
      wasStuck: true,
      prev: { top: 1850, height: 2450, clientHeight: 600 },
      next: { top: 1850, height: 2620, clientHeight: 600 },
      inProgrammatic: false,
      recentUserUp: false,
    });
    expect(res).toEqual({ stick: true, rePin: true, scrolledUpByUser: false });
  });

  test("stays stuck and requests rePin when viewport clientHeight shrinks (e.g. mini card opens)", () => {
    const res = resolveScrollStick({
      wasStuck: true,
      prev: { top: 2000, height: 2600, clientHeight: 600 },
      next: { top: 2000, height: 2600, clientHeight: 480 },
      inProgrammatic: false,
      recentUserUp: false,
    });
    expect(res).toEqual({ stick: true, rePin: true, scrolledUpByUser: false });
  });

  test("stays stuck during programmatic scroll window even if height grew mid-frame", () => {
    const res = resolveScrollStick({
      wasStuck: true,
      prev: { top: 2000, height: 2600, clientHeight: 600 },
      next: { top: 1990, height: 2700, clientHeight: 600 },
      inProgrammatic: true,
      recentUserUp: false,
    });
    expect(res).toEqual({ stick: true, rePin: true, scrolledUpByUser: false });
  });

  test("detaches cleanly on explicit upward user scroll", () => {
    const res = resolveScrollStick({
      wasStuck: true,
      prev: { top: 2000, height: 2600, clientHeight: 600 },
      next: { top: 1940, height: 2600, clientHeight: 600 },
      inProgrammatic: false,
      recentUserUp: true,
    });
    expect(res).toEqual({ stick: false, rePin: false, scrolledUpByUser: true });
  });

  test("re-attaches when user scrolls back near the bottom", () => {
    const res = resolveScrollStick({
      wasStuck: false,
      prev: { top: 1700, height: 2600, clientHeight: 600 },
      next: { top: 1980, height: 2600, clientHeight: 600 },
      inProgrammatic: false,
      recentUserUp: false,
    });
    expect(res).toEqual({ stick: true, rePin: false, scrolledUpByUser: false });
  });
});

describe("scroll-stick helpers", () => {
  test("computeBottomScrollTop clamps negative difference to 0", () => {
    expect(computeBottomScrollTop({ scrollHeight: 400, clientHeight: 600 })).toBe(0);
    expect(computeBottomScrollTop({ scrollHeight: 1400, clientHeight: 600 })).toBe(800);
  });

  test("isScrollbarPointerDown detects clicks on the right 18px scrollbar track", () => {
    const target = { getBoundingClientRect: () => ({ right: 800 }) };
    expect(isScrollbarPointerDown({ clientX: 792, currentTarget: target })).toBe(true);
    expect(isScrollbarPointerDown({ clientX: 700, currentTarget: target })).toBe(false);
  });

  test("isUpwardScrollKey matches upward navigation keys only", () => {
    expect(isUpwardScrollKey("ArrowUp")).toBe(true);
    expect(isUpwardScrollKey("PageUp")).toBe(true);
    expect(isUpwardScrollKey("Home")).toBe(true);
    expect(isUpwardScrollKey("ArrowDown")).toBe(false);
  });
});
