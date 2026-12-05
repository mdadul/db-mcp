export interface TableEntry {
  table_name: string;
  table_type: string | null;
}

/**
 * Drivers name the same columns differently (lower-case for most engines, upper-case from some
 * information_schema views). Both spellings are accepted here, so the rest of the tool sees one shape.
 */
export interface TableRow {
  table_name?: string | null;
  TABLE_NAME?: string | null;
  table_type?: string | null;
  TABLE_TYPE?: string | null;
}

export function normalizeTableRows(rows: TableRow[]): TableEntry[] {
  return rows
    .map((row) => ({
      table_name: row?.table_name ?? row?.TABLE_NAME ?? null,
      table_type: row?.table_type ?? row?.TABLE_TYPE ?? null,
    }))
    .filter(
      (row): row is TableEntry => typeof row.table_name === "string" && row.table_name.length > 0,
    );
}
