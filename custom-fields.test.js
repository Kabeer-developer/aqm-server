const assert = require("node:assert/strict");
const { test } = require("node:test");
const { validateInput, InputError } = require("./retrieve-context");
const { selectSchemaColumns } = require("./select-columns");

const field = {
  table_name: "BUG",
  column_name: "BG_USER_01",
  label: "Customer impact"
};

test("accepts a live custom-field catalog as request-only metadata", () => {
  const input = validateInput({
    question: "Find bugs by customer impact",
    history: [],
    custom_fields_status: "available",
    custom_fields: [field]
  });
  assert.deepEqual(input.customFields, [field]);
  assert.equal(input.customFieldsStatus, "available");
});

test("rejects a failed live catalog that includes fields", () => {
  assert.throws(() => validateInput({
    question: "Find bugs",
    history: [],
    custom_fields_status: "unavailable",
    custom_fields: [field]
  }), InputError);
});

test("rejects duplicate or malformed custom-field identifiers", () => {
  assert.throws(() => validateInput({
    question: "Find bugs",
    history: [],
    custom_fields_status: "available",
    custom_fields: [field, field]
  }), /Duplicate custom field/);

  assert.throws(() => validateInput({
    question: "Find bugs",
    history: [],
    custom_fields_status: "available",
    custom_fields: [{ ...field, column_name: "BG_USER_01; DROP TABLE BUG" }]
  }), /Invalid custom-field metadata/);
});

test("includes live custom columns in the selectable schema and output", async () => {
  const context = {
    question: "Find bugs by customer impact",
    core_rules: { metadata: { version: 2 } },
    schema: {
      relationships: [],
      unresolved_relationships: [],
      custom_fields_status: "available",
      custom_fields: [field]
    }
  };
  const structuredTables = [{
    table_name: "BUG",
    columns: {
      BG_BUG_ID: { description: "Bug identifier" },
      BG_USER_01: {
        description: field.label,
        client_custom_label: field.label,
        provenance: "confirmed by this client's live SYSTEM_FIELD metadata"
      }
    }
  }];
  const openai = {
    chat: {
      completions: {
        create: async request => {
          const schema = request.response_format.json_schema.schema;
          assert.ok(schema.properties.columns.items.enum.includes("BUG.BG_USER_01"));
          const payload = JSON.parse(request.messages[1].content);
          assert.equal(payload.custom_fields_status, "available");
          return {
            choices: [{
              finish_reason: "stop",
              message: {
                content: JSON.stringify({
                  decision: "selected",
                  columns: ["BUG.BG_USER_01"],
                  explanation: "The live client field matches the requested label."
                })
              }
            }]
          };
        }
      }
    }
  };

  const result = await selectSchemaColumns(openai, context, structuredTables);
  assert.equal(result.decision, "selected");
  assert.deepEqual(Object.keys(result.context.schema.tables[0].columns), [
    "BG_USER_01"
  ]);
});
