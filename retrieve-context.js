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
  if (Object.keys(body).some(key => !["question", "history"].includes(key))) {
    throw new InputError("Only question and history are supported in this API version.");
  }
  const history = body.history === undefined ? [] : body.history;
  if (!Array.isArray(history) || history.length > 20 ||
      history.some(turn => !turn ||
        !["user", "assistant"].includes(turn.role) ||
        typeof turn.content !== "string" || !turn.content.trim())) {
    throw new InputError("history must contain at most 20 user/assistant messages.");
  }
  const question = body.question.trim();
  const retrievalQuestion = history.length
    ? JSON.stringify({ conversation_history: history, current_question: question })
    : question;
  if (getEncoding("cl100k_base").encode(retrievalQuestion).length > 8000) {
    throw new InputError("Question and history exceed the retrieval token limit.");
  }
  return { question, history, retrievalQuestion };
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
    db, openai, input.retrievalQuestion, ranked
  );
  if (selection.decision !== "selected") return selection;

  const context = await buildContext(db, input.retrievalQuestion, selection);
  const tables = context.schema.tables.map(parseSchemaTable);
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
