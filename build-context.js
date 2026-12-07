async function buildContext(db, question, selection) {
  if (selection.decision !== "selected") {
    throw new Error(
      `Cannot build context: ${selection.decision}.`
    );
  }

  const names = selection.table_names;

  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    new Set(names).size !== names.length
  ) {
    throw new Error("Invalid table selection.");
  }

  const metadata = await db.collection("schema_metadata")
    .findOne({ _id: "schema-reference" });

  if (
    !Array.isArray(metadata?.table_names) ||
    names.some(name => !metadata.table_names.includes(name))
  ) {
    throw new Error("Selected tables are not in the active schema.");
  }

  const core = await db.collection("core_rules")
    .findOne({ _id: "active" });

  if (core?.knowledge?.metadata?.version !== 2) {
    throw new Error("Updated core rules are missing.");
  }

  const tables = await db.collection("schema_tables")
    .find({ _id: { $in: names } })
    .toArray();

  const byName = new Map(
    tables.map(table => [table.table_name, table])
  );

  const selectedTables = names.map(name => {
    const table = byName.get(name);

    if (
      !table ||
      !Array.isArray(table.lines) ||
      !table.lines.every(line => typeof line === "string")
    ) {
      throw new Error(`Missing or invalid table: ${name}`);
    }

    return {
      table_name: name,
      source: table.source,
      verification: table.verification,
      schema_lines: table.lines
    };
  });

  const relationshipMetadata = await db.collection("schema_metadata")
    .findOne({ _id: "relationship-evidence" });

  const relationshipIds = relationshipMetadata?.relationship_ids;

  if (
    !Array.isArray(relationshipIds) ||
    relationshipIds.length === 0
  ) {
    throw new Error(
      "Relationship evidence is missing. Run import-relationships.js."
    );
  }

  const observations = await db.collection("schema_relationships")
    .find({ _id: { $in: relationshipIds } })
    .toArray();

  if (observations.length !== relationshipIds.length) {
    throw new Error("Some relationship observations are missing.");
  }

  const selectedNames = new Set(names);
  const relationships = [];
  const unresolvedRelationships = [];

  for (const observation of observations) {
    if (
      typeof observation.from !== "string" ||
      typeof observation.to !== "string" ||
      !observation.evidence
    ) {
      throw new Error("Invalid stored relationship observation.");
    }

    const from = observation.from.match(
      /^([A-Z][A-Z0-9_]*)\.([A-Z][A-Z0-9_]*)$/
    );

    const to = observation.to.match(
      /^([A-Z][A-Z0-9_]*)\.([A-Z][A-Z0-9_]*)$/
    );

    if (
      from &&
      to &&
      selectedNames.has(from[1]) &&
      selectedNames.has(to[1])
    ) {
      relationships.push(observation);
    } else if (
      (from && selectedNames.has(from[1]) && !to) ||
      (to && selectedNames.has(to[1]) && !from)
    ) {
      // Preserve polymorphic targets without inventing an equality join.
      unresolvedRelationships.push(observation);
    }
  }

  return {
    question,
    core_rules: core.knowledge,
    schema: {
      tables: selectedTables,
      relationships,
      unresolved_relationships: unresolvedRelationships,
      verification:
        "Reference evidence only. Check field availability, conditions, " +
        "source conflicts, and live-project semantics before using a JOIN."
    }
  };
}

module.exports = { buildContext };