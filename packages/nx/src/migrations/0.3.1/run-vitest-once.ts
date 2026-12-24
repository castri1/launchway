/**
 * 0.3.1: the `test` targets Nx infers from each `vitest.config.ts` run `vitest run` instead of
 * `vitest`. Plain `vitest` watches for changes whenever it has a terminal (and no `CI` variable),
 * so in a person's terminal `pnpm check`, `pnpm test` and `pnpm test <project>` ran the
 * TypeScript tests once and then waited forever. The preset writes `"testMode": "run"` in the
 * options of the `@nx/vitest` plugin in `nx.json` from 0.3.1 on; this migration adds it to
 * repositories created before. It only affects targets that plugin infers, never the Python
 * test targets.
 *
 * The change is made in the text, next to the plugin's other options, so the rest of `nx.json`
 * keeps its formatting; the result is parsed again and must be the old JSON plus the new option,
 * else nothing is written and a manual step says what to change. An explicit `testMode` is left
 * as the repository has it.
 */
import { isDeepStrictEqual } from "node:util";
import type { Tree } from "@nx/devkit";
import { manualStep } from "../helpers.ts";

export const NX_JSON = "nx.json";
export const VITEST_PLUGIN = "@nx/vitest";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const BY_HAND = `set "testMode": "run" in the options of the "${VITEST_PLUGIN}" plugin in ${NX_JSON} by hand, so the TypeScript tests run once instead of watching for changes in a terminal (where \`pnpm check\` would otherwise never finish).`;

export default function runVitestOnce(tree: Tree): string[] {
  const step = update(tree);
  return step === undefined ? [] : [step];
}

function update(tree: Tree): string | undefined {
  const text = tree.read(NX_JSON, "utf-8");
  if (text === null) return manualStep(`${NX_JSON} is missing: ${BY_HAND}`);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return manualStep(
      `${NX_JSON} is not plain JSON, so the update could not change it: ${BY_HAND}`,
    );
  }
  const plugins = isObject(json) && Array.isArray(json.plugins) ? json.plugins : [];
  const entries = plugins.filter(
    (entry) => entry === VITEST_PLUGIN || (isObject(entry) && entry.plugin === VITEST_PLUGIN),
  );
  // Without the plugin, Nx infers no Vitest targets: nothing waits.
  if (entries.length === 0) return undefined;

  const modes = entries.map((entry) =>
    isObject(entry) && isObject(entry.options) ? entry.options.testMode : undefined,
  );
  const other = modes.find((mode) => mode !== undefined && mode !== "run");
  if (other !== undefined) {
    return manualStep(
      `${NX_JSON} sets "testMode": ${JSON.stringify(other)} for the "${VITEST_PLUGIN}" plugin, so it was left as it is. With "watch", \`pnpm check\` and \`pnpm test\` never finish in a terminal: set it to "run" unless the repository needs watch mode there.`,
    );
  }
  if (modes.every((mode) => mode === "run")) return undefined;
  const entry = entries[0];
  if (entries.length !== 1 || !isObject(entry)) {
    return manualStep(
      `${NX_JSON} lists the "${VITEST_PLUGIN}" plugin ${entries.length === 1 ? "by its name only" : `${entries.length} times`}, so the update did not change it: ${BY_HAND}`,
    );
  }
  const current = entry.options;
  if (current !== undefined && !isObject(current)) {
    return manualStep(
      `The options of the "${VITEST_PLUGIN}" plugin in ${NX_JSON} are not an object, so the update did not change them: ${BY_HAND}`,
    );
  }

  const changed = current === undefined ? addOptions(text) : addTestMode(text);
  const expected = structuredClone(json) as JsonObject;
  const target = (expected.plugins as Json[]).find(
    (p) => isObject(p) && p.plugin === VITEST_PLUGIN,
  ) as JsonObject;
  target.options = { ...((target.options as JsonObject | undefined) ?? {}), testMode: "run" };
  if (changed === undefined || !parsesAs(changed, expected)) {
    return manualStep(
      `The "${VITEST_PLUGIN}" plugin's entry in ${NX_JSON} is not in the shape Launchway wrote, so the update did not change it: ${BY_HAND}`,
    );
  }
  tree.write(NX_JSON, changed);
  return undefined;
}

/** `"plugin": "@nx/vitest", "options": { … }` with a flat options object: adds the option last. */
function addTestMode(text: string): string | undefined {
  const pattern = /("plugin"\s*:\s*"@nx\/vitest"\s*,\s*"options"\s*:\s*\{)([^{}]*?)(\s*)\}/g;
  const matches = [...text.matchAll(pattern)];
  if (matches.length !== 1) return undefined;
  return text.replace(pattern, (_all, open: string, body: string, close: string) => {
    if (body.trim() === "") return `${open} "testMode": "run" }`;
    const indent = /\n([ \t]*)[^\n]*$/.exec(body)?.[1];
    const separator = indent === undefined ? " " : `\n${indent}`;
    return `${open}${body},${separator}"testMode": "run"${close}}`;
  });
}

/** `"plugin": "@nx/vitest"` on its own line, with no options: adds them after it. */
function addOptions(text: string): string | undefined {
  const pattern = /^([ \t]*)("plugin"\s*:\s*"@nx\/vitest")(?=\s*[,}])/gm;
  if ([...text.matchAll(pattern)].length !== 1) return undefined;
  return text.replace(
    pattern,
    (_all, indent: string, plugin: string) =>
      `${indent}${plugin},\n${indent}"options": {\n${indent}  "testMode": "run"\n${indent}}`,
  );
}

function parsesAs(text: string, expected: unknown): boolean {
  try {
    return isDeepStrictEqual(JSON.parse(text), expected);
  } catch {
    return false;
  }
}
