require("dotenv").config({ quiet: true });

async function main() {
  if (!process.env.WORKFLOW_API_KEY || !process.env.OPENAI_API_KEY) {
    throw new Error("WORKFLOW_API_KEY or OPENAI_API_KEY is missing.");
  }
  const question = process.argv.slice(2).join(" ").trim() ||
    "Show failed test runs with their test names";
  const response = await fetch(
    `http://127.0.0.1:${process.env.PORT || "3000"}/api/ask`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.WORKFLOW_API_KEY}`,
        "X-OpenAI-API-Key": process.env.OPENAI_API_KEY
      },
      body: JSON.stringify({
        question,
        history: [],
        custom_fields: [],
        custom_fields_status: "available"
      }),
      signal: AbortSignal.timeout(300000)
    }
  );
  const result = await response.json();
  console.log(JSON.stringify(result, null, 2));
  if (!response.ok) process.exitCode = 1;
}

main().catch(error => {
  console.error(`API check failed (${error.name}). Check that api.js is running.`);
  process.exitCode = 1;
});
