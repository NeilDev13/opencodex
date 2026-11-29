import { describe, expect, test } from "bun:test";
import { mergeConfig, parseSourceToml } from "./toml";

const root = { model_provider: "opencodex", model: "routed" };
const fields = { name: "OpenCodex", base_url: "http://127.0.0.1:12345/v1", "capabilities.cyber_access_programs": true };

function parse(output: Buffer) {
  return Bun.TOML.parse(output.toString("utf8").replace(/^\uFEFF/, ""));
}

describe("mergeConfig", () => {
  test("creates an installable config and reports changes in call order", () => {
    const result = mergeConfig(null, root, fields);
    expect(result.changed).toEqual([
      "model_provider", "model", "model_providers.opencodex.name",
      "model_providers.opencodex.base_url", "model_providers.opencodex.capabilities.cyber_access_programs",
    ]);
    expect(parse(result.output)).toEqual({
      ...root,
      model_providers: { opencodex: {
        name: fields.name, base_url: fields.base_url, capabilities: { cyber_access_programs: true },
      } },
    });
    expect(mergeConfig(result.output, root, fields)).toEqual({ output: result.output, changed: [] });
    expect(mergeConfig(result.output, root, fields).output).toBe(result.output);
  });

  test("preserves BOM, CRLF, Unicode, comments, and unrelated inline values", () => {
    const original = Buffer.from('\uFEFF# caf\u00e9 \u{1f680}\r\nmodel_providers = { opencodex = { capabilities = { extra = true } } } # keep\r\n');
    const { output } = mergeConfig(original, {}, fields);
    expect(output.toString()).toBe(
      '\uFEFF# caf\u00e9 \u{1f680}\r\nmodel_providers = { opencodex = { capabilities = { extra = true, cyber_access_programs = true }, name = "OpenCodex", base_url = "http://127.0.0.1:12345/v1" } } # keep\r\n',
    );
  });

  test("inserts root keys outside tables and skips array-of-tables scopes", () => {
    const original = '# provider\n[model_providers."opencodex"] # header\n'
      + "base_url = 'old' # keep\n\n[[projects]]\nmodel = 'unrelated'\n";
    const { output } = mergeConfig(Buffer.from(original), root, fields);
    expect(output.toString()).toBe(
      'model_provider = "opencodex"\nmodel = "routed"\n'
      + original.replace("'old'", `"${fields.base_url}"`).replace(
        "# keep\n", '# keep\nname = "OpenCodex"\ncapabilities = { cyber_access_programs = true }\n',
      ),
    );
  });

  test.each([
    ["", '"model_providers".\'opencodex\'.'],
    ["[model_providers]\n", "'opencodex'."],
    ["[model_providers.opencodex]\n", ""],
  ])("updates dotted assignments within %j", (header, prefix) => {
    const original = header + prefix + "capabilities.extra = 'keep'\n"
      + prefix + "capabilities.cyber_access_programs = false # switch\n"
      + prefix + "base_url = 'old' # endpoint";
    const { output } = mergeConfig(Buffer.from(original), {}, fields);
    expect(output.toString()).toContain("capabilities.cyber_access_programs = true # switch\n");
    expect(output.toString()).toContain("capabilities.extra = 'keep'\n");
    expect(parse(output)).toEqual({ model_providers: { opencodex: {
      name: fields.name, base_url: fields.base_url, capabilities: { extra: "keep", cyber_access_programs: true },
    } } });
  });

  test.each([
    'model_providers = { other = { model = "keep" } }\n',
    '[model_providers.opencodex.capabilities]\nextra = true\n',
    'model_providers = { opencodex.capabilities.extra = true }\n',
    '[model_providers.opencodex.capabilities.other]\nextra = true\n',
    '[[model_providers.opencodex.plugins]]\nname = "keep"\n',
  ])("adds fields around existing nested scopes in %j", original => {
    const result = mergeConfig(Buffer.from(original), root, fields);
    expect(parse(result.output)).toMatchObject({ ...root, model_providers: { opencodex: {
      name: fields.name, base_url: fields.base_url, capabilities: { cyber_access_programs: true },
    } } });
    expect(mergeConfig(result.output, root, fields).changed).toEqual([]);
  });

  test("preserves unrelated multiline values, temporal values and literal dotted keys", () => {
    const original = [
      'note = """first\n[model_providers.opencodex]\nlast"""',
      "time = 07:32:00",
      "date = 1979-05-27",
      "instant = 1979-05-27T07:32:00Z",
      '"model_providers.opencodex" = "literal"',
      'arr = [1, # comment\n2]',
      "",
    ].join("\n");
    const { output } = mergeConfig(Buffer.from(original), {}, fields);
    expect(output.toString().startsWith(original)).toBe(true);
  });

  test("reads source integers losslessly and preserves unrelated host integers on repeat", () => {
    const source = '\uFEFFmodel = "routed"\nmax = 9_223_372_036_854_775_807\n';
    const parsed = parseSourceToml(Buffer.from(source));
    expect(parsed.max).toBe(9223372036854775807n);

    const original = '# keep\r\n[model_providers.opencodex]\r\n'
      + 'unrelated = { min = -9223372036854775808, limits = [0x7fff_ffff_ffff_ffff] } # keep\r\n'
      + '[[projects]]\r\nlimit = 9223372036854775806\r\n'
      + '[[projects]]\r\nlimit = 9223372036854775807\r\n';
    const routed = { model: parsed.model };
    const { output, changed } = mergeConfig(Buffer.from(original), routed, fields);
    expect(changed).toEqual(["model", ...Object.keys(fields).map(key => "model_providers.opencodex." + key)]);
    expect(output.toString()).toContain(original.split("\r\n")[2] + "\r\n");
    expect(parseSourceToml(output)).toMatchObject({
      model_providers: { opencodex: { unrelated: { min: -9223372036854775808n, limits: [9223372036854775807n] } } },
      projects: [{ limit: 9223372036854775806n }, { limit: 9223372036854775807n }],
    });
    const repeat = mergeConfig(output, routed, fields);
    expect(repeat.changed).toEqual([]);
    expect(repeat.output).toBe(output);
  });

  test("replaces a float with an integer when the requested number is integral", () => {
    const result = mergeConfig(Buffer.from("count = 1.0 # keep\n"), { count: 1 }, {});
    expect(result.output.toString()).toBe("count = 1 # keep\n");
    expect(result.changed).toEqual(["count"]);
  });

  test.each([
    'model_providers = "bad"\n',
    '[[model_providers.opencodex]]\n',
    '[model_providers.opencodex]\ncapabilities = []\n',
  ])("rejects non-tables along the provider path in %j", original => {
    expect(() => mergeConfig(Buffer.from(original), root, fields)).toThrow(/non-table/);
  });

  test.each([
    "[ model ] # header\n# keep\ncustom = true\n",
    "model.custom = [1, # keep\n2]\n",
  ])("replaces a table at a requested scalar key in %j", original => {
    const result = mergeConfig(Buffer.from(original), root, fields);
    expect(parse(result.output)).toMatchObject({ model: "routed" });
    expect(result.output.toString()).toContain("# keep");
  });

  test("rejects invalid UTF-8, malformed TOML, and values that cannot round trip", () => {
    expect(() => parseSourceToml(Buffer.from([0xc3]))).toThrow();
    expect(() => mergeConfig(Buffer.from([0xc3]), root, fields)).toThrow(/UTF-8/);
    expect(() => mergeConfig(Buffer.from('broken = [\n'), root, fields)).toThrow(/TOML/);
    expect(() => mergeConfig(null, { model: undefined }, fields)).toThrow(/Unsupported/);
  });
});
