/**
 * Tests for merge-package-json.mjs — run with: npm test
 *
 * The script is exercised the same way the workflow uses it: as a child
 * process given <base> <ours> <theirs> <out> file paths. Exit codes are
 * part of the contract (0 = merged, 1 = human must resolve, 2 = usage/parse
 * error), so every test asserts on them.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "merge-package-json.mjs");

function runMerge(base, ours, theirs) {
  const dir = mkdtempSync(join(tmpdir(), "merge-pkg-test-"));
  const write = (name, value) => {
    const file = join(dir, name);
    // Object fixtures get the trailing newline real package.json files have;
    // string fixtures are written verbatim so tests can control formatting.
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n");
    return file;
  };
  const outPath = join(dir, "out.json");
  const res = spawnSync(
    process.execPath,
    [SCRIPT, write("base.json", base), write("ours.json", ours), write("theirs.json", theirs), outPath],
    { encoding: "utf8" },
  );
  return {
    code: res.status,
    stderr: res.stderr,
    merged: existsSync(outPath) ? JSON.parse(readFileSync(outPath, "utf8")) : null,
    raw: existsSync(outPath) ? readFileSync(outPath, "utf8") : null,
  };
}

const pkg = (deps, extra = {}) => ({ name: "fixture", version: "1.0.0", dependencies: deps, ...extra });

describe("trivial resolutions", () => {
  test("identical ours and theirs -> kept as-is", () => {
    const r = runMerge(pkg({ react: "^18.0.0" }), pkg({ react: "^19.0.0" }), pkg({ react: "^19.0.0" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.react, "^19.0.0");
  });

  test("only ours changed -> takes ours", () => {
    const r = runMerge(pkg({ axios: "^1.0.0" }), pkg({ axios: "^1.5.0" }), pkg({ axios: "^1.0.0" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.axios, "^1.5.0");
  });

  test("only theirs changed -> takes theirs", () => {
    const r = runMerge(pkg({ axios: "^1.0.0" }), pkg({ axios: "^1.0.0" }), pkg({ axios: "^1.7.2" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.axios, "^1.7.2");
  });

  test("disjoint changes on different keys merge both sides", () => {
    const base = pkg({ axios: "^1.0.0", react: "^18.0.0" });
    const ours = pkg({ axios: "^1.5.0", react: "^18.0.0" });
    const theirs = pkg({ axios: "^1.0.0", react: "^19.0.0" });
    const r = runMerge(base, ours, theirs);
    assert.equal(r.code, 0);
    assert.deepEqual(r.merged.dependencies, { axios: "^1.5.0", react: "^19.0.0" });
  });
});

describe("dependency version conflicts (both sides changed)", () => {
  test("picks the higher patch version", () => {
    const r = runMerge(pkg({ axios: "^1.0.0" }), pkg({ axios: "^1.0.1" }), pkg({ axios: "^1.0.9" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.axios, "^1.0.9");
  });

  test("picks the higher minor version regardless of which side has it", () => {
    const r = runMerge(pkg({ axios: "^1.0.0" }), pkg({ axios: "^1.9.0" }), pkg({ axios: "^1.2.0" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.axios, "^1.9.0");
  });

  test("picks the higher major version", () => {
    const r = runMerge(pkg({ react: "^17.0.0" }), pkg({ react: "^18.2.0" }), pkg({ react: "^19.0.0" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.react, "^19.0.0");
  });

  test("compares numerically, not lexically (1.10.0 > 1.9.0)", () => {
    const r = runMerge(pkg({ lodash: "^1.0.0" }), pkg({ lodash: "^1.9.0" }), pkg({ lodash: "^1.10.0" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.lodash, "^1.10.0");
  });

  test("equal numeric version but different range syntax -> prefers ours", () => {
    const r = runMerge(pkg({ axios: "1.0.0" }), pkg({ axios: "~1.5.0" }), pkg({ axios: "^1.5.0" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.axios, "~1.5.0");
  });

  test("mixed exact/caret/tilde ranges still compare on version", () => {
    const r = runMerge(pkg({ axios: "1.0.0" }), pkg({ axios: "~1.4.0" }), pkg({ axios: "1.6.0" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.axios, "1.6.0");
  });

  test("applies to devDependencies too", () => {
    const base = pkg({}, { devDependencies: { vitest: "^1.0.0" } });
    const ours = pkg({}, { devDependencies: { vitest: "^1.2.0" } });
    const theirs = pkg({}, { devDependencies: { vitest: "^1.6.0" } });
    const r = runMerge(base, ours, theirs);
    assert.equal(r.code, 0);
    assert.equal(r.merged.devDependencies.vitest, "^1.6.0");
  });

  test("union range ('a || b') is never auto-picked -> conflict", () => {
    const r = runMerge(
      pkg({ react: "^18.0.0" }),
      pkg({ react: "^19.3.1 || ^22.0.6" }),
      pkg({ react: "^19.4.0" }),
    );
    assert.equal(r.code, 1);
    assert.match(r.stderr, /dependencies\.react/);
  });

  test("wildcard / non-simple ranges are never auto-picked -> conflict", () => {
    const r = runMerge(pkg({ react: "^18.0.0" }), pkg({ react: "18.x" }), pkg({ react: "^19.0.0" }));
    assert.equal(r.code, 1);
  });

  test("workspace: specs are never auto-picked -> conflict", () => {
    const r = runMerge(
      pkg({ "@acme/ui": "^1.0.0" }),
      pkg({ "@acme/ui": "workspace:*" }),
      pkg({ "@acme/ui": "^2.0.0" }),
    );
    assert.equal(r.code, 1);
  });
});

describe("non-dependency conflicts (both sides changed)", () => {
  test("top-level scalar (version) changed differently -> conflict, exit 1", () => {
    const r = runMerge(
      { name: "x", version: "1.0.0" },
      { name: "x", version: "1.1.0" },
      { name: "x", version: "2.0.0" },
    );
    assert.equal(r.code, 1);
    assert.match(r.stderr, /version/);
  });

  test("semver-looking strings outside dep sections are NOT auto-picked", () => {
    // engines.node looks like a range but engines is not a DEP_SECTION.
    const r = runMerge(
      { engines: { node: "^18.0.0" } },
      { engines: { node: "^20.0.0" } },
      { engines: { node: "^22.0.0" } },
    );
    assert.equal(r.code, 1);
    assert.match(r.stderr, /engines\.node/);
  });

  test("scripts changed differently on the same key -> conflict", () => {
    const r = runMerge(
      { scripts: { build: "tsc" } },
      { scripts: { build: "tsc -p ." } },
      { scripts: { build: "vite build" } },
    );
    assert.equal(r.code, 1);
    assert.match(r.stderr, /scripts\.build/);
  });

  test("scripts changed on different keys -> merges cleanly", () => {
    const r = runMerge(
      { scripts: { build: "tsc", test: "jest" } },
      { scripts: { build: "vite build", test: "jest" } },
      { scripts: { build: "tsc", test: "vitest" } },
    );
    assert.equal(r.code, 0);
    assert.deepEqual(r.merged.scripts, { build: "vite build", test: "vitest" });
  });

  test("arrays changed differently -> conflict (arrays are opaque values)", () => {
    const r = runMerge(
      { files: ["dist"] },
      { files: ["dist", "bin"] },
      { files: ["dist", "lib"] },
    );
    assert.equal(r.code, 1);
    assert.match(r.stderr, /files/);
  });

  test("array changed by one side only -> taken", () => {
    const r = runMerge({ files: ["dist"] }, { files: ["dist"] }, { files: ["dist", "lib"] });
    assert.equal(r.code, 0);
    assert.deepEqual(r.merged.files, ["dist", "lib"]);
  });
});

describe("additions and deletions", () => {
  test("key added only by ours -> kept", () => {
    const r = runMerge(pkg({}), pkg({ zod: "^3.22.0" }), pkg({}));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.zod, "^3.22.0");
  });

  test("key added only by theirs -> taken", () => {
    const r = runMerge(pkg({}), pkg({}), pkg({ zod: "^3.22.0" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.zod, "^3.22.0");
  });

  test("both added the same dep with different versions -> higher wins", () => {
    const r = runMerge(pkg({}), pkg({ zod: "^3.22.0" }), pkg({ zod: "^3.23.5" }));
    assert.equal(r.code, 0);
    assert.equal(r.merged.dependencies.zod, "^3.23.5");
  });

  test("deleted by ours, untouched by theirs -> stays deleted", () => {
    const r = runMerge(pkg({ axios: "^1.0.0", react: "^18.0.0" }), pkg({ react: "^18.0.0" }), pkg({ axios: "^1.0.0", react: "^18.0.0" }));
    assert.equal(r.code, 0);
    assert.equal("axios" in r.merged.dependencies, false);
  });

  test("deleted by theirs, untouched by ours -> stays deleted", () => {
    const r = runMerge(pkg({ axios: "^1.0.0", react: "^18.0.0" }), pkg({ axios: "^1.0.0", react: "^18.0.0" }), pkg({ react: "^18.0.0" }));
    assert.equal(r.code, 0);
    assert.equal("axios" in r.merged.dependencies, false);
  });

  test("modify/delete: ours deleted, theirs modified -> conflict", () => {
    const r = runMerge(pkg({ axios: "^1.0.0" }), pkg({}), pkg({ axios: "^1.7.0" }));
    assert.equal(r.code, 1);
    assert.match(r.stderr, /dependencies\.axios/);
  });

  test("modify/delete: theirs deleted, ours modified -> conflict", () => {
    const r = runMerge(pkg({ axios: "^1.0.0" }), pkg({ axios: "^1.7.0" }), pkg({}));
    assert.equal(r.code, 1);
    assert.match(r.stderr, /dependencies\.axios/);
  });

  test("whole dep section added by one side -> taken", () => {
    const r = runMerge({ name: "x" }, { name: "x" }, { name: "x", devDependencies: { vitest: "^1.0.0" } });
    assert.equal(r.code, 0);
    assert.deepEqual(r.merged.devDependencies, { vitest: "^1.0.0" });
  });
});

describe("nested structures", () => {
  test("nested objects merge per-key (pnpm.overrides gets dep semantics)", () => {
    const r = runMerge(
      { pnpm: { overrides: { minimist: "^1.0.0" } } },
      { pnpm: { overrides: { minimist: "^1.2.0" } } },
      { pnpm: { overrides: { minimist: "^1.2.8" } } },
    );
    assert.equal(r.code, 0);
    assert.equal(r.merged.pnpm.overrides.minimist, "^1.2.8");
  });

  test("realistic multi-section merge resolves everything at once", () => {
    const base = {
      name: "app",
      version: "1.0.0",
      scripts: { build: "tsc" },
      dependencies: { axios: "^1.0.0", react: "^18.0.0" },
      devDependencies: { jest: "^29.0.0" },
    };
    const ours = {
      name: "app",
      version: "1.0.0",
      scripts: { build: "tsc", lint: "eslint ." },
      dependencies: { axios: "^1.5.0", react: "^18.0.0", zod: "^3.22.0" },
      devDependencies: { jest: "^29.5.0" },
    };
    const theirs = {
      name: "app",
      version: "1.0.0",
      scripts: { build: "tsc" },
      dependencies: { axios: "^1.7.0", react: "^19.0.0" },
      devDependencies: { jest: "^29.2.0" },
    };
    const r = runMerge(base, ours, theirs);
    assert.equal(r.code, 0);
    assert.deepEqual(r.merged, {
      name: "app",
      version: "1.0.0",
      scripts: { build: "tsc", lint: "eslint ." },
      dependencies: { axios: "^1.7.0", react: "^19.0.0", zod: "^3.22.0" },
      devDependencies: { jest: "^29.5.0" },
    });
  });
});

describe("CLI contract", () => {
  test("missing arguments -> exit 2", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "only-one.json"], { encoding: "utf8" });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /usage/);
  });

  test("invalid JSON input -> exit 2", () => {
    const r = runMerge("{ not json", pkg({}), pkg({}));
    assert.equal(r.code, 2);
    assert.match(r.stderr, /Failed to parse/);
  });

  test("output is 2-space-indented JSON with a trailing newline", () => {
    const doc = pkg({ axios: "^1.0.0" });
    const r = runMerge(doc, doc, doc);
    assert.equal(r.code, 0);
    assert.equal(r.raw, JSON.stringify(r.merged, null, 2) + "\n");
  });

  test("4-space indent in theirs (main) -> 4-space output", () => {
    const doc = pkg({ axios: "^1.0.0" });
    const r = runMerge(doc, doc, JSON.stringify(doc, null, 4) + "\n");
    assert.equal(r.code, 0);
    assert.equal(r.raw, JSON.stringify(doc, null, 4) + "\n");
  });

  test("tab indent in theirs (main) -> tab output", () => {
    const doc = pkg({ axios: "^1.0.0" });
    const r = runMerge(doc, doc, JSON.stringify(doc, null, "\t") + "\n");
    assert.equal(r.code, 0);
    assert.equal(r.raw, JSON.stringify(doc, null, "\t") + "\n");
  });

  test("theirs has no indentation (single line) -> falls back to ours", () => {
    const doc = pkg({ axios: "^1.0.0" });
    const r = runMerge(doc, JSON.stringify(doc, null, 4) + "\n", JSON.stringify(doc) + "\n");
    assert.equal(r.code, 0);
    assert.equal(r.raw, JSON.stringify(doc, null, 4) + "\n");
  });

  test("no trailing newline in theirs -> none in output", () => {
    const doc = pkg({ axios: "^1.0.0" });
    const r = runMerge(doc, doc, JSON.stringify(doc, null, 2));
    assert.equal(r.code, 0);
    assert.equal(r.raw, JSON.stringify(doc, null, 2));
  });

  test("no output file is written when the merge conflicts", () => {
    const r = runMerge(
      { name: "x", version: "1.0.0" },
      { name: "x", version: "1.1.0" },
      { name: "x", version: "2.0.0" },
    );
    assert.equal(r.code, 1);
    assert.equal(r.raw, null);
  });
});
