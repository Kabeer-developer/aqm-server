require("dotenv").config({ quiet: true });

const { findExactSchemaMatches } = require("./exact-schema");
const { selectSchemaTables } = require("./select-schema");
const { buildContext } = require("./build-context");
const { parseSchemaTable } = require("./parse-schema");
const { selectSchemaColumns } = require("./select-columns");
const { MongoClient } = require("mongodb");
const OpenAI = require("openai");
const { getEncoding } = require("js-tiktoken");

class SearchError extends Error {}

async function main() {
  const question = process.argv.slice(2).join(" ").trim();

  if (!question) {
    throw new SearchError("Provide a question after the script name.");
  }

  for (const name of [
    "MONGODB_URI",
    "MONGODB_DB",
    "OPENAI_API_KEY"
  ]) {
    if (!process.env[name]) {
      throw new SearchError(`${name} is missing from .env.`);
    }
  }

  if (getEncoding("cl100k_base").encode(question).length > 8000) {
    throw new SearchError("The question exceeds the embedding token limit.");
  }

  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000
  });

  try {
    await client.connect();
    const db = client.db(process.env.MONGODB_DB);

    const active = await db.collection("schema_metadata")
      .findOne({ _id: "embedding-index" });

    if (
      !active?.generation ||
      active.model !== "text-embedding-3-small" ||
      active.dimensions !== 1536
    ) {
      throw new SearchError(
        "A compatible active embedding index is missing."
      );
    }

    const source = await db.collection("schema_metadata")
      .findOne({ _id: "schema-reference" });

    if (
      !source?.imported_at ||
      String(source.imported_at) !== String(active.source_imported_at)
    ) {
      throw new SearchError(
        "The schema changed after indexing. Rerun index-schema.js."
      );
    }

    const openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY
    });

    const response = await openai.embeddings.create({
      model: active.model,
      dimensions: active.dimensions,
      input: question,
      encoding_format: "float"
    });

    const vector = response.data?.[0]?.embedding;

    if (
      !Array.isArray(vector) ||
      vector.length !== active.dimensions ||
      !vector.every(Number.isFinite)
    ) {
      throw new SearchError("OpenAI returned an invalid embedding.");
    }

    const results = await db.collection("schema_chunks").aggregate([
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
          start_line: 1,
          text: 1,
          score: { $meta: "vectorSearchScore" }
        }
      }
    ]).toArray();

    const exactMatches = await findExactSchemaMatches(db, question);
    const combined = new Map();

    for (const result of results) {
      const previous = combined.get(result.table_name);

      if (!previous || result.score > previous.score) {
        combined.set(result.table_name, {
          ...result,
          matched_columns: [],
          matched_table_name: false
        });
      }
    }

    for (const exact of exactMatches) {
      const semantic = combined.get(exact.table_name);

      combined.set(exact.table_name, {
        ...exact,
        score: semantic?.score ?? null
      });
    }

    const ranked = [...combined.values()].sort((a, b) =>
      b.matched_columns.length - a.matched_columns.length ||
      Number(b.matched_table_name) - Number(a.matched_table_name) ||
      (b.score ?? -1) - (a.score ?? -1) ||
      a.table_name.localeCompare(b.table_name)
    );

    if (!ranked.length) {
      throw new SearchError(
        "No candidates found. Check the schema data and vector index."
      );
    }

    console.log(`Question: ${question}\n`);

    for (const result of ranked) {
      const similarity = result.score === null
        ? "not in semantic results"
        : result.score.toFixed(4);

      console.log(
        `${result.table_name} | similarity: ${similarity}`
      );

      if (result.matched_columns.length) {
        console.log(
          `Exact columns: ${result.matched_columns.join(", ")}`
        );
      }

      if (result.matched_table_name) {
        console.log("Exact table-name match.");
      }

      console.log(result.text.slice(0, 350));
      console.log("---");
    }

    console.log(
      "Candidate tables only; excerpts are shortened for display."
    );

    const selection = await selectSchemaTables(
      db,
      openai,
      question,
      ranked
    );

    console.log("\nSCHEMA SELECTION:");
    console.log(JSON.stringify(selection, null, 2));
    if (selection.decision === "selected") {
      const context = await buildContext(db, question, selection);
      const structuredTables = context.schema.tables.map(parseSchemaTable);
      console.log("\nCONTEXT SUMMARY:");
      console.log(JSON.stringify({
        full_core_rules_included: true,
                schema_tables: context.schema.tables.map(
          table => table.table_name
        ),
        available_columns: Object.fromEntries(
          structuredTables.map(table => [
            table.table_name,
            Object.keys(table.columns).length
          ])
        ),
        relationship_observations: context.schema.relationships.length,
        context_tokens: getEncoding("o200k_base")
          .encode(JSON.stringify(context)).length
      }, null, 2));
      const columnSelection = await selectSchemaColumns(
        openai,
        context,
        structuredTables
      );

      console.log("\nCOLUMN SELECTION:");
      console.log(JSON.stringify({
        decision: columnSelection.decision,
        columns: columnSelection.columns,
        explanation: columnSelection.explanation
      }, null, 2));

      if (columnSelection.decision === "selected") {
        const finalContext = columnSelection.context;

        console.log("\nFINAL CONTEXT SUMMARY:");
        console.log(JSON.stringify({
          full_core_rules_included: true,
          selected_columns: Object.fromEntries(
            finalContext.schema.tables.map(table => [
              table.table_name,
              Object.keys(table.columns)
            ])
          ),
          context_tokens: getEncoding("o200k_base")
            .encode(JSON.stringify(finalContext)).length
        }, null, 2));
      } else {
        console.log("SQL generation must wait for the missing information.");
      }
    } else {
      console.log(
        `Context not built: ${selection.explanation}`
      );
    }
  } finally {
    await client.close();
  }
}

main().catch(error => {
  if (error instanceof SearchError) {
    console.error(error.message);
  } else {
    console.error(
      `Search failed (${error.name}; HTTP status: ${error.status ?? "n/a"}).`
    );
    console.error(
      "Check Atlas index readiness, connectivity, and OpenAI access."
    );
  }

  process.exitCode = 1;
});