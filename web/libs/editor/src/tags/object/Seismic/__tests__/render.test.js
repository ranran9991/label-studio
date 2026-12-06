import { formatTick, niceTicks } from "../render";

describe("axis tick labels", () => {
  it("never repeats labels of neighbouring ticks", () => {
    for (const [min, max] of [
      [13460, 14290], // seconds view zoomed to < 1 s (0.05 s ticks)
      [1500, 1503], // ms view zoomed to a few samples
      [0, 60000],
      [0.1, 0.4],
    ]) {
      for (const scale of [1, 1000]) {
        const ticks = niceTicks(min, max, 12);
        const step = ticks[1] - ticks[0];
        const labels = ticks.map((t) => formatTick(t / scale, step / scale));
        expect(new Set(labels).size).toBe(labels.length);
      }
    }
  });

  it("uses only the decimals the step needs", () => {
    expect(formatTick(14.05, 0.05)).toBe("14.05");
    expect(formatTick(14.5, 0.5)).toBe("14.5");
    expect(formatTick(1500, 100)).toBe("1500");
    expect(formatTick(20, 2)).toBe("20");
  });
});
