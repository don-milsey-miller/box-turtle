// json-check (ADR 0034 §9): a guest tool. It runs only inside the turtle, needs no credentials and reaches nothing on
// the host. One action, json-check.validate: {text, schema} -> {valid, errors[]}. Registered only when the turtle's
// /agent/extensions/grants.json lists it, so a workflow step narrowed away from it shows no tool.
import { readFileSync } from "node:fs";

const ACTION = "json-check.validate";
const MAX_ERRORS = 50;

function granted(): boolean {
  try {
    const g = JSON.parse(readFileSync("/agent/extensions/grants.json", "utf8"));
    return Array.isArray(g.actions) && g.actions.some((a: any) => a && a.id === ACTION);
  } catch {
    return false;
  }
}

const typeOf = (v: unknown): string =>
  v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" && Number.isInteger(v) ? "integer" : typeof v;

function matchesType(v: unknown, t: string): boolean {
  const k = typeOf(v);
  return t === k || (t === "number" && k === "integer");
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

// A practical JSON Schema subset: type, enum, const, properties, required, additionalProperties, items, minItems,
// maxItems, uniqueItems, minLength, maxLength, pattern, minimum, maximum, exclusiveMinimum, exclusiveMaximum,
// anyOf, oneOf, allOf, not, and $ref to "#" or "#/$defs/..." or "#/definitions/...". Unknown keywords are ignored.
function check(v: unknown, s: any, path: string, root: any, errors: string[], depth = 0): void {
  if (errors.length >= MAX_ERRORS) return;
  if (depth > 64) { errors.push(`${path}: the schema nests too deeply (a $ref loop?)`); return; }
  if (s === true || s === undefined) return;
  if (s === false) { errors.push(`${path}: no value is allowed here`); return; }
  if (typeof s !== "object" || s === null) { errors.push(`${path}: the schema here isn't an object`); return; }
  if (typeof s.$ref === "string") {
    const ref = s.$ref;
    let target: any;
    if (ref === "#") target = root;
    else {
      const m = /^#\/(\$defs|definitions)\/([^/]+)$/.exec(ref);
      target = m && root[m[1]] ? root[m[1]][decodeURIComponent(m[2])] : undefined;
    }
    if (target === undefined) { errors.push(`${path}: unknown $ref ${ref}`); return; }
    check(v, target, path, root, errors, depth + 1);
  }
  if (s.type !== undefined) {
    const types: string[] = Array.isArray(s.type) ? s.type : [s.type];
    if (!types.some((t) => matchesType(v, t))) {
      errors.push(`${path}: expected ${types.join(" or ")}, got ${typeOf(v)}`);
      return;
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((e: unknown) => same(e, v))) errors.push(`${path}: must be one of ${JSON.stringify(s.enum)}`);
  if ("const" in s && !same(s.const, v)) errors.push(`${path}: must be ${JSON.stringify(s.const)}`);
  if (typeof v === "string") {
    const n = [...v].length;
    if (typeof s.minLength === "number" && n < s.minLength) errors.push(`${path}: shorter than ${s.minLength} characters`);
    if (typeof s.maxLength === "number" && n > s.maxLength) errors.push(`${path}: longer than ${s.maxLength} characters`);
    if (typeof s.pattern === "string") {
      try { if (!new RegExp(s.pattern, "u").test(v)) errors.push(`${path}: doesn't match ${s.pattern}`); }
      catch { errors.push(`${path}: the schema's pattern ${s.pattern} isn't a valid regular expression`); }
    }
  }
  if (typeof v === "number") {
    if (typeof s.minimum === "number" && v < s.minimum) errors.push(`${path}: less than ${s.minimum}`);
    if (typeof s.maximum === "number" && v > s.maximum) errors.push(`${path}: more than ${s.maximum}`);
    if (typeof s.exclusiveMinimum === "number" && v <= s.exclusiveMinimum) errors.push(`${path}: must be more than ${s.exclusiveMinimum}`);
    if (typeof s.exclusiveMaximum === "number" && v >= s.exclusiveMaximum) errors.push(`${path}: must be less than ${s.exclusiveMaximum}`);
  }
  if (Array.isArray(v)) {
    if (typeof s.minItems === "number" && v.length < s.minItems) errors.push(`${path}: fewer than ${s.minItems} items`);
    if (typeof s.maxItems === "number" && v.length > s.maxItems) errors.push(`${path}: more than ${s.maxItems} items`);
    if (s.uniqueItems === true && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) errors.push(`${path}: items aren't unique`);
    if (s.items !== undefined && !Array.isArray(s.items)) v.forEach((x, i) => check(x, s.items, `${path}[${i}]`, root, errors, depth + 1));
  }
  if (typeOf(v) === "object") {
    const o = v as Record<string, unknown>;
    for (const k of Array.isArray(s.required) ? s.required : []) if (!(k in o)) errors.push(`${path}: missing required property "${k}"`);
    const props = s.properties && typeof s.properties === "object" ? s.properties : {};
    for (const [k, x] of Object.entries(o)) {
      if (k in props) check(x, props[k], `${path}.${k}`, root, errors, depth + 1);
      else if (s.additionalProperties === false) errors.push(`${path}: property "${k}" isn't allowed`);
      else if (s.additionalProperties && typeof s.additionalProperties === "object") check(x, s.additionalProperties, `${path}.${k}`, root, errors, depth + 1);
    }
  }
  const passes = (sub: any) => { const e: string[] = []; check(v, sub, path, root, e, depth + 1); return e.length === 0; };
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) check(v, sub, path, root, errors, depth + 1);
  if (Array.isArray(s.anyOf) && !s.anyOf.some(passes)) errors.push(`${path}: matches none of anyOf`);
  if (Array.isArray(s.oneOf)) {
    const n = s.oneOf.filter(passes).length;
    if (n !== 1) errors.push(`${path}: matches ${n} of oneOf, needs exactly 1`);
  }
  if (s.not !== undefined && passes(s.not)) errors.push(`${path}: matches a schema it must not`);
}

export function validate(text: string, schemaText: string): { valid: boolean; errors: string[] } {
  let value: unknown, schema: unknown;
  try { value = JSON.parse(text); } catch (e: any) { return { valid: false, errors: [`text isn't JSON: ${e.message}`] }; }
  try { schema = JSON.parse(schemaText); } catch (e: any) { return { valid: false, errors: [`schema isn't JSON: ${e.message}`] }; }
  const errors: string[] = [];
  check(value, schema, "$", schema, errors);
  if (errors.length >= MAX_ERRORS) errors.push(`stopped after ${MAX_ERRORS} errors`);
  return { valid: errors.length === 0, errors };
}

export default function (pi: any) {
  if (!granted()) return;
  pi.registerTool({
    name: "json-check_validate",
    label: "Check JSON",
    description: "Check that a JSON document matches a JSON Schema. Returns {valid, errors[]}: each error names the path " +
      "($ for the root) and what is wrong. Supports type, enum, const, properties, required, additionalProperties, items, " +
      "length, pattern, numeric limits, anyOf/oneOf/allOf/not and local $ref.",
    promptSnippet: "json-check_validate: check a JSON document against a JSON Schema",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "The JSON document, as text" },
        schema: { type: "string", description: "The JSON Schema, as text" },
      },
      required: ["text", "schema"],
      additionalProperties: false,
    },
    async execute(_id: string, params: { text: string; schema: string }) {
      const r = validate(params.text, params.schema);
      return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
    },
  });
}
