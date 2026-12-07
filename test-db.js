require("dotenv").config({ quiet: true });
const { MongoClient } = require("mongodb");

async function main() {
  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is missing from .env.");
  }

  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000
  });

  try {
    await client.connect();
    await client.db(process.env.MONGODB_DB).command({ ping: 1 });
    console.log("MongoDB connection successful.");
  } finally {
    await client.close();
  }
}

main().catch(() => {
  console.error(
    "Connection failed. Check .env credentials, Atlas Network Access, and network connectivity."
  );
  process.exitCode = 1;
});