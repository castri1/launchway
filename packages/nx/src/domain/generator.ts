/**
 * `pnpm new domain <name>` (`nx g @launchway/nx:domain <name>`): a new business domain with its
 * agent guide, its event contracts and its shared infra, modeled on domains/orders.
 */
import path from "node:path";
import { type GeneratorCallback, generateFiles, type Tree } from "@nx/devkit";
import {
  launchwayDependencySpecifier,
  launchwaySchemaPath,
  launchwayTsReference,
} from "../shared/launchway.ts";
import { checkDomainName, domainNames } from "../shared/names.ts";
import {
  CHECK_STEPS,
  formatSteps,
  PNPM_INSTALL,
  runSteps,
  UV_LOCK,
  writtenFiles,
} from "../shared/tasks.ts";
import {
  addDomainOwners,
  addFirstPartyModules,
  addRootTsReference,
  addUvMember,
  CODEOWNERS,
  listDomains,
  platformOwners,
  requireFreeProjectNames,
  uvPackageNames,
} from "../shared/workspace.ts";

export interface DomainOptions {
  readonly name: string;
  readonly owners?: string;
}

const OWNER = /^(@[A-Za-z0-9-]+(\/[A-Za-z0-9._-]+)?|[^@\s]+@[^@\s]+)$/;

export default async function domainGenerator(
  tree: Tree,
  options: DomainOptions,
): Promise<GeneratorCallback> {
  const names = domainNames(options.name);
  const { domain } = names;
  checkDomainName(domain);
  const root = `domains/${domain}`;
  if (tree.exists(root)) {
    throw new Error(
      `The domain "${domain}" already exists (${root}). Existing domains: ${listDomains(tree).join(", ")}. Add a project to it with \`pnpm new project ${domain} <name> --kind api|worker --lang ts|python\`.`,
    );
  }
  requireFreeProjectNames(
    tree,
    [names.infraProject, names.contractsPackage, names.contractsPythonPackage, `@${domain}/infra`],
    "Choose another domain name.",
  );
  const pythonOwner = uvPackageNames(tree).get(names.contractsPythonPackage);
  if (pythonOwner !== undefined) {
    throw new Error(
      `The Python package name "${names.contractsPythonPackage}" is already used by ${pythonOwner}. Choose another domain name.`,
    );
  }
  const owners = ownersOf(tree, options.owners);

  generateFiles(tree, path.join(import.meta.dirname, "files"), root, {
    ...names,
    // How the domain's infra depends on the Launchway packages (shared/launchway.ts).
    cdkPatternsSpecifier: launchwayDependencySpecifier(tree, "@launchway/cdk-patterns"),
    cdkPatternsReference:
      launchwayTsReference(tree, `${root}/infra`, "@launchway/cdk-patterns") ?? "",
    flagsSchemaPath: launchwaySchemaPath(
      tree,
      `${root}/infra`,
      "@launchway/cdk-patterns",
      "schemas/flags.schema.json",
    ),
  });

  const contracts = `${root}/libs/contracts`;
  addRootTsReference(tree, contracts);
  addRootTsReference(tree, `${root}/infra`);
  addUvMember(tree, `${contracts}/python`);
  addFirstPartyModules(tree, `${names.domainSnake}_*`);
  addDomainOwners(tree, domain, owners);

  return runSteps(
    tree,
    [PNPM_INSTALL, ...UV_LOCK, ...formatSteps(writtenFiles(tree))],
    [
      `Describe the domain in ${root}/AGENTS.md ("What it does"): agents read it first.`,
      `Add events with \`pnpm new event ${domain} <EventName> --producer <project>\` and projects with \`pnpm new project ${domain} <name> --kind api|worker --lang ts|python\`.`,
      ...CHECK_STEPS,
    ],
  );
}

function ownersOf(tree: Tree, given: string | undefined): string[] {
  const owners = given?.trim() ? given.trim().split(/\s+/) : platformOwners(tree);
  if (owners.length === 0 && tree.exists(CODEOWNERS)) {
    throw new Error(
      `${CODEOWNERS} has no /platform/ rule to take the default owners from. Pass --owners "@org/team".`,
    );
  }
  for (const owner of owners) {
    if (!OWNER.test(owner)) {
      throw new Error(
        `Invalid owner "${owner}": use a GitHub user (@name), a team (@org/team) or an email address.`,
      );
    }
  }
  return owners;
}
