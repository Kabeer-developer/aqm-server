require("dotenv").config({ quiet: true });

const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const { MongoClient } = require("mongodb");

class ImportError extends Error {}

async function main() {
  if (!process.env.MONGODB_URI || !process.env.MONGODB_DB) {
    throw new ImportError("MongoDB settings are missing from .env.");
  }

  const input = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "data", "schema-relationships.json"),
      "utf8"
    ).replace(/^\uFEFF/, "")
  );

  if (
    input.metadata?.version !== 1 ||
    !Array.isArray(input.relationships) ||
    input.relationships.length === 0
  ) {
    throw new ImportError("Invalid relationship evidence file.");
  }

  const ids = new Set();

  for (const relationship of input.relationships) {
    if (
      typeof relationship._id !== "string" ||
      !relationship._id ||
      ids.has(relationship._id) ||
      typeof relationship.from !== "string" ||
      typeof relationship.to !== "string" ||
      !relationship.evidence ||
      relationship.project_verified !== false
    ) {
      throw new ImportError(
        "Invalid, duplicate, or incorrectly verified relationship."
      );
    }

    ids.add(relationship._id);
  }

  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000
  });

  try {
    await client.connect();
    const db = client.db(process.env.MONGODB_DB);
    const collection = db.collection("schema_relationships");

    await collection.bulkWrite(
      input.relationships.map(relationship => ({
        replaceOne: {
          filter: { _id: relationship._id },
          replacement: relationship,
          upsert: true
        }
      })),
      { ordered: true }
    );

    const stored = await collection
      .find({ _id: { $in: [...ids] } })
      .toArray();

    const byId = new Map(
      stored.map(relationship => [relationship._id, relationship])
    );

    for (const relationship of input.relationships) {
      if (!isDeepStrictEqual(
        byId.get(relationship._id),
        relationship
      )) {
        throw new ImportError(
          "Stored relationship evidence failed verification."
        );
      }
    }

    await db.collection("schema_metadata").replaceOne(
      { _id: "relationship-evidence" },
      {
        _id: "relationship-evidence",
        metadata: input.metadata,
        relationship_ids: [...ids],
        diagrams: input.diagrams,
        source_conflicts: input.source_conflicts,
        imported_at: new Date()
      },
      { upsert: true }
    );

    console.log(
      `Imported and verified storage of ${ids.size} relationship observations.`
    );
    console.log("Live-project JOIN verification is still required.");
  } finally {
    await client.close();
  }
}

main().catch(error => {
  if (error instanceof ImportError) {
    console.error(error.message);
  } else {
    console.error(`Relationship import failed (${error.name}).`);
    console.error("Check the JSON file and MongoDB access.");
  }

  process.exitCode = 1;
});