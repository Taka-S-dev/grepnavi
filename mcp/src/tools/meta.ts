import { BRIDGE_VERSION, client, ok } from "../shared.js";
import type { ToolDef, ToolHandler } from "../shared.js";

export const definitions: ToolDef[] = [
  {
    name: "grepnavi_root",
    description:
      "Return grepnavi's current root directory (absolute path), bridge_version, and `index` — the state of the gtags / ctags indexes that back every symbol lookup.\n\n" +
      "The root may DIFFER from your working directory — anchor all subsequent file paths to this root.\n\n" +
      "**Check `index` before trusting locations.** Definitions, callers and callees are resolved from these indexes, so when one is out of date the results still look normal but point at stale line numbers. `index.gtags.stale: true` means source files are newer than the index: say so when you report file:line, and suggest rebuilding (the user can do it from grepnavi's engine popover). `stale_checked_ms_ago` tells you how old that judgement is — it is re-evaluated in the background, not per call — and `built_ms_ago` is the index's own age, which is always current.\n\n" +
      "**`graph` — where the previous investigation left off.** A fixed-size digest of the active graph: `tree` name, `description`, `nodes`, `unverified` (memos never confirmed against the code), `line_memos`, `roots` (the entry points, with their memos), and `tabs` when the project has more than one tab (name, node count, which is active). When it is non-empty the user has investigated this project before — read it before starting over, and continue from those roots instead of re-deriving them. `unverified > 0` marks memos that were written from inference and still need grepnavi_func_body to confirm. Call grepnavi_graph_list only when you need the full node list; the digest is enough to decide where to resume.\n\n" +
      "**`exclude` — paths this project does not read.** Present only when the user declared it. Every grepnavi tool honours it, so a symbol that exists on disk can legitimately return nothing. If a search comes back empty and a listed pattern would cover where you expected the hit, say so rather than concluding the code is absent — and do not work around it with your own grep, the user excluded those paths on purpose.\n\n" +
      "**Read this first — investigation workflows.** Most user requests resolve through one of these chains. Use them as recipes; don't try to one-shot everything through grepnavi_search.\n\n" +
      "0. *\"Where do I start?\" / \"which modules does this cross?\"* — anything about the shape of the tree rather than one symbol.\n" +
      "   - grepnavi_structure() first: one call for the whole layout, then grepnavi_structure(focus) on the part you land on.\n" +
      "   - Listing directories and grepping around to infer the layout costs many calls and invents files that are not there.\n\n" +
      "1. *\"Who writes this variable / field, and what does it get set to?\"*\n" +
      "   - grepnavi_references(word, assign: true, group: \"value,func\") — values, functions and line numbers in one call.\n" +
      "   - Do NOT grep for \"x =\": it matches \"x ==\", misses writes through a pointer, and cannot tell a write from a comparison.\n" +
      "   - grepnavi_func_body(file, line, at: [lines]) to read just the cases that matter.\n\n" +
      "1b. *\"Where is X output / created?\"* (an action, not a variable)\n" +
      "   - grepnavi_search the keyword, then grepnavi_func_body on promising hits, then grepnavi_callers to find who triggers it.\n\n" +
      "2. *\"What does function F do?\"*\n" +
      "   - grepnavi_definition(\"F\") → file:line of the implementation.\n" +
      "   - grepnavi_func_body(file, line) → read the body.\n" +
      "   - grepnavi_callees(file, line) for the downstream call chain; recurse with depth 1 each step instead of jumping to depth 3.\n\n" +
      "3. *\"What does this file contain / outline a header.\"*\n" +
      "   - grepnavi_symbols(file) for the outline.\n" +
      "   - grepnavi_read_file(file, start_line, end_line) to read targeted ranges instead of the whole file.\n\n" +
      "4. *\"Who calls function F?\"*\n" +
      "   - grepnavi_callers(\"F\", depth=1). Only bump depth when you actually need the wider tree — each level fans out.\n\n" +
      "5. *\"How does this state machine move between states?\"*\n" +
      "   - grepnavi_state_transitions(var) — the transition table. A reference list cannot answer this: the state the code was IN comes from the enclosing switch case or if, often far above the line.\n\n" +
      "6. *Exact symbol name unknown* (the user describes behavior, not an identifier).\n" +
      "   - grepnavi_symbol_search(\"recipe.*(save|write)\") → candidate names with kind/file/line in one call.\n" +
      "   - Then grepnavi_definition / grepnavi_func_body on the name you picked.\n\n" +
      "**Tool ↔ file access**: Every grepnavi_* result's `file` is an ABSOLUTE path. Three ways to read content:\n" +
      "  - grepnavi_read_file → SAFE for SJIS / EUC-JP source (auto-decode). Use when encoding is unknown or known non-UTF-8.\n" +
      "  - grepnavi_func_body → one call returns the whole function with line numbers; preferred for \"show me this function\".\n" +
      "  - Your own Read tool (Claude Code Read, Codex view_file, etc.) → fine when source is confirmed UTF-8.\n\n" +
      "**Avoid**: hand-building relative paths from memory, calling grepnavi_search with no `limit` on huge repos, jumping to depth>1 on callers/callees before depth=1 told you anything, guessing identifier names one by one through grepnavi_definition (use grepnavi_symbol_search).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "grepnavi_editor_state",
    description:
      "Return a snapshot of the user's Monaco editor: `active_file`, `cursor` (line / column), `selection` (range or omitted), `viewport` (visible line range), plus `fresh` and `last_updated_ms_ago` for staleness signaling. Use this to handle requests like \"explain this function\" or \"add a memo to this range\" without making the user spell out file:line.\n\n" +
      "**MANDATORY safety checks before any destructive op (grepnavi_set_line_memo, grepnavi_set_range_memo, grepnavi_graph_add_node, grepnavi_graph_update_node, grepnavi_graph_delete_node, grepnavi_graph_move_node) anchored on this response**:\n" +
      "1. If `fresh` is false (no editor activity in the last ~20 s — browser closed, idle, or backgrounded), DO NOT silently use the cached state. Ask the user what they want.\n" +
      "2. Echo back the resolved `file`, `line` and any range you intend to act on, and get explicit confirmation from the user before invoking the destructive tool.\n" +
      "3. Compare `root` to grepnavi_root — the user may have multiple grepnavi tabs, and `editor_state` reflects whichever pushed last. If they differ, ask which instance to target.\n\n" +
      "**Non-destructive reads (grepnavi_read_file, grepnavi_func_body, grepnavi_definition, grepnavi_callers, grepnavi_callees, grepnavi_search, grepnavi_symbols, grepnavi_list_memos)** may use `editor_state` without explicit confirmation, but still respect `fresh=false` by mentioning the staleness to the user when summarizing results.\n\n" +
      "If the response includes `server_supported: false`, the running grepnavi predates this endpoint — fall back to asking the user for file:line and tell them to rebuild grepnavi.",
    inputSchema: { type: "object", properties: {} },
  },
];

export const handlers: Record<string, ToolHandler> = {
  grepnavi_root: async () => {
    const r = await client.root();
    return ok({ ...r, bridge_version: BRIDGE_VERSION });
  },
  grepnavi_editor_state: async () => {
    return ok(await client.editorState());
  },
};
