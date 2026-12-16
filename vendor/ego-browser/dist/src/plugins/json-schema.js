function validateJsonSchema(schema, value, { applyDefaults = false } = {}) {
  const issues = [];
  if (!schema) return { value, issues };
  const result = visit(schema, value, "$", issues, applyDefaults);
  return { value: result, issues };
}
function formatSchemaIssues(issues, limit = 3) {
  const shown = issues.slice(0, limit).map((issue) => `${issue.path}: ${issue.message}`);
  if (issues.length > limit) shown.push(`${issues.length - limit} more`);
  return shown.join("; ");
}
function visit(schema, value, path, issues, applyDefaults) {
  if (schema.anyOf) {
    const { anyOf, ...siblings } = schema;
    const candidate = applyDefaults ? visit(siblings, value, path, [], true) : value;
    let matched;
    for (const option of anyOf) {
      const nested = [];
      const result = visit(option, candidate, path, nested, applyDefaults);
      if (nested.length === 0) {
        matched = { result };
        break;
      }
    }
    if (!matched) {
      const alternatives = anyOf.every(
        (option) => Array.isArray(option.required) && Object.keys(option).length === 1
      ) ? anyOf.map((option) => option.required.join(" and ")) : void 0;
      issues.push({
        path,
        message: alternatives ? `needs ${alternatives.join(" or ")}` : "does not match any allowed shape"
      });
      return value;
    }
    return visit(siblings, matched.result, path, issues, applyDefaults);
  }
  if (schema.type !== void 0) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(type, value))) {
      issues.push({
        path,
        message: `expected ${types.join(" or ")}, got ${describe(value)}`
      });
      return value;
    }
  }
  if (schema.const !== void 0 && !sameJson(schema.const, value)) {
    issues.push({ path, message: `must be ${JSON.stringify(schema.const)}` });
  }
  if (schema.enum && !schema.enum.some((option) => sameJson(option, value))) {
    issues.push({
      path,
      message: `must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`
    });
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== void 0 && length < schema.minLength) {
      issues.push({
        path,
        message: `must be at least ${schema.minLength} characters`
      });
    }
    if (schema.maxLength !== void 0 && length > schema.maxLength) {
      issues.push({
        path,
        message: `must be at most ${schema.maxLength} characters`
      });
    }
    if (schema.pattern !== void 0 && !new RegExp(schema.pattern).test(value)) {
      issues.push({ path, message: `must match /${schema.pattern}/` });
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== void 0 && value < schema.minimum) {
      issues.push({ path, message: `must be >= ${schema.minimum}` });
    }
    if (schema.maximum !== void 0 && value > schema.maximum) {
      issues.push({ path, message: `must be <= ${schema.maximum}` });
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== void 0 && value.length < schema.minItems) {
      issues.push({
        path,
        message: `must have at least ${schema.minItems} items`
      });
    }
    if (schema.maxItems !== void 0 && value.length > schema.maxItems) {
      issues.push({
        path,
        message: `must have at most ${schema.maxItems} items`
      });
    }
    if (schema.items) {
      const items = schema.items;
      return value.map(
        (item, index) => visit(items, item, `${path}[${index}]`, issues, applyDefaults)
      );
    }
    return value;
  }
  if (isPlainObject(value)) {
    const out = applyDefaults ? { ...value } : value;
    const properties = schema.properties || {};
    const own = (name) => Object.hasOwn(value, name) ? value[name] : void 0;
    for (const name of schema.required || []) {
      if (own(name) === void 0 && !(applyDefaults && properties[name]?.default !== void 0)) {
        issues.push({ path: `${path}.${name}`, message: "is required" });
      }
    }
    for (const [name, propertySchema] of Object.entries(properties)) {
      const propertyPath = `${path}.${name}`;
      if (own(name) === void 0) {
        if (applyDefaults && propertySchema.default !== void 0) {
          out[name] = visit(
            propertySchema,
            structuredClone(propertySchema.default),
            `${propertyPath} (default)`,
            issues,
            applyDefaults
          );
        }
        continue;
      }
      const checked = visit(
        propertySchema,
        value[name],
        propertyPath,
        issues,
        applyDefaults
      );
      if (applyDefaults) out[name] = checked;
    }
    if (schema.additionalProperties !== void 0) {
      for (const name of Object.keys(value)) {
        if (Object.hasOwn(properties, name)) continue;
        if (schema.additionalProperties === false) {
          const known = Object.keys(properties);
          issues.push({
            path: `${path}.${name}`,
            message: known.length ? `is not allowed (expected ${known.join(", ")})` : "is not allowed"
          });
        } else if (typeof schema.additionalProperties === "object") {
          const checked = visit(
            schema.additionalProperties,
            value[name],
            `${path}.${name}`,
            issues,
            applyDefaults
          );
          if (applyDefaults) out[name] = checked;
        }
      }
    }
    return out;
  }
  return value;
}
function matchesType(type, value) {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "object":
      return isPlainObject(value);
    case "array":
      return Array.isArray(value);
    case "null":
      return value === null;
    default:
      return true;
  }
}
function describe(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (value === void 0) return "nothing";
  return typeof value;
}
function sameJson(left, right) {
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => sameJson(item, right[index]));
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every(
      (key) => Object.hasOwn(right, key) && sameJson(left[key], right[key])
    );
  }
  return Object.is(left, right) || left === right;
}
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function schemaCallShape(schema) {
  const properties = Object.keys(schema?.properties || {});
  if (properties.length === 0) return "{}";
  const required = new Set(schema?.required || []);
  return `{ ${properties.map((name) => required.has(name) ? name : `${name}?`).join(", ")} }`;
}
function schemaCallExample(ref, schema) {
  const properties = schema?.properties || {};
  const required = requiredForExample(schema).filter(
    (name) => Object.hasOwn(properties, name)
  );
  const head = `await page.runPlugin(${JSON.stringify(ref)}`;
  if (required.length === 0) return `${head})`;
  const fields = required.map(
    (name) => `${/^[A-Za-z_$][\w$]*$/.test(name) ? name : JSON.stringify(name)}: ${placeholder(name, properties[name])}`
  );
  return `${head}, { ${fields.join(", ")} })`;
}
function requiredForExample(schema) {
  const alternative = schema?.anyOf?.find(
    (option) => Array.isArray(option.required) && option.required.length > 0
  );
  return [...schema?.required || [], ...alternative?.required || []];
}
function schemaOptionalArgs(schema) {
  const required = new Set(requiredForExample(schema));
  return Object.entries(schema?.properties || {}).filter(([name]) => !required.has(name)).map(
    ([name, property]) => property.default === void 0 ? name : `${name} = ${JSON.stringify(property.default)}`
  ).join(", ");
}
function placeholder(name, schema) {
  if (schema.default !== void 0) return JSON.stringify(schema.default);
  if (schema.enum?.length) return JSON.stringify(schema.enum[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "integer":
    case "number":
      return String(schema.minimum ?? 1);
    case "boolean":
      return "true";
    case "array":
      return "[]";
    case "object":
      return "{}";
    default:
      return JSON.stringify(`<${name}>`);
  }
}
function schemaResultShape(schema) {
  if (!schema) return "any";
  const shape = objectOrArray(schema);
  if (shape?.type === "array") {
    const inner = shape.schema.items ? schemaResultShape(shape.schema.items) : "any";
    return `${inner}[]`;
  }
  if (shape?.type === "object") return fieldsShape(shape.schema);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  return type || "any";
}
function fieldsShape(schema) {
  return `{ ${Object.entries(schema.properties || {}).map(([name, property]) => {
    const shape = objectOrArray(property);
    if (shape?.type === "array") {
      const items = shape.schema.items && objectOrArray(shape.schema.items);
      return items?.type === "object" ? `${name}[]: ${fieldsShape(items.schema)}` : `${name}[]`;
    }
    if (shape?.type === "object")
      return `${name}: ${fieldsShape(shape.schema)}`;
    return name;
  }).join(", ")} }`;
}
function objectOrArray(schema) {
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes("array")) return { type: "array", schema };
  if (types.includes("object") && schema.properties)
    return { type: "object", schema };
  for (const branch of schema.anyOf || []) {
    const found = objectOrArray(branch);
    if (found) return found;
  }
  return void 0;
}
export {
  formatSchemaIssues,
  schemaCallExample,
  schemaCallShape,
  schemaOptionalArgs,
  schemaResultShape,
  validateJsonSchema
};
