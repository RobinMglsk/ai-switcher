/**
 * Minimal INI editor that keeps everything it does not touch byte for byte: comments, blank lines, key order and
 * unknown lines. It exists so that saving one preset never rewrites or reformats the rest of models.ini.
 */

export class IniError extends Error {}

type Line =
  | { kind: "blank"; raw: string }
  | { kind: "comment"; raw: string }
  | { kind: "section"; raw: string; name: string }
  | { kind: "kv"; raw: string; key: string; value: string }
  | { kind: "other"; raw: string };

const SECTION = /^\s*\[([^\]\r\n]+)\]\s*$/;
const KV = /^\s*([^=\s;#\[][^=]*?)\s*=\s*(.*?)\s*$/;

export const NAME_RE = /^(\*|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
export const KEY_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const MAX_VALUE_LENGTH = 1000;

export function validateName(name: string): void {
  if (!NAME_RE.test(name)) throw new IniError(`invalid preset name "${name}" (letters, digits, . _ - and at most 64 characters)`);
}

/** `known` are keys already in the file: llama.cpp accepts more than we allow to create, and those must stay editable */
export function validateEntries(entries: Record<string, string>, known: ReadonlySet<string> = new Set()): void {
  for (const [key, value] of Object.entries(entries)) {
    if (!KEY_RE.test(key) && !known.has(key)) throw new IniError(`invalid key "${key}" (lowercase letters, digits and - only)`);
    if (typeof value !== "string" || value.length === 0) throw new IniError(`key "${key}" needs a value (remove the key instead of leaving it empty)`);
    if (value.length > MAX_VALUE_LENGTH) throw new IniError(`value of "${key}" is too long`);
    if (/[\r\n\0]/.test(value)) throw new IniError(`value of "${key}" must be a single line`);
  }
}

function classify(raw: string): Line {
  if (raw.trim() === "") return { kind: "blank", raw };
  if (/^\s*[;#]/.test(raw)) return { kind: "comment", raw };
  const s = SECTION.exec(raw);
  if (s) return { kind: "section", raw, name: s[1]!.trim() };
  const kv = KV.exec(raw);
  if (kv) return { kind: "kv", raw, key: kv[1]!, value: kv[2]! };
  return { kind: "other", raw };
}

export class IniDocument {
  private constructor(
    private lines: Line[],
    private readonly eol: string,
    private readonly finalNewline: boolean,
  ) {}

  static parse(text: string): IniDocument {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const finalNewline = text.length === 0 || /\n$/.test(text);
    const body = text.replace(/\r?\n$/, "");
    return new IniDocument(text.length === 0 ? [] : body.split(/\r?\n/).map(classify), eol, finalNewline);
  }

  toString(): string {
    if (this.lines.length === 0) return "";
    return this.lines.map((l) => l.raw).join(this.eol) + (this.finalNewline ? this.eol : "");
  }

  private find(name: string): { start: number; end: number } | undefined {
    const start = this.lines.findIndex((l) => l.kind === "section" && l.name === name);
    if (start < 0) return undefined;
    let end = start + 1;
    while (end < this.lines.length && this.lines[end]!.kind !== "section") end++;
    return { start, end };
  }

  sectionNames(): string[] {
    return this.lines.filter((l): l is Extract<Line, { kind: "section" }> => l.kind === "section").map((l) => l.name);
  }

  get(name: string): Record<string, string> | undefined {
    const range = this.find(name);
    if (!range) return undefined;
    const out: Record<string, string> = {};
    for (let i = range.start + 1; i < range.end; i++) {
      const l = this.lines[i]!;
      if (l.kind === "kv" && !(l.key in out)) out[l.key] = l.value;
    }
    return out;
  }

  /** Replace the keys of a section: existing lines are edited in place, missing keys are removed, new keys are appended. */
  setSection(name: string, entries: Record<string, string>): void {
    const range = this.find(name);
    if (!range) {
      validateName(name);
      throw new IniError(`preset "${name}" does not exist`);
    }
    validateEntries(entries, new Set(Object.keys(this.get(name) ?? {})));
    const wanted = new Map(Object.entries(entries));
    const seen = new Set<string>();
    const kept: Line[] = [];
    let lastKv = -1;
    for (let i = range.start + 1; i < range.end; i++) {
      const l = this.lines[i]!;
      if (l.kind === "kv") {
        if (!wanted.has(l.key) || seen.has(l.key)) continue; // removed, or a duplicate of a key we already handled
        seen.add(l.key);
        const value = wanted.get(l.key)!;
        kept.push(value === l.value ? l : { kind: "kv", raw: `${l.key} = ${value}`, key: l.key, value });
        lastKv = kept.length - 1;
      } else {
        kept.push(l);
      }
    }
    const added: Line[] = [...wanted].filter(([k]) => !seen.has(k)).map(([key, value]) => ({ kind: "kv", raw: `${key} = ${value}`, key, value }));
    const at = lastKv >= 0 ? lastKv + 1 : 0;
    kept.splice(at, 0, ...added);
    this.lines.splice(range.start + 1, range.end - range.start - 1, ...kept);
  }

  addSection(name: string, entries: Record<string, string>): void {
    validateName(name);
    validateEntries(entries);
    if (name === "*") throw new IniError('"*" is the defaults section and cannot be created');
    if (this.find(name)) throw new IniError(`preset "${name}" already exists`);
    while (this.lines.length && this.lines[this.lines.length - 1]!.kind === "blank") this.lines.pop();
    if (this.lines.length) this.lines.push({ kind: "blank", raw: "" });
    this.lines.push({ kind: "section", raw: `[${name}]`, name });
    for (const [key, value] of Object.entries(entries)) this.lines.push({ kind: "kv", raw: `${key} = ${value}`, key, value });
  }

  /**
   * Removes a section and the comment block directly above its header. A comment block directly above the *next*
   * header belongs to that next section even though it parses as the tail of this one, so it is kept.
   */
  removeSection(name: string): void {
    if (name === "*") throw new IniError('"*" is the defaults section and cannot be removed');
    const range = this.find(name);
    if (!range) {
      validateName(name);
      throw new IniError(`preset "${name}" does not exist`);
    }
    let start = range.start;
    while (start > 0 && this.lines[start - 1]!.kind === "comment") start--;
    let end = range.end;
    if (end < this.lines.length) {
      while (end - 1 > range.start && this.lines[end - 1]!.kind === "comment") end--;
    }
    this.lines.splice(start, end - start);
    while (this.lines.length && this.lines[this.lines.length - 1]!.kind === "blank") this.lines.pop();
  }
}
