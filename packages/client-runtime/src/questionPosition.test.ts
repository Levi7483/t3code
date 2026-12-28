import { expect, it } from "vite-plus/test";

import { splitQuestionHeader } from "./questionPosition.ts";

it.each([
  ["5/12 Layout", "Layout", 5, 12, false],
  ["5 / 12: Layout", "Layout", 5, 12, false],
  ["5/12 - Layout", "Layout", 5, 12, false],
  ["5/~12 Layout", "Layout", 5, 12, true],
  ["5/about 12 Layout", "Layout", 5, 12, true],
  ["12/12", "", 12, 12, false],
])("reads the place an agent put into %j", (header, title, position, total, isAbout) => {
  expect(splitQuestionHeader(header)).toEqual({ title, position: { position, total, isAbout } });
});

it.each(["Layout", "24/7 support", "0/5 stars", "5/12/2026 launch", "1/2-inch pipe", "5/1234", ""])(
  "leaves %j as it is",
  (header) => {
    expect(splitQuestionHeader(header)).toEqual({ title: header, position: null });
  },
);
