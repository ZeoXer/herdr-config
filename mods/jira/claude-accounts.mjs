// The Claude Code logins on this machine, one per config folder: ~/.claude, and any
// ~/.claude-<name> used through CLAUDE_CONFIG_DIR. Prints [{ dir, name, email }] (dir
// null: the default). Only names are read; run with node because .claude.json gets big.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = homedir();
const dirs = readdirSync(home).filter((n) => /^\.claude-[\w.-]+$/.test(n)).sort().map((n) => join(home, n));
const out = [];
for (const dir of [null, ...dirs]) {
  try {
    const { oauthAccount: a } = JSON.parse(readFileSync(dir ? join(dir, ".claude.json") : join(home, ".claude.json"), "utf8"));
    if (a) out.push({ dir, name: a.displayName || a.emailAddress || (dir ?? "~/.claude").split("/").pop(), email: a.emailAddress ?? "" });
  } catch {} // not a login
}
console.log(JSON.stringify(out));
