import { isDeepStrictEqual } from "node:util";
import { parseTOML, type AST } from "toml-eslint-parser";

const providerPath = ["model_providers", "opencodex"];
const capabilityField = "capabilities.cyber_access_programs";
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
type Table = Record<string, unknown>;
type Path = string[];

function isTable(value: unknown): value is Table {
  return value !== null && typeof value === "object"
    && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

function own(table: Table, key: string): unknown {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function requireTable(value: unknown): Table {
  if (value === undefined) return {};
  if (isTable(value)) return value;
  throw new Error("Host config has a non-table value in the OpenCodex provider path.");
}

function quote(value: string): string {
  return JSON.stringify(value).replace(/\x7f/g, "\\u007f");
}

function keyText(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : quote(key);
}

function valueText(value: unknown): string {
  if (typeof value === "string") return quote(value);
  if (typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "nan";
    if (!Number.isFinite(value)) return value < 0 ? "-inf" : "inf";
    if (Object.is(value, -0)) return "-0.0";
    if (!Number.isInteger(value) || Number.isSafeInteger(value)) return String(value);
    return value.toExponential();
  }
  if (Array.isArray(value)) return "[" + Array.from(value, valueText).join(", ") + "]";
  if (isTable(value)) {
    return "{ " + Object.entries(value).map(([key, entry]) => `${keyText(key)} = ${valueText(entry)}`).join(", ") + " }";
  }
  throw new Error("Unsupported TOML value in sync settings.");
}

class TomlDate {
  constructor(readonly kind: string, readonly text: string) {}
}

function define(target: object, key: string | number, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

function tableAt(table: Table, path: readonly (string | number)[]): Table {
  let target: Table | unknown[] = table;
  for (const [index, key] of path.entries()) {
    if (!Object.hasOwn(target, key)) define(target, key, typeof path[index + 1] === "number" ? [] : {});
    target = (target as Record<string | number, Table | unknown[]>)[key];
  }
  return target as Table;
}

function readEntries(table: Table, entries: readonly AST.TOMLKeyValue[]): Table {
  for (const entry of entries) {
    const path = keyPath(entry.key);
    define(tableAt(table, path.slice(0, -1)), path.at(-1)!, readValue(entry.value));
  }
  return table;
}

function readValue(node: AST.TOMLContentNode): unknown {
  if (node.type === "TOMLArray") return node.elements.map(readValue);
  if (node.type === "TOMLInlineTable") return readEntries({}, node.body);
  if (node.kind === "integer") return node.bigint;
  if ("datetime" in node) return new TomlDate(node.kind, node.datetime);
  return node.value;
}

function readLayout(layout: AST.TOMLTopLevelTable): Table {
  const result: Table = {};
  for (const entry of layout.body) {
    if (entry.type === "TOMLTable") readEntries(tableAt(result, entry.resolvedKey), entry.body);
    else readEntries(result, [entry]);
  }
  return result;
}

function requestedValue(value: unknown): unknown {
  if (typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0)) return BigInt(value);
  if (Array.isArray(value)) return value.map(requestedValue);
  if (isTable(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, requestedValue(entry)]));
  return value;
}

export function parseSourceToml(data: Buffer): Readonly<Table> {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(data);
  return readLayout(parseLayout(source, "Stack config is not valid TOML."));
}

function parseLayout(source: string, error = "Host TOML layout could not be edited safely."): AST.TOMLTopLevelTable {
  try {
    return parseTOML(source, { tomlVersion: "1.0" }).body[0];
  } catch {
    throw new Error(error);
  }
}

type Scope = AST.TOMLTopLevelTable | AST.TOMLTable | AST.TOMLInlineTable;

function keyPath(key: AST.TOMLKey): Path {
  return key.keys.map(part => part.type === "TOMLBare" ? part.name : part.value);
}

function startsWith(path: Path, prefix: Path): boolean {
  return prefix.length <= path.length && prefix.every((part, index) => path[index] === part);
}

function splice(source: string, start: number, end: number, text: string): string {
  return source.slice(0, start) + text + source.slice(end);
}

function textEdit(source: string, layout: AST.TOMLTopLevelTable, path: Path, value: unknown, eol: string, equal: boolean): string {
  let anchor: { scope: Scope; path: Path; depth: number } = { scope: layout, path: [], depth: 0 };
  let exact: AST.TOMLContentNode | undefined;
  let implicitHeader: Path = [];
  const replacedStatements: AST.Range[] = [];

  function visit(scope: Scope, scopePath: Path): void {
    if (scopePath.length > anchor.depth) anchor = { scope, path: scopePath, depth: scopePath.length };
    for (const entry of scope.body) {
      if (entry.type === "TOMLTable") {
        const header = keyPath(entry.key);
        if (startsWith(header, path)) {
          // Locate the closing bracket(s) after any whitespace inside the header.
          const end = source.indexOf("]", entry.key.range[1]) + (entry.kind === "array" ? 2 : 1);
          replacedStatements.push([entry.range[0], end]);
          replacedStatements.push(...entry.body.map(statement => statement.range));
          continue;
        }
        if (entry.resolvedKey.some(part => typeof part === "number")) continue;
        if (startsWith(path, header) && header.length < path.length) visit(entry, header);
        // A header can implicitly define ancestors, including the provider table.
        let shared = 0;
        while (shared < path.length - 1 && shared < header.length && path[shared] === header[shared]) shared++;
        if (shared > implicitHeader.length) implicitHeader = header.slice(0, shared);
        continue;
      }

      const entryPath = [...scopePath, ...keyPath(entry.key)];
      if (entryPath.length > path.length && startsWith(entryPath, path) && scope.type !== "TOMLInlineTable") {
        replacedStatements.push(entry.range);
      }
      if (startsWith(path, entryPath)) {
        if (path.length === entryPath.length) exact = entry.value;
        else if (entry.value.type === "TOMLInlineTable") visit(entry.value, entryPath);
      }
      // Dotted assignments define their intermediate tables within this scope.
      let shared = scopePath.length;
      while (shared < path.length - 1 && shared < entryPath.length - 1 && path[shared] === entryPath[shared]) shared++;
      if (shared > anchor.depth) anchor = { scope, path: scopePath, depth: shared };
    }
  }

  visit(layout, []);
  if (equal) return source;
  if (exact) return splice(source, exact.range[0], exact.range[1], valueText(value));
  if (replacedStatements.length) {
    // Remove the replaced table's syntax, leaving its comments in the document.
    for (const [start, end] of replacedStatements.sort((a, b) => b[0] - a[0])) {
      const comments = layout.parent.comments
        .filter(comment => comment.range[0] >= start && comment.range[1] <= end)
        .map(comment => source.slice(...comment.range));
      source = splice(source, start, end, comments.length ? comments.join(eol) + eol : "");
    }
    return textEdit(source, parseLayout(source), path, value, eol, false);
  }

  const { scope } = anchor;
  if (scope.type !== "TOMLInlineTable") {
    const header = implicitHeader.length > providerPath.length ? implicitHeader : providerPath;
    if (path.length > providerPath.length && header.length > anchor.depth) {
      const suffix = path.slice(header.length);
      const assignment = newAssignment(suffix, value);
      const padding = source && !source.endsWith("\n") ? eol : "";
      return source + padding + eol + `[${header.map(keyText).join(".")}]` + eol + assignment + eol;
    }
  }

  const suffix = path.slice(anchor.path.length);
  // Keep dotted tables dotted, but introduce a new capabilities table inline.
  const assignment = scope.type === "TOMLInlineTable" && anchor.depth === 1 && startsWith(path, providerPath)
    ? `opencodex = { ${newAssignment(suffix.slice(1), value)} }`
    : newAssignment(suffix, value, path.length - anchor.depth > 1);
  if (scope.type === "TOMLInlineTable") {
    const last = scope.body.at(-1);
    const offset = last?.range[1] ?? scope.range[0] + 1;
    return splice(source, offset, offset, (last ? ", " : " ") + assignment);
  }

  const last = scope.body.findLast(entry => entry.type === "TOMLKeyValue");
  const lineEnd = last?.range[1] ?? (scope.type === "TOMLTable" ? scope.key.range[1] : undefined);
  if (lineEnd === undefined) return assignment + eol + source;
  const newline = source.indexOf("\n", lineEnd);
  if (newline === -1) return source + eol + assignment + eol;
  return splice(source, newline + 1, newline + 1, assignment + eol);
}

function newAssignment(path: Path, value: unknown, createInline = true): string {
  if (createInline && path.at(-2) === "capabilities" && path.at(-1) === "cyber_access_programs") {
    return `${path.slice(0, -1).map(keyText).join(".")} = ${valueText({ cyber_access_programs: value })}`;
  }
  return `${path.map(keyText).join(".")} = ${valueText(value)}`;
}

function setExpected(table: Table, [key, ...rest]: Path, value: unknown): void {
  let entry = value;
  if (rest.length) {
    const child = { ...requireTable(own(table, key)) };
    setExpected(child, rest, value);
    entry = child;
  }
  define(table, key, entry);
}

export function mergeConfig(original: Buffer | null, root: Table, fields: Table): { output: Buffer; changed: string[] } {
  const input = original ?? Buffer.alloc(0);
  const hasBom = input.subarray(0, bom.length).equals(bom);
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(hasBom ? input.subarray(bom.length) : input);
  } catch {
    throw new Error("Host config is not valid UTF-8.");
  }

  const eol = source.includes("\r\n") && !source.replaceAll("\r\n", "").includes("\n") ? "\r\n" : "\n";
  let layout = parseLayout(source, "Host config is not valid TOML.");
  const expected = readLayout(layout);
  const changed: string[] = [];

  function update(path: Path, current: unknown, value: unknown): void {
    const wanted = requestedValue(value);
    const updated = textEdit(source, layout, path, value, eol, value !== undefined && isDeepStrictEqual(current, wanted));
    if (updated === source) return;
    source = updated;
    layout = parseLayout(source);
    setExpected(expected, path, wanted);
    changed.push(path.join("."));
  }

  for (const [key, value] of Object.entries(root)) update([key], own(expected, key), value);
  const providers = requireTable(own(expected, providerPath[0]));
  let provider = requireTable(own(providers, providerPath[1]));
  for (const [key, value] of Object.entries(fields)) {
    if (key === capabilityField) {
      const capabilities = requireTable(own(provider, "capabilities"));
      update([...providerPath, "capabilities", "cyber_access_programs"], own(capabilities, "cyber_access_programs"), value);
    } else {
      update([...providerPath, key], own(provider, key), value);
    }
    provider = requireTable(own(requireTable(own(expected, providerPath[0])), providerPath[1]));
  }

  if (!changed.length) return { output: input, changed };
  if (!isDeepStrictEqual(readLayout(layout), expected)) {
    throw new Error("TOML merge would change unrelated settings. Review the host provider layout.");
  }
  return { output: Buffer.from((hasBom ? "\uFEFF" : "") + source, "utf8"), changed };
}
