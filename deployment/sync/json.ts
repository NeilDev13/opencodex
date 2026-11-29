const whitespace = /[ \t\r\n]*/y;
// Bun 1.4 supports these methods ahead of the project's TypeScript library.
const losslessJson = JSON as typeof JSON & {
  rawJSON(text: string): object;
  isRawJSON(value: unknown): boolean;
};
const token = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\],:]/y;

export function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !losslessJson.isRawJSON(value);
}

export function parseStrictJson(raw: Buffer): unknown {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  // Keep lexer state local to this document.
  const lexer = new RegExp(token);
  let offset = 0;

  function peek(): string {
    whitespace.lastIndex = offset;
    whitespace.exec(source);
    offset = whitespace.lastIndex;
    return source[offset] ?? "";
  }

  function take(): string {
    peek();
    lexer.lastIndex = offset;
    const match = lexer.exec(source);
    if (!match) throw new SyntaxError("Invalid JSON token.");
    offset = lexer.lastIndex;
    return match[0];
  }

  function expect(expected: string): void {
    if (take() !== expected) throw new SyntaxError("Invalid JSON structure.");
  }

  function value(): unknown {
    const item = take();
    if (item === "{") {
      const result: Record<string, unknown> = Object.create(null);
      if (peek() !== "}") {
        do {
          const keyToken = take();
          if (!keyToken.startsWith('"')) throw new SyntaxError("Invalid JSON key.");
          const key = JSON.parse(keyToken) as string;
          if (Object.hasOwn(result, key)) throw new SyntaxError("Duplicate JSON key.");
          expect(":");
          result[key] = value();
          if (peek() !== ",") break;
          expect(",");
        } while (true);
      }
      expect("}");
      return result;
    }
    if (item === "[") {
      const result: unknown[] = [];
      if (peek() !== "]") {
        do {
          result.push(value());
          if (peek() !== ",") break;
          expect(",");
        } while (true);
      }
      expect("]");
      return result;
    }
    const parsed: unknown = JSON.parse(item);
    if (typeof parsed === "number" && !Number.isSafeInteger(parsed) && /^-?\d+$/.test(item)) {
      return losslessJson.rawJSON(item);
    }
    if (typeof parsed === "number" && !Number.isFinite(parsed)) {
      throw new SyntaxError("Invalid JSON number.");
    }
    return parsed;
  }

  const result = value();
  if (peek()) throw new SyntaxError("Unexpected trailing JSON data.");
  return result;
}
