#!/usr/bin/env node
/**
 * 3-way semantic merge for package.json.
 *
 * Usage: node merge-package-json.mjs <base.json> <ours.json> <theirs.json> <output.json>
 *
 * Rules, applied per key:
 *   - ours === theirs                        -> keep
 *   - only ours changed from base            -> take ours
 *   - only theirs changed from base          -> take theirs
 *   - both changed a DEPENDENCY differently  -> take the higher semver range
 *   - both changed anything else differently -> exit 1 (human must resolve)
 *
 * Exit codes: 0 = merged, 1 = unresolvable conflict, 2 = usage/parse error
 */

import { readFileSync, writeFileSync } from "node:fs";

const DEP_SECTIONS = new Set([
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "resolutions",
  "overrides",
]);

const [, , basePath, oursPath, theirsPath, outPath] = process.argv;
if (!basePath || !oursPath || !theirsPath || !outPath) {
  console.error("usage: merge-package-json.mjs <base> <ours> <theirs> <out>");
  process.exit(2);
}

function load(p) {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    console.error(`Failed to parse ${p}: ${e.message}`);
    process.exit(2);
  }
}

const base = load(basePath);
const ours = load(oursPath);
const theirs = load(theirsPath);

const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// --- semver range comparison (best effort) ---------------------------------
// Only simple single ranges qualify for auto-picking: exact ("1.2.3"),
// caret ("^1.2.3"), or tilde ("~1.2.3"). Unions ("^19.3.1 || ^22.0.6"),
// hyphen/compound ranges, wildcards, workspace:/URL specs, etc. carry intent
// a first-version comparison can't see — comparing them can silently drop a
// whole compatibility arm, so those go to a human instead.
const SIMPLE_RANGE = /^[\^~]?\d+\.\d+\.\d+$/;

function coerce(range) {
  if (typeof range !== "string" || !SIMPLE_RANGE.test(range)) return null;
  const m = range.match(/(\d+)\.(\d+)\.(\d+)/);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function pickHigher(a, b) {
  const va = coerce(a);
  const vb = coerce(b);
  if (!va || !vb) return null; // not a simple range — don't guess
  for (let i = 0; i < 3; i++) {
    if (va[i] > vb[i]) return a;
    if (va[i] < vb[i]) return b;
  }
  return a; // equal numeric version, different range syntax — prefer ours
}

// --- generic 3-way merge of an object's keys --------------------------------
const conflicts = [];

function mergeValue(key, b, o, t, { isDep }) {
  if (eq(o, t)) return o;
  if (eq(o, b)) return t; // only theirs changed
  if (eq(t, b)) return o; // only ours changed

  // Both changed, differently.
  if (isDep && typeof o === "string" && typeof t === "string") {
    const winner = pickHigher(o, t);
    if (winner !== null) {
      console.error(`  ~ ${key}: ours="${o}" theirs="${t}" -> "${winner}" (higher semver)`);
      return winner;
    }
  }
  conflicts.push(key);
  return o;
}

function mergeObjects(b = {}, o = {}, t = {}, pathPrefix = "", depContext = false) {
  const result = {};
  const keys = new Set([...Object.keys(o), ...Object.keys(t)]);

  // Preserve deletions: a key present in base but deleted by one side (and
  // unchanged by the other) stays deleted.
  for (const key of keys) {
    const kb = b?.[key];
    const ko = key in o ? o[key] : undefined;
    const kt = key in t ? t[key] : undefined;
    const label = pathPrefix ? `${pathPrefix}.${key}` : key;

    const inOurs = key in o;
    const inTheirs = key in t;
    const inBase = b != null && key in b;

    if (!inOurs && inTheirs) {
      // ours deleted (or never had) the key
      if (inBase && eq(kt, kb)) continue; // deleted by us, untouched by them -> stay deleted
      if (inBase) {
        // modify/delete: we deleted it, they changed it. Ambiguous — git
        // itself treats this as a conflict, so don't guess.
        conflicts.push(label);
        continue;
      }
      result[key] = kt; // added by them (not in base) -> take it
      continue;
    }
    if (inOurs && !inTheirs) {
      if (inBase && eq(ko, kb)) continue; // deleted by them, untouched by us
      if (inBase) {
        // modify/delete: they deleted it, we changed it. Ambiguous.
        conflicts.push(label);
        continue;
      }
      result[key] = ko; // added by us (not in base) -> keep it
      continue;
    }

    const isDepSection = DEP_SECTIONS.has(key) && !depContext;
    if (
      typeof ko === "object" && ko !== null && !Array.isArray(ko) &&
      typeof kt === "object" && kt !== null && !Array.isArray(kt)
    ) {
      result[key] = mergeObjects(kb ?? {}, ko, kt, label, depContext || isDepSection);
    } else {
      result[key] = mergeValue(label, kb, ko, kt, { isDep: depContext });
    }
  }
  return result;
}

const merged = mergeObjects(base, ours, theirs);

if (conflicts.length > 0) {
  console.error(`Unresolvable conflicts in: ${conflicts.join(", ")}`);
  process.exit(1);
}

// Reuse the input file's formatting so the rewrite itself never shows up
// as indentation churn in the diff. "theirs" is main's version in the
// workflow (the bot merges origin/main into the PR branch), so main's
// style wins; ours/base are fallbacks for files with no detectable indent.
function detectIndent() {
  for (const p of [theirsPath, oursPath, basePath]) {
    try {
      const m = readFileSync(p, "utf8").match(/^([ \t]+)\S/m);
      if (m) return m[1];
    } catch {}
  }
  return "  ";
}

let trailingNewline = "\n";
try {
  trailingNewline = readFileSync(theirsPath, "utf8").endsWith("\n") ? "\n" : "";
} catch {}

writeFileSync(outPath, JSON.stringify(merged, null, detectIndent()) + trailingNewline);
console.error("package.json merged cleanly");
