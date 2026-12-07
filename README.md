# AQM retrieval API

This API uses shared schema/core-rule data from MongoDB and accepts each
client's OpenAI API key and live AQM custom-field catalog per request. It does
not save either value to MongoDB or log request headers.

## Deploy

Deploy the contents of this folder as the service root. Use Node.js 20 or
newer and run `npm start`. Configure these server environment variables:

- `MONGODB_URI`
- `MONGODB_DB`
- `OPENAI_MODEL` (for example `gpt-4.1-mini`)
- `HOST=0.0.0.0` and the platform-provided `PORT`

The server does **not** need `OPENAI_API_KEY`. Keep the registered workflow
access-key hash in the `api_clients` collection as before. Each request must
provide both `Authorization: Bearer <workflow access key>` and
`X-OpenAI-API-Key: <client's OpenAI key>`.

The API body must include `question`, `history`, `custom_fields_status`
(`available` or `unavailable`), and `custom_fields`. Each catalog item is
`{ "table_name": "...", "column_name": "...", "label": "..." }`. A live query
failure must send `custom_fields_status: "unavailable"` and an empty catalog;
an empty catalog with status `available` means the live query succeeded but
found no custom fields.

## Local API test

Install dependencies with `npm install`. Copy `.env.example` to `.env`, add
the MongoDB settings, and set `WORKFLOW_API_KEY` and `OPENAI_API_KEY` for the
local `test-api.js` client only. Start the server in one terminal and run
`npm run test:api -- "your AQM SQL question"` in another.

Never commit `.env` or paste credentials into chat. A key placed directly in a
readable VBScript workflow can be viewed by people who can inspect that
workflow; use protected workflow configuration if the client supports it.
The API returns SQL drafts for review and does not execute them or validate
them against a client's live project.
