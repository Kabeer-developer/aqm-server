const { getEncoding } = require("js-tiktoken");
const { findExactSchemaMatches } = require("./exact-schema");
const { selectSchemaTables } = require("./select-schema");
const { buildContext } = require("./build-context");
const { parseSchemaTable } = require("./parse-schema");
const { selectSchemaColumns } = require("./select-columns");

class InputError extends Error {
  constructor(message) {
    super(message);
    this.name = "InputError";
  }
}

function validateInput(body) {
  if (!body || typeof body.question !== "string" || !body.question.trim()) {
    throw new InputError("A nonempty question is required.");
  }
  if (Object.keys(body).some(key => ![
    "question", "history", "custom_fields", "custom_fields_status"
  ].includes(key))) {
    throw new InputError("Unsupported request field.");
  }
  const history = body.history === undefined ? [] : body.history;
  if (!Array.isArray(history) || history.length > 20 ||
      history.some(turn => !turn ||
        !["user", "assistant"].includes(turn.role) ||
        typeof turn.content !== "string" || !turn.content.trim())) {
    throw new InputError("history must contain at most 20 user/assistant messages.");
  }
  const customFields = body.custom_fields;
  const customFieldsStatus = body.custom_fields_status;
  if (!Array.isArray(customFields) || customFields.length > 3000 ||
      !["available", "unavailable"].includes(customFieldsStatus)) {
    throw new InputError(
      "custom_fields and custom_fields_status are required."
    );
  }
  const seenFields = new Set();
  for (const field of customFields) {
    if (!field ||
        typeof field.table_name !== "string" ||
        !/^[A-Z][A-Z0-9_]{0,127}$/.test(field.table_name) ||
        typeof field.column_name !== "string" ||
        !/^[A-Z][A-Z0-9_]{0,127}$/.test(field.column_name) ||
        typeof field.label !== "string" ||
        field.label.length > 1000) {
      throw new InputError("Invalid custom-field metadata.");
    }
    const key = `${field.table_name}.${field.column_name}`;
    if (seenFields.has(key)) {
      throw new InputError(`Duplicate custom field: ${key}`);
    }
    seenFields.add(key);
  }
  if (customFieldsStatus === "unavailable" && customFields.length) {
    throw new InputError(
      "Custom fields must be empty when their live status is unavailable."
    );
  }
  const question = body.question.trim();
  const retrievalQuestion = history.length
    ? JSON.stringify({ conversation_history: history, current_question: question })
    : question;
  const customFieldBytes = Buffer.byteLength(JSON.stringify(customFields), "utf8");
  if (customFieldBytes > 196608) {
    throw new InputError("Custom-field metadata exceeds the 192 KB limit.");
  }
  if (getEncoding("cl100k_base").encode(retrievalQuestion).length > 8000) {
    throw new InputError("Question and history exceed the retrieval token limit.");
  }
  return {
    question,
    history,
    retrievalQuestion,
    customFields,
    customFieldsStatus
  };
}

async function retrieveContext(db, openai, input) {
  const active = await db.collection("schema_metadata")
    .findOne({ _id: "embedding-index" });
  const source = await db.collection("schema_metadata")
    .findOne({ _id: "schema-reference" });
  if (!active?.generation || active.model !== "text-embedding-3-small" ||
      active.dimensions !== 1536 || !source?.imported_at ||
      String(source.imported_at) !== String(active.source_imported_at)) {
    throw new Error("The embedding index is missing, incompatible, or stale.");
  }

  const response = await openai.embeddings.create({
    model: active.model,
    dimensions: active.dimensions,
    input: input.retrievalQuestion,
    encoding_format: "float"
  });
  const vector = response.data?.[0]?.embedding;
  if (!Array.isArray(vector) || vector.length !== active.dimensions ||
      !vector.every(Number.isFinite)) {
    throw new Error("Invalid question embedding.");
  }

  const semantic = await db.collection("schema_chunks").aggregate([
    {
      $vectorSearch: {
        index: "schema_vector",
        path: "embedding",
        queryVector: vector,
        filter: { generation: active.generation },
        numCandidates: 160,
        limit: 8
      }
    },
    {
      $project: {
        _id: 0,
        table_name: 1,
        text: 1,
        score: { $meta: "vectorSearchScore" }
      }
    }
  ]).toArray();
  const exact = await findExactSchemaMatches(db, input.retrievalQuestion);
  const combined = new Map();
  for (const result of semantic) {
    const old = combined.get(result.table_name);
    if (!old || result.score > old.score) {
      combined.set(result.table_name, {
        ...result,
        matched_columns: [],
        matched_table_name: false
      });
    }
  }
  for (const match of exact) {
    combined.set(match.table_name, {
      ...match,
      score: combined.get(match.table_name)?.score ?? null
    });
  }

  const meaningfulWords = new Set(
    input.retrievalQuestion.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) || []
  );
  const ignoredWords = new Set([
    "the", "and", "for", "with", "that", "this", "from",
    "show", "find", "list", "give", "what", "which", "where"
  ]);
  for (const field of input.customFields) {
    const labelWords = [
      ...new Set(
        `${field.column_name.replace(/_/g, " ")} ${field.label}`
          .toLowerCase()
          .match(/[a-z][a-z0-9_]{2,}/g) || []
      )
    ].filter(word => !ignoredWords.has(word));
    if (!labelWords.length) continue;
    const overlap = labelWords.filter(word => meaningfulWords.has(word)).length;
    const threshold = labelWords.length === 1
      ? 1
      : Math.max(2, Math.ceil(labelWords.length * 0.6));
    if (overlap < threshold || combined.has(field.table_name)) continue;
    const table = await db.collection("schema_tables")
      .findOne({ _id: field.table_name });
    if (!table || !Array.isArray(table.lines)) continue;
    combined.set(field.table_name, {
      table_name: field.table_name,
      text: table.lines.join("\n"),
      score: null,
      matched_columns: [field.column_name],
      matched_table_name: false,
      matched_custom_fields: input.customFields.filter(
        item => item.table_name === field.table_name
      )
    });
  }
  const ranked = [...combined.values()].sort((a, b) =>
    b.matched_columns.length - a.matched_columns.length ||
    Number(b.matched_table_name) - Number(a.matched_table_name) ||
    (b.score ?? -1) - (a.score ?? -1)
  );
  if (!ranked.length) {
    return {
      decision: "needs_more_schema",
      explanation: "No schema candidates were found; check data and index readiness."
    };
  }

  const selection = await selectSchemaTables(
    db,
    openai,
    input.retrievalQuestion,
    ranked,
    input.customFields,
    input.customFieldsStatus
  );
  if (selection.decision !== "selected") return selection;

  const context = await buildContext(db, input.retrievalQuestion, selection);
  const tables = context.schema.tables.map(parseSchemaTable);
  const selectedTableNames = new Set(tables.map(table => table.table_name));
  for (const field of input.customFields) {
    if (!selectedTableNames.has(field.table_name)) continue;
    const table = tables.find(item => item.table_name === field.table_name);
    if (Object.hasOwn(table.columns, field.column_name)) {
      table.columns[field.column_name].client_custom_label = field.label;
      table.columns[field.column_name].provenance =
        "confirmed by this client's live SYSTEM_FIELD metadata";
    } else {
      table.columns[field.column_name] = {
        reference_type: null,
        description: field.label,
        client_custom_label: field.label,
        provenance:
          "confirmed by this client's live SYSTEM_FIELD metadata; type not supplied"
      };
    }
  }
  context.schema.custom_fields = input.customFields;
  context.schema.custom_fields_status = input.customFieldsStatus;
  const columns = await selectSchemaColumns(openai, context, tables);
  if (columns.decision !== "selected") return columns;

  columns.context.question = input.question;
  const diagnostics = {
    candidate_tables: ranked.map(table => table.table_name),
    selected_columns: Object.fromEntries(
      columns.context.schema.tables.map(table => [
        table.table_name, Object.keys(table.columns)
      ])
    ),
    relationship_observations: columns.context.schema.relationships.length,
    context_tokens: getEncoding("o200k_base")
      .encode(JSON.stringify(columns.context)).length
  };
  return { decision: "selected", context: columns.context, diagnostics };
}

module.exports = { validateInput, retrieveContext, InputError };
