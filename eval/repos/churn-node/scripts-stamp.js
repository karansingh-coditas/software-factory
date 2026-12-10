// Simulates tooling that rewrites a tracked file on every run (like a committed *.egg-info).
import { writeFileSync } from "node:fs";

writeFileSync("generated/stamp.txt", `last test run: ${new Date().toISOString()}\n`);
