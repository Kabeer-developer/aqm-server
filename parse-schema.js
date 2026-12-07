function parseSchemaTable(table) {
  if (
    typeof table.table_name !== "string" ||
    !Array.isArray(table.schema_lines) ||
    !table.schema_lines.every(line => typeof line === "string")
  ) {
    throw new Error("Invalid schema table input.");
  }

  const columns = {};
  const columnNotes = [];
  const description = [];
  const notes = [];
  let section = "";

  for (const originalLine of table.schema_lines) {
    const line = originalLine
      .replace(/^\s*#+\s*(?=\|)/, "")
      .trim();

    const heading = line.match(/^##\s+(.+)$/);

    if (heading) {
      section = heading[1].toLowerCase();
      continue;
    }

    if (section === "description") {
      if (line) description.push(originalLine);
      continue;
    }

    if (section === "notes") {
      if (line) notes.push(originalLine);
      continue;
    }

    if (section !== "columns" || !line) continue;

    if (!line.startsWith("|") || !line.endsWith("|")) {
      columnNotes.push(originalLine);
      continue;
    }

    const cells = line.slice(1, -1).split("|")
      .map(cell => cell.trim());

    if (
      /^column name$/i.test(cells[0]) ||
      cells.every(cell => /^:?-+:?$/.test(cell))
    ) {
      continue;
    }

    const name = cells[0]
      .replace(/\\_/g, "_")
      .replace(/[`*]/g, "")
      .trim();

    // Retain grouped or unrecognized rows as notes, not invented fields.
    if (cells.length < 3 || !/^[A-Z][A-Z0-9_]*$/.test(name)) {
      columnNotes.push(originalLine);
      continue;
    }

    if (Object.hasOwn(columns, name)) {
      throw new Error(
        `Duplicate column: ${table.table_name}.${name}`
      );
    }

    columns[name] = {
      reference_type: cells[1] || null,
      description: cells.slice(2).join(" | ") || null
    };
  }

  return {
    table_name: table.table_name,
    source: table.source,
    verification: table.verification,
    description: description.join("\n"),
    columns,
    column_notes: columnNotes,
    notes
  };
}

module.exports = { parseSchemaTable };