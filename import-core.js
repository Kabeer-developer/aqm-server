require("dotenv").config({ quiet: true });

const fs = require("node:fs");
const path = require("node:path");
const { MongoClient } = require("mongodb");

async function main() {
  if (!process.env.MONGODB_URI || !process.env.MONGODB_DB) {
    throw new Error("MONGODB_URI or MONGODB_DB is missing.");
  }

  const rules = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "data", "core-rules.json"),
      "utf8"
    ).replace(/^\uFEFF/, "")
  );

  if (
    rules.metadata?.version !== 2 ||
    !Array.isArray(rules.rules) ||
    rules.rules.length === 0 ||
    !Array.isArray(rules.relationship_rules)
  ) {
    throw new Error(
      "Use the updated structured AQM-core-rules.json, not the old lines-format file."
    );
  }

  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000
  });

  try {
    await client.connect();

    const collection = client
      .db(process.env.MONGODB_DB)
      .collection("core_rules");

    await collection.replaceOne(
      { _id: "active" },
      {
        _id: "active",
        knowledge: rules,
        imported_at: new Date()
      },
      { upsert: true }
    );

    const stored = await collection.findOne({ _id: "active" });

    if (
      JSON.stringify(stored?.knowledge) !== JSON.stringify(rules)
    ) {
      throw new Error("Stored core rules do not match the input.");
    }

    console.log("Full core rules imported and verified.");
  } finally {
    await client.close();
  }
}

main().catch(error => {
  if (error.name === "MongoServerError" ||
      error.name === "MongoServerSelectionError") {
    console.error(
      `Database import failed (${error.name}). Check Atlas access and permissions.`
    );
  } else {
    console.error(error.message);
  }

  process.exitCode = 1;
});