import { expect, it } from "vite-plus/test";

import { splitQuestionHeader } from "./questionPosition.ts";

it.each([
  ["#5/12 Layout", "Layout", 5, 12, false],
  ["#5/~12 Layout", "Layout", 5, 12, true],
  ["#12/12", "", 12, 12, false],
])("reads the place an agent put into %j", (header, title, position, total, isAbout) => {
  expect(splitQuestionHeader(header)).toEqual({ title, position: { position, total, isAbout } });
});

it.each([
  "Layout",
  "5/12 Layout",
  "1/2 price",
  "3/4 width",
  "24/7 support",
  "#5 Layout",
  "#0/5 Layout",
  "#6/5 Layout",
  "#1/2-inch pipe",
  "#5/12/2026 launch",
  "#5/1234 Layout",
  "",
])("leaves %j as it is", (header) => {
  expect(splitQuestionHeader(header)).toEqual({ title: header, position: null });
});
