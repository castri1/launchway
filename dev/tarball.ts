/**
 * Reads the entries of a .tgz (an npm tarball) straight from its bytes: names, types and the
 * contents of regular files. `pnpm check:packages` and dev/release/scan.ts scan what is really in
 * a tarball with it, not what an extraction left on disk (which drops or rewrites symlinks, links
 * and paths outside its folder). Reading the format here, instead of parsing `tar -tv` output,
 * gives every entry's type the same way with bsdtar (macOS) and GNU tar (Linux CI).
 *
 * It fails closed: anything it does not fully understand throws, so nothing in a tarball goes
 * unscanned. Accepted: ustar headers (magic `ustar`) with a valid checksum and octal numbers,
 * their prefix field, GNU long names (`L`), and pax extended headers (`x`) whose records are
 * `path` and `size` (both honoured) or the times `mtime`, `atime` and `ctime`. Thrown: base-256
 * or malformed numbers, a wrong checksum, any other pax record, global pax headers (`g`), GNU long
 * link names (`K`), an archive cut short, one without its two zero end blocks or with anything
 * but zeros after them, and one without entries. Only Node.js built-ins are used: publish.yml's
 * scan job installs nothing.
 */
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";

export type EntryType = "file" | "directory" | "symlink" | "hardlink" | "other";

export interface TarEntry {
  /** 1-based position in the tarball, counting only real entries (not pax or GNU headers). */
  readonly index: number;
  readonly name: string;
  readonly type: EntryType;
  /** The raw type flag, for messages about an `other` entry. */
  readonly flag: string;
  /** The contents of a regular file. */
  readonly content?: Buffer;
}

const BLOCK = 512;
/** pax records honoured (path, size) or harmless (the times, checked to be numbers). */
const PAX_TIMES = ["mtime", "atime", "ctime"];

export class TarError extends Error {}

function field(header: Buffer, start: number, length: number): string {
  const bytes = header.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return bytes.subarray(0, end === -1 ? length : end).toString("utf8");
}

/** An octal number field: only digits 0-7 between NULs and spaces; base-256 and the rest throw. */
export function octal(header: Buffer, start: number, length: number, what: string): number {
  const text = header
    .subarray(start, start + length)
    .toString("latin1")
    .replace(/^[\0 ]+|[\0 ]+$/g, "");
  if (!/^[0-7]+$/.test(text)) {
    throw new TarError(`the ${what} field of a header is not an octal number`);
  }
  return Number.parseInt(text, 8);
}

/** The header's checksum: the unsigned sum of its bytes, the checksum field counted as spaces. */
function checksum(header: Buffer): number {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : (header[i] as number);
  return sum;
}

/** The `key=value` records of a pax header; a malformed one throws. */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let at = 0;
  while (at < data.length) {
    const space = data.indexOf(0x20, at);
    const digits = space === -1 ? "" : data.subarray(at, space).toString("latin1");
    const length = Number.parseInt(digits, 10);
    if (
      !/^[1-9][0-9]*$/.test(digits) ||
      at + length > data.length ||
      data[at + length - 1] !== 0x0a
    ) {
      throw new TarError("a pax header record is malformed");
    }
    const record = data.subarray(space + 1, at + length - 1).toString("utf8");
    const equals = record.indexOf("=");
    if (equals <= 0) throw new TarError("a pax header record has no key");
    records.set(record.slice(0, equals), record.slice(equals + 1));
    at += length;
  }
  return records;
}

function checkPax(records: Map<string, string>): void {
  for (const [key, value] of records) {
    if (key === "path") continue;
    if (key === "size" && /^[0-9]+$/.test(value)) continue;
    if (PAX_TIMES.includes(key) && /^-?[0-9]+(\.[0-9]+)?$/.test(value)) continue;
    throw new TarError(`a pax header has the record "${key}", which this reader does not honour`);
  }
}

function typeOf(flag: string): EntryType {
  // 7 is a contiguous file: a regular file to every reader.
  if (flag === "0" || flag === "\0" || flag === "7") return "file";
  if (flag === "5") return "directory";
  if (flag === "2") return "symlink";
  if (flag === "1") return "hardlink";
  return "other";
}

/** Every entry of a gzipped tar, in order. Throws a TarError on anything it can't vouch for. */
export function readTarball(file: string): TarEntry[] {
  return readTar(gunzipSync(readFileSync(file)));
}

export function readTar(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let pax: Map<string, string> | undefined;
  let longName: string | undefined;
  let at = 0;
  let ended = false;
  while (at + BLOCK <= tar.length) {
    const header = tar.subarray(at, at + BLOCK);
    if (header.every((byte) => byte === 0)) {
      const next = tar.subarray(at + BLOCK, at + 2 * BLOCK);
      if (next.length !== BLOCK || !next.every((byte) => byte === 0)) {
        throw new TarError("the archive has a single zero block, not the two that end it");
      }
      if (!tar.subarray(at + 2 * BLOCK).every((byte) => byte === 0)) {
        throw new TarError("the archive has data after its end");
      }
      ended = true;
      break;
    }
    if (!header.subarray(257, 262).equals(Buffer.from("ustar"))) {
      throw new TarError("a header is not a ustar header");
    }
    if (octal(header, 148, 8, "checksum") !== checksum(header)) {
      throw new TarError("a header's checksum is wrong");
    }
    const flag = header.subarray(156, 157).toString("latin1");
    const headerSize = octal(header, 124, 12, "size");
    const paxSize = pax?.get("size");
    const size = paxSize === undefined ? headerSize : Number.parseInt(paxSize, 10);
    const start = at + BLOCK;
    if (!Number.isSafeInteger(size) || start + size > tar.length) {
      throw new TarError("the archive is cut short");
    }
    const data = tar.subarray(start, start + size);
    at = start + Math.ceil(size / BLOCK) * BLOCK;
    if (at > tar.length) throw new TarError("the archive is cut short");

    if (flag === "x") {
      if (pax !== undefined || longName !== undefined) {
        throw new TarError("two extended headers in a row");
      }
      pax = paxRecords(data);
      checkPax(pax);
      continue;
    }
    if (flag === "L") {
      if (longName !== undefined) throw new TarError("two GNU long names in a row");
      longName = data.toString("utf8").replace(/\0+$/, "");
      if (longName.includes("\0")) throw new TarError("a GNU long name holds a NUL byte");
      continue;
    }
    if (flag === "g" || flag === "K") {
      throw new TarError(`the archive has a "${flag}" header, which this reader does not honour`);
    }

    const prefix = field(header, 345, 155);
    const plain = prefix === "" ? field(header, 0, 100) : `${prefix}/${field(header, 0, 100)}`;
    const name = pax?.get("path") ?? longName ?? plain;
    const type = typeOf(flag);
    entries.push({
      index: entries.length + 1,
      name,
      type,
      flag: flag === "\0" ? "0" : flag,
      ...(type === "file" ? { content: Buffer.from(data) } : {}),
    });
    pax = undefined;
    longName = undefined;
  }
  if (!ended) throw new TarError("the archive does not end with two zero blocks");
  if (pax !== undefined || longName !== undefined) {
    throw new TarError("an extended header is not followed by an entry");
  }
  if (entries.length === 0) throw new TarError("the archive has no entries");
  return entries;
}
