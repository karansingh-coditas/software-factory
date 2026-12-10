#!/usr/bin/env node
import { run } from "../src/cli.js";

const { code, output } = run(process.argv.slice(2));
console.log(output);
process.exitCode = code;
