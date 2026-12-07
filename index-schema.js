require("dotenv").config({ quiet: true });

const crypto = require("node:crypto");
const { MongoClient } = require("mongodb");
const OpenAI = require("openai");
const { getEncoding } = require("js-tiktoken");

const MODEL = "text-embedding-3-small";
const DIMENSIONS = 1536;
const MAX_TOKENS = 1000;
const BATCH_SIZE = 16;

class IndexingError extends Error {}

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function validVector(vector) {
  return Array.isArray(vector) &&
    vector.length === DIMENSIONS &&
    vector.every(Number.isFinite);
}

async function main() {
  for (const name of [
    "MONGODB_URI",
    "MONGODB_DB",
    "OPENAI_API_KEY",
    "OPENAI_EMBEDDING_MODEL"
  ]) {
    if (!process.env[name]) {
      throw new IndexingError(`${name} is missing from .env.`);
    }
  }

  if (process.env.OPENAI_EMBEDDING_MODEL !== MODEL) {
    throw new IndexingError(`This script requires ${MODEL}.`);
  }

  const tokenizer = getEncoding("cl100k_base");
  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000
  });
  const openai = new OpenAI({
    apiKey: process.env.OPENAI_API_KEY
  });

  try {
    await client.connect();
    const db = client.db(process.env.MONGODB_DB);

    const source = await db.collection("schema_metadata")
      .findOne({ _id: "schema-reference" });

    if (!Array.isArray(source?.table_names) ||
        source.table_names.length === 0) {
      throw new IndexingError("Import the schema before indexing.");
    }

    const tables = await db.collection("schema_tables")
      .find({ _id: { $in: source.table_names } })
      .sort({ _id: 1 })
      .toArray();

    if (tables.length !== source.table_names.length) {
      throw new IndexingError("Some imported tables are missing.");
    }

    for (const table of tables) {
      if (table._id !== table.table_name ||
          !Array.isArray(table.lines) ||
          !table.lines.every(line => typeof line === "string")) {
        throw new IndexingError(`Invalid schema table: ${table._id}`);
      }
    }

    const generation = hash(JSON.stringify({
      model: MODEL,
      dimensions: DIMENSIONS,
      chunking_version: 1,
      max_tokens: MAX_TOKENS,
      tables: tables.map(table => [table._id, table.lines])
    }));

    const chunks = [];

    for (const table of tables) {
      const prefix = `AQM table: ${table.table_name}\n`;
      let start = 0;
      let lines = [];

      function emit() {
        if (!lines.length) return;

        const text = prefix + lines.join("\n");
        chunks.push({
          _id: `${generation}:${table._id}:${start}`,
          generation,
          table_name: table.table_name,
          start_line: start,
          end_line_exclusive: start + lines.length,
          text,
          token_count: tokenizer.encode(text).length,
          model: MODEL,
          dimensions: DIMENSIONS
        });
      }

      for (let i = 0; i < table.lines.length; i++) {
        const line = table.lines[i];
        const candidate = prefix + [...lines, line].join("\n");

        if (tokenizer.encode(candidate).length > MAX_TOKENS) {
          emit();
          start = i;
          lines = [];

          if (tokenizer.encode(prefix + line).length > MAX_TOKENS) {
            throw new IndexingError(
              `${table._id}, line ${i + 1} exceeds the chunk limit.`
            );
          }
        }

        lines.push(line);
      }

      emit();
    }

    if (!chunks.length) {
      throw new IndexingError("No schema chunks were generated.");
    }

    const collection = db.collection("schema_chunks");
    const existing = await collection
      .find({ generation }, { projection: { embedding: 1 } })
      .toArray();

    const completed = new Set(
      existing
        .filter(item => validVector(item.embedding))
        .map(item => item._id)
    );

    const pending = chunks.filter(chunk => !completed.has(chunk._id));

    console.log(
      `${chunks.length} chunks; ${pending.length} need embeddings.`
    );

    for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
      const batch = pending.slice(offset, offset + BATCH_SIZE);

      const response = await openai.embeddings.create({
        model: MODEL,
        dimensions: DIMENSIONS,
        input: batch.map(chunk => chunk.text),
        encoding_format: "float"
      });

      const vectors = new Map();

      for (const item of response.data) {
        if (!Number.isInteger(item.index) ||
            item.index < 0 ||
            item.index >= batch.length ||
            vectors.has(item.index) ||
            !validVector(item.embedding)) {
          throw new IndexingError("Invalid embedding response.");
        }

        vectors.set(item.index, item.embedding);
      }

      if (vectors.size !== batch.length) {
        throw new IndexingError("Embedding response is incomplete.");
      }

      await collection.bulkWrite(
        batch.map((chunk, index) => ({
          replaceOne: {
            filter: { _id: chunk._id },
            replacement: {
              ...chunk,
              embedding: vectors.get(index),
              indexed_at: new Date()
            },
            upsert: true
          }
        })),
        { ordered: true }
      );

      console.log(
        `Embedded ${Math.min(offset + BATCH_SIZE, pending.length)}` +
        ` / ${pending.length} pending chunks.`
      );
    }

    const stored = await collection
      .find({ generation }, { projection: { embedding: 1 } })
      .toArray();

    const verified = new Set(
      stored
        .filter(item => validVector(item.embedding))
        .map(item => item._id)
    );

    if (chunks.some(chunk => !verified.has(chunk._id))) {
      throw new IndexingError("Stored embedding verification failed.");
    }

    // Activate this generation only after every chunk is stored.
    await db.collection("schema_metadata").replaceOne(
      { _id: "embedding-index" },
      {
        _id: "embedding-index",
        generation,
        model: MODEL,
        dimensions: DIMENSIONS,
        chunk_count: chunks.length,
        source_imported_at: source.imported_at,
        indexed_at: new Date()
      },
      { upsert: true }
    );

    console.log(
      `Schema indexing complete: ${chunks.length} verified chunks.`
    );
  } finally {
    await client.close();
  }
}

main().catch(error => {
  if (error instanceof IndexingError) {
    console.error(error.message);
  } else {
    console.error(
      `Indexing failed (${error.name}; HTTP status: ${error.status ?? "n/a"}).`
    );
    console.error(
      "Check MongoDB access and OpenAI credentials, quota, and connectivity."
    );
  }

  process.exitCode = 1;
});