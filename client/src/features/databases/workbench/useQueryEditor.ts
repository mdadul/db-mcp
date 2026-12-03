import type { EditorView } from "@codemirror/view";
import { useCallback, useRef, useState } from "react";

import { databaseApi } from "../api/databaseApi";
import type { DatabaseConnection } from "../types";
import {
  HISTORY_LIMIT,
  defaultQuery,
  readStoredHistory,
  writeStoredHistory,
  type WorkbenchTab,
} from "./model";
import { statementAt, splitStatements } from "./sqlText";

export type QueryResult = Awaited<ReturnType<typeof databaseApi.executeQuery>>;
export interface QueryRun {
  id: string;
  sql: string;
  result: QueryResult | null;
  error: string | null;
}

/** Mongo queries are JSON objects; the row limit is folded into the payload. */
function mongoPayload(query: string, limit: number): string {
  const dsl: unknown = JSON.parse(query);
  if (typeof dsl !== "object" || dsl === null || Array.isArray(dsl))
    throw new Error("Enter a JSON object with a collection field.");
  return JSON.stringify({ ...dsl, limit });
}

/** Query text, run state (one result per statement) and per-connection history for the active query tab. */
export function useQueryEditor({
  selectedId,
  connection,
  activeTab,
  activeId,
  updateTabQuery,
}: {
  selectedId: string;
  connection: DatabaseConnection | undefined;
  activeTab: WorkbenchTab | undefined;
  activeId: string | undefined;
  updateTabQuery: (connectionId: string, tabId: string, query: string) => void;
}) {
  const queryTextKey = JSON.stringify([activeTab?.id, connection?.id, connection?.type]);
  const runsKey = JSON.stringify([activeId, selectedId]);
  const [queryText, setQueryTextState] = useState(() =>
    activeTab?.kind === "query" ? (activeTab.query ?? defaultQuery(connection)) : "SELECT 1",
  );
  const [queryLimit, setQueryLimit] = useState(100);
  const [runs, setRuns] = useState<QueryRun[]>([]);
  const [activeRunIndex, setActiveRunIndex] = useState(0);
  const [running, setRunning] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<string[]>(() =>
    selectedId ? (readStoredHistory()[selectedId] ?? []) : [],
  );
  const [previous, setPrevious] = useState({ selectedId, queryTextKey, runsKey });
  const editorView = useRef<EditorView | null>(null);

  // Reset derived state while rendering when the connection or tab changes, so the
  // first paint after a switch already shows the new tab's text, history and results.
  if (
    previous.selectedId !== selectedId ||
    previous.queryTextKey !== queryTextKey ||
    previous.runsKey !== runsKey
  ) {
    setPrevious({ selectedId, queryTextKey, runsKey });
    if (previous.selectedId !== selectedId && selectedId)
      setHistory(readStoredHistory()[selectedId] ?? []);
    if (previous.queryTextKey !== queryTextKey && activeTab?.kind === "query")
      setQueryTextState(activeTab.query ?? defaultQuery(connection));
    if (previous.runsKey !== runsKey) {
      setRuns([]);
      setActiveRunIndex(0);
    }
  }

  /** Edits the text and keeps it on the tab so it survives a reload. */
  const setQueryText = useCallback(
    (value: string) => {
      setQueryTextState(value);
      if (selectedId && activeId) updateTabQuery(selectedId, activeId, value);
    },
    [activeId, selectedId, updateTabQuery],
  );

  /** Keeps the CodeMirror view so a run can read the selection and cursor. */
  const attachEditor = useCallback((view: EditorView) => {
    editorView.current = view;
  }, []);

  const applyHistoryItem = useCallback(
    (query: string) => {
      setQueryText(query);
      setHistoryOpen(false);
    },
    [setQueryText],
  );

  /**
   * Runs the selection, the statement under the cursor, or every statement.
   * `explain` prefixes each statement with EXPLAIN (SQL engines only).
   */
  const runQuery = useCallback(
    async (scope: "current" | "all" = "current", explain = false) => {
      if (!selectedId || !queryText.trim() || running) return;
      const view = editorView.current;
      const main = view?.state.selection.main;
      const selection =
        main && main.from !== main.to ? view?.state.doc.sliceString(main.from, main.to) : "";
      const isMongo = connection?.type === "mongodb";

      let statements: string[];
      if (isMongo || selection) statements = [selection || queryText];
      else if (scope === "all")
        statements = splitStatements(queryText).map((statement) => statement.text);
      else
        statements = [
          statementAt(queryText, main?.head ?? queryText.length)?.text ?? queryText.trim(),
        ];

      setRunning(true);
      setActiveRunIndex(0);
      const collected: QueryRun[] = [];
      let nextHistory = history;
      try {
        for (const [index, original] of statements.entries()) {
          const executed = explain && !isMongo ? `EXPLAIN ${original}` : original;
          const payload = isMongo ? mongoPayload(original, queryLimit) : executed;
          try {
            // oxlint-disable-next-line eslint/no-await-in-loop -- statements run one at a time, in the order the user wrote them
            const result = await databaseApi.executeQuery(selectedId, payload, queryLimit);
            collected.push({
              id: `run-${index}`,
              sql: original,
              result,
              error: result.success ? null : (result.error ?? "Query failed"),
            });
          } catch (caught) {
            collected.push({
              id: `run-${index}`,
              sql: original,
              result: null,
              error: caught instanceof Error ? caught.message : "Query failed",
            });
          }
          nextHistory = [original, ...nextHistory.filter((item) => item !== original)].slice(
            0,
            HISTORY_LIMIT,
          );
        }
      } catch (caught) {
        collected.push({
          id: "run-parse",
          sql: queryText,
          result: null,
          error: caught instanceof Error ? caught.message : "Query failed",
        });
      } finally {
        setRuns(collected);
        setHistory(nextHistory);
        writeStoredHistory({ ...readStoredHistory(), [selectedId]: nextHistory });
        setRunning(false);
      }
    },
    [connection?.type, history, queryLimit, queryText, running, selectedId],
  );

  return {
    queryText,
    setQueryText,
    queryLimit,
    setQueryLimit,
    runs,
    activeRunIndex,
    setActiveRunIndex,
    activeRun: runs[activeRunIndex],
    running,
    historyOpen,
    setHistoryOpen,
    history,
    applyHistoryItem,
    runQuery,
    explainQuery: () => runQuery("current", true),
    attachEditor,
  };
}

export type QueryEditor = ReturnType<typeof useQueryEditor>;
