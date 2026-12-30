import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("README uses unpinned registry specs to install pm-ops", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const quickStart = readme.split("```bash\n")[1]?.split("```")[0] ?? "";
  assert.deepEqual(quickStart.trim().split("\n"), [
    "npx -y @unbrained/pm-cli@latest init --defaults --agent-guidance skip",
    "npx -y @unbrained/pm-cli@latest package install npm:pm-ops --project",
  ]);
});
