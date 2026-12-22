/**
 * The files every new repository gets: `files/` beside this module, one file per file of the new
 * repository, in its final form, named `<path>.template` (so this repository's tools don't take
 * `files/package.json`, `files/biome.json` or `files/.gitignore` for their own, and npm keeps
 * dotfiles such as `.gitignore` in the tarball). The build copies the folder beside the compiled
 * preset (dev/copy-assets.ts).
 *
 * The only things filled in are the tokens that depend on the answers or on the preset's version
 * (`TOKENS`), written `{{token}}`. Everything else is copied as it is: to change what new
 * repositories get, change the file. `templates.test.ts` keeps the tooling files equal to this
 * repository's own and compares the preset's whole output with a committed snapshot.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const TEMPLATES_DIR = path.join(import.meta.dirname, "files");
export const TEMPLATE_SUFFIX = ".template";

/** The values the preset fills in, and the files that hold them. */
export interface Tokens {
  /** The repository's name (package.json). */
  readonly name: string;
  /** The platform owners, space-separated (.github/CODEOWNERS). */
  readonly owners: string;
  /** The day the repository is created, YYYY-MM-DD (decision record 0001). */
  readonly date: string;
  /** The version of every `@launchway/*` package: the preset's own (pnpm-workspace.yaml). */
  readonly version: string;
}

export const TOKENS: readonly (keyof Tokens)[] = ["name", "owners", "date", "version"];

const TOKEN = new RegExp(`\\{\\{(${TOKENS.join("|")})\\}\\}`, "g");

/** The template files under `dir`, by the path they get in a new repository, unfilled. */
export function readTemplates(dir: string = TEMPLATES_DIR): Map<string, string> {
  const files = new Map<string, string>();
  const entries = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
  for (const file of entries) {
    if (!file.endsWith(TEMPLATE_SUFFIX)) {
      throw new Error(
        `${path.join(dir, file)} is not named <path>${TEMPLATE_SUFFIX}: every file of the preset's templates is, so this repository's own tools leave it alone.`,
      );
    }
    const target = file.slice(0, -TEMPLATE_SUFFIX.length).split(path.sep).join("/");
    files.set(target, readFileSync(path.join(dir, file), "utf8"));
  }
  return files;
}

/** Fills in every `{{token}}` of `TOKENS`; other text (`${{ github.sha }}`…) stays as it is. */
export function fillTokens(text: string, tokens: Tokens): string {
  return text.replace(TOKEN, (_, token: keyof Tokens) => tokens[token]);
}
