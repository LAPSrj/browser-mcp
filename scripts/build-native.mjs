#!/usr/bin/env node
// Usage: node scripts/build-native.mjs [--prebuilt]  (--prebuilt compiles into native/prebuilt/ for this machine)
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const target = `${process.platform}-${process.arch}`;
const prebuilt = path.join(root, "native", "prebuilt", target, "trim.node");
const forPrebuilt = process.argv.includes("--prebuilt");
const out = forPrebuilt ? prebuilt : path.join(root, "dist", "trim.node");
const log = (msg) => console.log(`[build-native] ${msg}`);

const glibc = process.platform === "linux" && process.report?.getReport()?.header?.glibcVersionRuntime;
if (!glibc) {
  log(`skipped: the memory trim is for Linux with glibc (this is ${target}).`);
  process.exit(0);
}

mkdirSync(path.dirname(out), { recursive: true });
if (!forPrebuilt && existsSync(prebuilt)) {
  copyFileSync(prebuilt, out);
  log(`copied the ${target} prebuilt addon to ${path.relative(root, out)}.`);
  process.exit(0);
}

const headers = path.join(path.dirname(process.execPath), "..", "include", "node");
if (!existsSync(path.join(headers, "node_api.h"))) {
  log(`skipped: no prebuilt addon for ${target}, and Node's headers aren't at ${headers}.`);
  process.exit(forPrebuilt ? 1 : 0);
}
try {
  execFileSync("gcc", [
    "-O2", "-shared", "-fPIC", "-DNODE_GYP_MODULE_NAME=trim",
    "-I", headers, "-o", out, path.join(root, "native", "trim.c"),
  ], { stdio: "inherit" });
  log(`compiled ${path.relative(root, out)}.`);
} catch (e) {
  log(`skipped: no prebuilt addon for ${target}, and gcc failed (${e.code ?? e.status}).`);
  process.exit(forPrebuilt ? 1 : 0);
}
