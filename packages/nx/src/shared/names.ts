/**
 * Name rules and the names derived from them. The rules are the ones the repository already
 * enforces elsewhere, so a generated project never fails later on a name:
 *
 * - domains and projects: kebab-case (`launchwayApp()` in packages/cdk-patterns/src/app.ts);
 * - `infra` is reserved for a domain's own infrastructure (`DOMAIN_INFRA_PROJECT`);
 * - events: PascalCase, the schema's `title` (`eventOf()` in the contracts' generate script).
 */

/** Kebab-case: lowercase letters and digits separated by single dashes, starting with a letter. */
export const KEBAB_CASE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
/** PascalCase event names, such as `OrderCreated`. */
export const PASCAL_CASE = /^[A-Z][A-Za-z0-9]*$/;
/** The project name of a domain's own infrastructure (`domains/<domain>/infra`). */
export const RESERVED_PROJECT = "infra";
/** CodePipeline's limit on pipeline names, which are the infra projects' Nx names. */
const PIPELINE_NAME_MAX = 100;

export function checkDomainName(name: string): void {
  if (!KEBAB_CASE.test(name)) {
    throw new Error(
      `Invalid domain name "${name}": use kebab-case, lowercase letters and digits separated by single dashes, starting with a letter (such as billing or customer-support).`,
    );
  }
}

export function checkProjectName(name: string): void {
  if (!KEBAB_CASE.test(name)) {
    throw new Error(
      `Invalid project name "${name}": use kebab-case, lowercase letters and digits separated by single dashes, starting with a letter (such as invoice-api).`,
    );
  }
  if (name === RESERVED_PROJECT) {
    throw new Error(
      `The project name "${RESERVED_PROJECT}" is reserved for a domain's own infrastructure (domains/<domain>/infra). Choose another name.`,
    );
  }
  if (`${name}-infra`.length > PIPELINE_NAME_MAX) {
    throw new Error(
      `The project name "${name}" is too long: its pipeline, ${name}-infra, would exceed CodePipeline's ${PIPELINE_NAME_MAX} characters.`,
    );
  }
}

export function checkEventName(name: string): void {
  if (!PASCAL_CASE.test(name)) {
    throw new Error(
      `Invalid event name "${name}": use PascalCase, letters and digits starting with an uppercase letter, in the past tense (such as OrderCreated or InvoicePaid).`,
    );
  }
}

/** `invoice-api` → `invoice_api`: a Python module name. */
export function snakeCase(kebab: string): string {
  return kebab.replaceAll("-", "_");
}

/** `OrderCreated` → `order-created`: the event's file name, as the contracts expect. */
export function kebabCase(pascal: string): string {
  return pascal
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
    .toLowerCase();
}

/**
 * `OrderCreated` → `ORDER_CREATED`: the constant the contracts' generate script exports. Same
 * rule as `constantCase()` there.
 */
export function constantCase(pascal: string): string {
  return pascal.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

/** `OrderCreated` → `orderCreated`: the prefix of the schema constant (`orderCreatedSchema`). */
export function camelCase(pascal: string): string {
  return pascal.charAt(0).toLowerCase() + pascal.slice(1);
}

/** `invoice-api` → `InvoiceApi`. */
export function pascalCase(kebab: string): string {
  return kebab
    .split("-")
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
}

/** Every name derived from a domain. */
export interface DomainNames {
  /** `customer-support` */
  readonly domain: string;
  /** `customer_support`: the Python prefix. */
  readonly domainSnake: string;
  /** `@customer-support/contracts` */
  readonly contractsPackage: string;
  /** `customer-support-contracts`: the Python contracts package and its Nx project. */
  readonly contractsPythonPackage: string;
  /** `customer_support_contracts` */
  readonly contractsModule: string;
  /** `customer-support-infra`: the domain infra's Nx project and pipeline. */
  readonly infraProject: string;
}

export function domainNames(domain: string): DomainNames {
  const domainSnake = snakeCase(domain);
  return {
    domain,
    domainSnake,
    contractsPackage: `@${domain}/contracts`,
    contractsPythonPackage: `${domain}-contracts`,
    contractsModule: `${domainSnake}_contracts`,
    infraProject: `${domain}-infra`,
  };
}
