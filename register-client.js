require("dotenv").config({ quiet: true });
const crypto = require("node:crypto");
const { MongoClient } = require("mongodb");

async function main() {
  for (const name of [
    "MONGODB_URI", "MONGODB_DB", "CLIENT_ID",
    "WORKFLOW_API_KEY", "SQL_DIALECT"
  ]) {
    if (!process.env[name]) throw new Error(`Missing ${name}.`);
  }
  if (!/^[a-f0-9]{64}$/i.test(process.env.WORKFLOW_API_KEY)) {
    throw new Error("WORKFLOW_API_KEY must be a random 64-character hex key.");
  }
  if (!["sqlserver", "oracle"].includes(process.env.SQL_DIALECT)) {
    throw new Error("SQL_DIALECT must be sqlserver or oracle.");
  }
  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000
  });
  try {
    await client.connect();
    const keyHash = crypto.createHash("sha256")
      .update(process.env.WORKFLOW_API_KEY).digest("hex");
    await client.db(process.env.MONGODB_DB).collection("api_clients")
      .updateOne(
        { _id: keyHash },
        {
          $set: {
            client_id: process.env.CLIENT_ID,
            dialect: process.env.SQL_DIALECT,
            enabled: true,
            updated_at: new Date()
          }
        },
        { upsert: true }
      );
    console.log("Client registered. Its raw access key was not stored in MongoDB.");
  } finally {
    await client.close();
  }
}

main().catch(error => {
  console.error(`Client registration failed (${error.name}).`);
  console.error("Check required .env settings and MongoDB access.");
  process.exitCode = 1;
});
