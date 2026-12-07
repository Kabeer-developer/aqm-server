async function findExactSchemaMatches(db, question) {
  const metadata = await db.collection("schema_metadata")
    .findOne({ _id: "schema-reference" });

  if (!Array.isArray(metadata?.table_names)) {
    throw new Error("Schema metadata is missing.");
  }

  const tables = await db.collection("schema_tables")
    .find({ _id: { $in: metadata.table_names } })
    .toArray();

  if (tables.length !== metadata.table_names.length) {
    throw new Error("Some schema tables are missing.");
  }

  const words = new Set(
    (question.match(/\b[A-Za-z][A-Za-z0-9_]*\b/g) || [])
      .map(word => word.toUpperCase())
  );

  const matches = [];

  for (const table of tables) {
    if (!Array.isArray(table.lines)) {
      throw new Error(`Invalid schema content: ${table.table_name}`);
    }

    const columns = new Set();

    for (const originalLine of table.lines) {
      // Also handle Markdown heading markers before table rows.
      const line = originalLine.replace(/^#+\s*(?=\|)/, "");

      if (!line.trimStart().startsWith("|")) continue;

      const firstCell = line.split("|")[1]
        ?.replace(/\\_/g, "_")
        .replace(/[`*]/g, "")
        .trim();

      // Grouped labels such as USER_01 through USER_24 are not
      // proof that every individual field exists.
      if (/^[A-Z][A-Z0-9_]*$/.test(firstCell || "")) {
        columns.add(firstCell);
      }
    }

    const matchedColumns = [...columns]
      .filter(column => words.has(column));

    const matchedTable = words.has(table.table_name.toUpperCase());

    if (matchedColumns.length || matchedTable) {
      matches.push({
        table_name: table.table_name,
        matched_columns: matchedColumns,
        matched_table_name: matchedTable,
        text: table.lines.join("\n")
      });
    }
  }

  return matches;
}

module.exports = { findExactSchemaMatches };