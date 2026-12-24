import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

test("endless animations change only what the compositor draws", () => {
  const css = ["src/style.css", "src/components/fleet.css"]
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  const frames = [
    ...css.matchAll(/@keyframes [^{]+\{((?:[^{}]*\{[^{}]*\})*)/g),
  ];
  expect(frames.length).toBeGreaterThan(0);
  const properties = frames.flatMap(([, body = ""]) =>
    [...body.matchAll(/([a-z-]+)\s*:/g)].map(([, name]) => name),
  );
  // Another property paints the whole page on every frame.
  expect(new Set(properties)).toEqual(new Set(["transform", "opacity"]));
});
