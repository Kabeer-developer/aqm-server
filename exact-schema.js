async function findExactSchemaMatches(db, question) {
  const metadata = await db.collection("schema_metadata")
    .findOne({ _id: "schema-reference" });
  if (!Array.isArray(metadata?.table_names) || !metadata.table_names.length) {
    throw new Error("Schema metadata is missing.");
  }
  const tables = await db.collection("schema_tables")
    .find({ _id: { $in: metadata.table_names } })
    .toArray();
  if (tables.length !== metadata.table_names.length) {
    throw new Error("Some schema table documents are missing.");
  }

  const words = new Set(
    (question.match(/\b[A-Za-z][A-Za-z0-9_]*\b/g) || [])
      .map(word => word.toUpperCase())
  );
  const matches = [];

  for (const table of tables) {
    if (!Array.isArray(table.lines) ||
        !table.lines.every(line => typeof line === "string")) {
      throw new Error(`Invalid schema table: ${table.table_name}`);
    }
    const columns = new Set();
    for (const originalLine of table.lines) {
      const line = originalLine.replace(/^#+\s*(?=\|)/, "");
      if (!line.trimStart().startsWith("|")) continue;
      const name = line.split("|")[1]
        ?.replace(/\\_/g, "_")
        .replace(/[`*]/g, "")
        .trim();
      if (/^[A-Z][A-Z0-9_]*$/.test(name || "")) columns.add(name);
    }
    const matchedColumns = [...columns].filter(column => words.has(column));
    const matchedTableName = words.has(table.table_name.toUpperCase());
    if (matchedColumns.length || matchedTableName) {
      matches.push({
        table_name: table.table_name,
        matched_columns: matchedColumns,
        matched_table_name: matchedTableName,
        text: table.lines.join("\n")
      });
    }
  }
  return matches;
}

module.exports = { findExactSchemaMatches };
