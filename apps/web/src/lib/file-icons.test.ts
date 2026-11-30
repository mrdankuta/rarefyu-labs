import { expect, test } from "bun:test";
import { iconFor } from "./file-icons";

test("folders get an icon (open differs from closed); dim for .git and node_modules", () => {
  expect(iconFor("src", "dir").svg).toContain("<svg");
  expect(iconFor("src", "dir", true).svg).not.toBe(iconFor("src", "dir", false).svg);
  expect(iconFor("node_modules", "dir").color).toBe(iconFor(".git", "dir").color);
  expect(iconFor("src", "dir").color).not.toBe(iconFor(".git", "dir").color);
});
test("known types differ, unknown falls back, names with odd characters never leak into the markup", () => {
  expect(iconFor("index.html", "file").color).not.toBe(iconFor("app.ts", "file").color);
  expect(iconFor("package.json", "file").color).not.toBe(iconFor("data.json", "file").color);
  expect(iconFor("noext", "file").svg).toContain("<svg");
  const evil = iconFor('"><img src=x onerror=alert(1)>.html', "file");
  expect(evil.svg).not.toContain("onerror");
});
