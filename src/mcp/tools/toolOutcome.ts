/** What an MCP tool returns: the text the client receives, and whether it reports a failure. */
export interface ToolOutcome {
  text: string;
  isError: boolean;
}

/** An answer. A "no results" answer is still an answer, not a failure. */
export const toolSuccess = (text: string): ToolOutcome => ({ text, isError: false });

/** A failure. Setting isError lets an agent tell "not found" apart from a real result. */
export const toolFailure = (text: string): ToolOutcome => ({ text, isError: true });
