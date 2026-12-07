require("dotenv").config({ quiet: true });
const express = require("express");
const crypto = require("node:crypto");
const { MongoClient } = require("mongodb");
const OpenAI = require("openai");
const { validateInput, retrieveContext, InputError } = require("./retrieve-context");
const { generateSql } = require("./generate-sql");

async function main() {
  for (const name of [
    "MONGODB_URI", "MONGODB_DB", "OPENAI_MODEL"
  ]) {
    if (!process.env[name]) throw new Error(`Missing ${name}.`);
  }
  const port = Number(process.env.PORT || "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Invalid PORT.");
  }
  const client = new MongoClient(process.env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000
  });
  let db;
  try {
    await client.connect();
    db = client.db(process.env.MONGODB_DB);
    await db.command({ ping: 1 });
  } catch (error) {
    try {
      await client.close();
    } catch {
      console.error("MongoDB startup cleanup failed.");
    }
    throw error;
  }

  const app = express();
  app.disable("x-powered-by");
  const windows = new Map();
  let inFlight = 0;

  app.use((req, res, next) => {
    req.requestId = crypto.randomUUID();
    res.setHeader("X-Request-ID", req.requestId);
    next();
  });

  app.get("/health", async (req, res) => {
    try {
      await db.command({ ping: 1 });
      res.json({ status: "ok" });
    } catch {
      console.error(JSON.stringify({
        request_id: req.requestId, stage: "health", error: "database_unavailable"
      }));
      res.status(503).json({ status: "unavailable" });
    }
  });

  app.use("/api/ask", async (req, res, next) => {
    try {
      const match = (req.get("Authorization") || "")
        .match(/^Bearer ([a-f0-9]{64})$/i);
      if (!match) return res.status(401).json({ error: "unauthorized" });

      const hash = crypto.createHash("sha256").update(match[1]).digest("hex");
      const account = await db.collection("api_clients")
        .findOne({ _id: hash, enabled: true });
      if (!account) return res.status(401).json({ error: "unauthorized" });
      if (!["sqlserver", "oracle"].includes(account.dialect)) {
        throw new Error("Invalid registered client dialect.");
      }

      const now = Date.now();
      for (const [key, value] of windows) {
        if (now >= value.until) windows.delete(key);
      }
      let window = windows.get(hash);
      if (!window) {
        window = { count: 0, until: now + 60000 };
        windows.set(hash, window);
      }
      if (window.count >= 10) {
        res.setHeader("Retry-After", Math.ceil((window.until - now) / 1000));
        return res.status(429).json({ error: "rate_limit", limit: "10 requests/minute" });
      }
      window.count++;
      req.account = account;
      next();
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/ask", express.json({ limit: "256kb" }), async (req, res, next) => {
    if (inFlight >= 4) {
      res.setHeader("Retry-After", "10");
      return res.status(503).json({ error: "busy" });
    }
    inFlight++;
    try {
      const input = validateInput(req.body);
      const providerKey = req.get("X-OpenAI-API-Key") || "";
      if (!/^sk-[A-Za-z0-9_-]{20,500}$/.test(providerKey)) {
        return res.status(400).json({
          request_id: req.requestId,
          error: "invalid_request",
          message: "A valid per-project OpenAI API key is required."
        });
      }
      const openai = new OpenAI({
        apiKey: providerKey,
        timeout: 90000,
        maxRetries: 1
      });
      const retrieved = await retrieveContext(db, openai, input);
      if (retrieved.decision === "out_of_scope") {
        return res.json({
          request_id: req.requestId,
          decision: "out_of_scope",
          sql: "",
          explanation:
            "I can only help generate and explain read-only SQL queries for AQM/ALM project data.",
          requires_review: false
        });
      }
      if (retrieved.decision !== "selected") {
        return res.json({
          request_id: req.requestId,
          decision: retrieved.decision,
          sql: "",
          explanation: retrieved.explanation,
          requires_review: true
        });
      }

      const result = await generateSql(
        openai, retrieved.context, input.history, req.account.dialect
      );
      res.json({
        request_id: req.requestId,
        ...result,
        retrieval: retrieved.diagnostics
      });
    } catch (error) {
      next(error);
    } finally {
      inFlight--;
    }
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const badInput = error instanceof InputError ||
      error.type === "entity.parse.failed" || error.type === "entity.too.large";
    console.error(JSON.stringify({
      request_id: req.requestId,
      error_name: error.name,
      upstream_status: Number.isInteger(error.status) ? error.status : null
    }));
    res.status(badInput ? 400 : 502).json({
      request_id: req.requestId,
      error: badInput ? "invalid_request" : "service_error",
      message: error instanceof InputError
        ? error.message
        : badInput
          ? "Invalid JSON or request body exceeds 256 KB."
          : "Request failed. Check server configuration, schema data, and provider access."
    });
  });

  const host = process.env.HOST || "127.0.0.1";
  const server = app.listen(port, host, () => {
    console.log(`AQM API listening at http://${host}:${port}`);
  });
  server.on("error", error => {
    console.error(`HTTP server failed (${error.code || error.name}).`);
    client.close().catch(() => {
      console.error("MongoDB cleanup failed.");
    });
    process.exitCode = 1;
  });
  let stopping = false;
  function shutdown() {
    if (stopping) return;
    stopping = true;
    server.close(async () => {
      try {
        await client.close();
      } catch {
        console.error("MongoDB shutdown failed.");
        process.exitCode = 1;
      }
    });
  }
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch(error => {
  console.error(`API startup failed (${error.name}). Check .env and MongoDB access.`);
  process.exitCode = 1;
});
