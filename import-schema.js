require("dotenv").config({ quiet: true });

const fs = require("node:fs");
const path = require("node:path");
const { MongoClient } = require("mongodb");

async function main() {
  if (!process.env.MONGODB_URI || !process.env.MONGODB_DB) {
    throw new Error("MONGODB_URI or MONGODB_DB is missing.");
  }

  const input = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "data", "schema-reference.json"),
      "utf8"
    ).replace(/^\uFEFF/, "")
  );

  if (
    !Array.isArray(input.lines) ||
    !input.lines.every(line => typeof line === "string")
  ) {
    throw new Error("Expected a schema JSON containing a lines array.");
  }

  const tables = [];
  const preamble = [];
  const names = new Set();
  let current = null;

  for (const line of input.lines) {
    const heading = line.match(/^# td\.([A-Z0-9_]+) Table$/);

    if (heading) {
      const name = heading[1];

      if (names.has(name)) {
        throw new Error(`Duplicate table: ${name}`);
      }

      names.add(name);
      current = {
        _id: name,
        table_name: name,
        lines: []
      };
      tables.push(current);
    }

    if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }

  if (!tables.length) {
    throw new Error("No table sections found. Nothing was imported.");
  }

  const importedAt = new Date();

  for (const table of tables) {
    // Preserve every line; search text is derived, not a replacement.
    table.search_text = table.lines.join("\n");
    table.source = input.source;
    table.verification = input.verification;
    table.imported_at = importedAt;
  }

  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000
  });

  try {
    await client.connect();
    const db = client.db(process.env.MONGODB_DB);

    await db.collection("schema_tables").bulkWrite(
      tables.map(table => ({
        replaceOne: {
          filter: { _id: table._id },
          replacement: table,
          upsert: true
        }
      })),
      { ordered: true }
    );

    const stored = await db.collection("schema_tables")
      .find(
        { _id: { $in: tables.map(table => table._id) } },
        { projection: { lines: 1 } }
      )
      .toArray();

    const byId = new Map(stored.map(table => [table._id, table]));

    for (const table of tables) {
      if (
        JSON.stringify(byId.get(table._id)?.lines) !==
        JSON.stringify(table.lines)
      ) {
        throw new Error(`Import verification failed: ${table._id}`);
      }
    }

    await db.collection("schema_metadata").replaceOne(
      { _id: "schema-reference" },
      {
        _id: "schema-reference",
        source: input.source,
        verification: input.verification,
        preamble,
        table_names: tables.map(table => table._id),
        imported_at: importedAt
      },
      { upsert: true }
    );

    console.log(`Imported and verified ${tables.length} tables.`);
  } finally {
    await client.close();
  }
}

main().catch(error => {
  // Do not print connection strings or credentials.
  console.error(`Schema import failed (${error.name}).`);
  console.error("Check the JSON format, Atlas access, and database permissions.");
  process.exitCode = 1;
});