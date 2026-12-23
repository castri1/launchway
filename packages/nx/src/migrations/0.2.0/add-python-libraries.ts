/**
 * 0.2.0: repositories get Launchway's Python libraries, `libs/py/common` (launchway-common) and
 * `libs/py/flags` (launchway-flags), which the preset writes into new repositories from 0.2.0 on.
 * They are not on PyPI, so without them Python code can't read feature flags
 * (`launchway_flags.is_enabled()`).
 *
 * A library the repository already has (its `pyproject.toml` is there) is left as it is: the
 * repository owns it. A missing one is written from the preset's templates. Both become members
 * of the uv workspace, and `launchway_*` Ruff's first-party modules; `launchway update` runs
 * `uv lock` afterwards.
 */
import type { Tree } from "@nx/devkit";
import { readTemplates } from "../../preset/templates.ts";
import { addFirstPartyModules, addUvMember, PYPROJECT, uvMembers } from "../../shared/workspace.ts";
import { manualStep, manualSteps } from "../helpers.ts";

export const PYTHON_LIBRARIES: readonly string[] = ["libs/py/common", "libs/py/flags"];
const FIRST_PARTY = "launchway_*";

export default function addPythonLibraries(tree: Tree): string[] {
  const templates = readTemplates();
  for (const library of PYTHON_LIBRARIES) {
    if (tree.exists(`${library}/pyproject.toml`)) continue;
    for (const [file, text] of templates) {
      if (file.startsWith(`${library}/`) && !tree.exists(file)) tree.write(file, text);
    }
  }
  return manualSteps(addMembers(tree), addFirstParty(tree));
}

function addMembers(tree: Tree): string | undefined {
  let members: string[];
  try {
    members = uvMembers(tree);
  } catch {
    return manualStep(
      `${PYPROJECT} has no [tool.uv.workspace] members list: add ${PYTHON_LIBRARIES.map((l) => `"${l}"`).join(" and ")} to the uv workspace's members, then run \`uv lock\`.`,
    );
  }
  for (const library of PYTHON_LIBRARIES) {
    if (!members.includes(library)) addUvMember(tree, library);
  }
  return undefined;
}

function addFirstParty(tree: Tree): string | undefined {
  const text = tree.read(PYPROJECT, "utf-8") ?? "";
  if (!/^known-first-party\s*=\s*\[[^\]]*\]/m.test(text)) {
    return manualStep(
      `${PYPROJECT} has no known-first-party list under [tool.ruff.lint.isort]: add "${FIRST_PARTY}" to it, so Ruff sorts the imports of Launchway's Python libraries as first-party.`,
    );
  }
  addFirstPartyModules(tree, FIRST_PARTY);
  return undefined;
}
