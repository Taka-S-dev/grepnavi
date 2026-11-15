import { client, ok } from "../shared.js";
import type { BatchNodeInput, ToolDef, ToolHandler } from "../shared.js";
import { addNodesBatch, memoAnchors, normalizeInputPath, resolveTreeId, verificationField } from "../helpers.js";
import { hasVerifiedTag, verifyMemo } from "../readlog.js";
import type { VerifyResult } from "../readlog.js";

// 既存ノードのメモ更新時の照合先。ラベルが `<word>:<line>` の形ならその word の定義も候補にする。
async function anchorsForNode(nodeId: string) {
  const g = await client.graph();
  const n = g.nodes[nodeId];
  if (!n) throw new Error(`node '${nodeId}' not found`);
  const m = /^([A-Za-z_][A-Za-z0-9_]*):\d+$/.exec(n.label ?? "");
  return memoAnchors(n.match.file, n.match.line, m?.[1]);
}

async function verifyNodeMemo(nodeId: string, memo: string | undefined): Promise<VerifyResult> {
  if (!hasVerifiedTag(memo)) return { memo: memo ?? "", downgraded: false };
  return verifyMemo(memo, await anchorsForNode(nodeId));
}

export const definitions: ToolDef[] = [
  {
    name: "grepnavi_graph_list",
    description:
      "List nodes in the active investigation graph (id, label, file, line, memo, tags, badge, children). Call before grepnavi_graph_add_node to dedup (compare file+line) and pick `parent_id`.\n\n" +
      "Pass `compact: true` when you only need to see what is already there — it returns id, label, line, `has_memo` and a child count, dropping the file paths and memo bodies that dominate the response.\n\n" +
      "The response also carries `tabs` (every tab with its node count and which one is active). Pass `tree` (a tab name) to list another tab instead of the active one — do this before adding to it, so you dedup against the right tab.",
    inputSchema: {
      type: "object",
      properties: {
        compact: {
          type: "boolean",
          description: "Omit file paths and memo bodies; keep ids so nodes stay referenceable (default false).",
        },
        tree: {
          type: "string",
          description: "Tab name to list instead of the active tab. Does not switch the user's view.",
        },
      },
    },
  },
  {
    name: "grepnavi_graph_add_node",
    description:
      "Pin a file:line to the active investigation graph. Returns `node_id`. GUI updates in real time.\n\n" +
      "- Pass `word` (the symbol name) so default label becomes `<word>:<line>` (much more readable than the `<basename>:<line>` fallback).\n" +
      "- Use absolute `file` from grepnavi_definition / callers / callees verbatim — don't hand-build relative paths.\n" +
      "- **Call-tree children: anchor at the CALLER's file + callee's `call_line`** (not the callee's definition). Activates grepnavi's call ↔ definition memo sync and keeps clicks in the parent's file.\n" +
      "- Attach via `parent_id`; empty = root. The parent must be in the same tab.\n" +
      "- `tree`: the tab to add to, by name. Created if missing; the user's active tab is NOT switched. Default = the active tab. Use it only when the user says the topic is separate, or when nothing in the active tab shares a file with what you are adding — do not open a tab per function. Name it after the question (`why the handshake stalls`), not after a symbol.\n" +
      "- Strings must be UTF-8. If `text` may have been corrupted by your own file-read on non-UTF-8 source, omit it — grepnavi will fetch its own preview.\n" +
      "- **Before writing a substantive `memo`, actually READ the function** via grepnavi_func_body (or grepnavi_read_file). Function names lie — inferring purpose without reading the body produces plausible-but-wrong memos. The bridge **auto-prefixes `[未確認]`** to any memo that doesn't start with a verification tag. To mark a memo as actually verified, prefix it explicitly with `[verified]` or `[確認済]` AFTER reading the code. Recognized tags: `[verified]` / `[確認済]` / `[読了]` (read), `[unverified]` / `[推測]` / `[未確認]` / `[未読]` (not read).\n" +
      "- **`[verified]` is checked, not trusted.** The bridge remembers every range grepnavi_func_body / grepnavi_read_file returned in this session. If neither the anchor line nor `word`'s definition falls inside one, the tag is replaced with `[未確認]` and the response carries `verification.downgraded` with the reason. Pass `word` so a call-site anchor can be matched against the callee body you read.\n" +
      "- `edge_label`: short text drawn on the edge from the parent — the call condition (`on error`, `state==READY`). Omit for a plain link. Do not use `seq`.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Absolute path, or relative to grepnavi_root." },
        line: { type: "integer", description: "1-based line number." },
        label: {
          type: "string",
          description: "Short label (<=40 chars). Function name or finding tag. Long text → `memo`.",
        },
        memo: {
          type: "string",
          description: "Multi-line explanation shown in node tooltip. Plain text or markdown.",
        },
        parent_id: {
          type: "string",
          description: "Existing node id to attach under. Empty = root.",
        },
        edge_label: {
          type: "string",
          description: "Text shown on the edge from `parent_id` (e.g. the call condition). Omit for a plain link.",
        },
        text: {
          type: "string",
          description: "One-line source preview. Omit if unsure about UTF-8 cleanliness.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Tags for grouping (e.g. ['bug', 'tls']).",
        },
        badge_color: { type: "string", description: "Hex color (e.g. '#e05252') for severity flag." },
        badge_text: { type: "string", description: "Short badge text (e.g. 'BUG', 'TODO')." },
        word: {
          type: "string",
          description: "Symbol name being pinned. Used to derive `<word>:<line>` default label.",
        },
        client_node_id: {
          type: "string",
          description:
            "Caller-supplied node id (8+ chars recommended). For retry-safe inserts or cross-referencing later. Same id = dedup (existing returned). Bridge generates random hex if omitted.",
        },
        tree: {
          type: "string",
          description: "Tab name to add to. Omit for the active tab. Created if missing; never switches the user's view.",
        },
      },
      required: ["file", "line"],
    },
  },
  {
    name: "grepnavi_graph_add_nodes",
    description:
      "Batch-add multiple nodes in ONE call. Bridge topo-sorts and rejects cycles / `client_id` collisions / unknown parents upfront. POST failure aborts and returns partial results.\n\n" +
      "Each node needs `client_id` (unique in batch). `parent_client_id` is: empty (root) | another batch `client_id` | existing server node id (from grepnavi_graph_list). All other per-node fields match grepnavi_graph_add_node.\n\n" +
      "**Always call grepnavi_callees FIRST** to get authoritative file/line/call_line. Building from your own guesses is the #1 cause of delete+re-add cycles.\n\n" +
      "**Call-tree children: anchor at caller's file + callee's `call_line`** (not the callee's definition).\n\n" +
      "**Memo verification**: same rule as grepnavi_graph_add_node. Bridge auto-prefixes `[未確認]` to any memo without a verification tag, and downgrades a `[verified]` whose anchor (or `word`'s definition) was never returned by grepnavi_func_body / grepnavi_read_file in this session — see `verification` on each result. `edge_label` per node labels the edge from its parent.\n\n" +
      "`tree` (top level) sends the whole batch to that tab — created if missing, the user's active tab is not switched. Same rule as grepnavi_graph_add_node: only for a genuinely separate topic. Existing-server-node parents must then be in that tab.",
    inputSchema: {
      type: "object",
      properties: {
        nodes: {
          type: "array",
          description: "Nodes to add. Order doesn't matter — bridge topo-sorts.",
          items: {
            type: "object",
            properties: {
              client_id: { type: "string", description: "Unique id within this batch (also used as server node id)." },
              parent_client_id: {
                type: "string",
                description: "Empty = root. Or another batch client_id. Or existing server node id.",
              },
              file: { type: "string" },
              line: { type: "integer" },
              label: { type: "string" },
              memo: { type: "string" },
              word: { type: "string" },
              tags: { type: "array", items: { type: "string" } },
              badge_color: { type: "string" },
              badge_text: { type: "string" },
              text: { type: "string" },
              edge_label: { type: "string", description: "Text on the edge from the parent (e.g. call condition)." },
            },
            required: ["client_id", "file", "line"],
          },
        },
        tree: {
          type: "string",
          description: "Tab name for the whole batch. Omit for the active tab. Created if missing; never switches the user's view.",
        },
      },
      required: ["nodes"],
    },
  },
  {
    name: "grepnavi_graph_set_memo",
    description:
      "Replace the memo on an existing node. Use this to record findings on nodes you (or the user) created earlier without rebuilding them. Pass empty string to clear the memo.\n\n" +
      "**Read the function before writing** (grepnavi_func_body / grepnavi_read_file). Bridge auto-prefixes `[未確認]` to any memo without a verification tag. A `[verified]` prefix is kept only if the node's line (or the function its label names) was returned by one of those reads in this session; otherwise it is replaced with `[未確認]` and `verification.downgraded` says why.",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string", description: "Target node id (from grepnavi_graph_list)." },
        memo: { type: "string", description: "New memo content (plain text / markdown)." },
      },
      required: ["node_id", "memo"],
    },
  },
  {
    name: "grepnavi_graph_update_node",
    description:
      "Update one or more editable fields on an existing node: label, memo, badge (color/text), or correct the line number. Only the provided fields are changed. Use grepnavi_graph_set_memo when you only need to change the memo (clearer intent).",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string" },
        label: { type: "string", description: "New label (omit to keep current)." },
        memo: { type: "string", description: "New memo (omit to keep current)." },
        badge_color: {
          type: "string",
          description: "Badge color hex like '#e05252'. Useful to flag severity.",
        },
        badge_text: { type: "string", description: "Badge text shown over the node." },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Replace the tag list. Pass [] to clear tags.",
        },
        line: {
          type: "integer",
          description: "Correct the line number if the original pin was off.",
        },
      },
      required: ["node_id"],
    },
  },
  {
    name: "grepnavi_graph_delete_node",
    description:
      "Delete a node from the active investigation graph by id. Use when you added the wrong location and want to retract it.",
    inputSchema: {
      type: "object",
      properties: { node_id: { type: "string" } },
      required: ["node_id"],
    },
  },
  {
    name: "grepnavi_graph_move_node",
    description:
      "Re-attach a node under a different parent (or promote it to root). Use this after grepnavi_graph_add_node if you realize the finding belongs under a different context, instead of delete+re-add.",
    inputSchema: {
      type: "object",
      properties: {
        node_id: { type: "string" },
        new_parent_id: {
          type: "string",
          description: "Target parent node id, or empty string to make it a root node.",
        },
        edge_label: { type: "string", description: "Optional edge label (default 'ref')." },
      },
      required: ["node_id", "new_parent_id"],
    },
  },
  {
    name: "grepnavi_graph_rename_tree",
    description:
      "Rename an investigation tab. `tree` is its current name (or id, from grepnavi_graph_list `tabs`). Use it to give a tab you opened with `tree` a better name once the topic is clear, or when the user asks. Do not rename tabs the user named.",
    inputSchema: {
      type: "object",
      properties: {
        tree: { type: "string", description: "Current tab name (or id)." },
        new_name: { type: "string", description: "New tab name. Short; name the question, not a symbol." },
      },
      required: ["tree", "new_name"],
    },
  },
];

export const handlers: Record<string, ToolHandler> = {
  grepnavi_graph_list: async (args) => {
    const a = (args ?? {}) as { compact?: boolean; tree?: string };
    const g = await client.graph(a.tree);
    // compact: 「何が入っているか」の確認だけなら file とメモ本文は要らない。
    // 実測ではノードあたり file が 18%、label 13%、id 10% を占める。
    // id は参照に必要なので残す（短縮すると他ツールへ渡せなくなる）。
    const summary = Object.values(g.nodes).map((n) =>
      a.compact
        ? {
            id: n.id,
            label: n.label,
            line: n.match.line,
            has_memo: !!n.memo,
            children: n.children.length,
          }
        : {
            id: n.id,
            label: n.label,
            file: n.match.file,
            line: n.match.line,
            memo: n.memo ?? "",
            tags: n.tags ?? [],
            badge_color: n.badge_color ?? "",
            badge_text: n.badge_text ?? "",
            children: n.children,
          },
    );
    const tabs = (g.trees ?? []).map((t) => ({ name: t.name, nodes: t.node_count, active: t.id === g.active_tree_id }));
    return ok({
      root_dir: g.root_dir,
      tree: g.name,
      active_tree: tabs.find((t) => t.active)?.name ?? g.name,
      tabs,
      nodes: summary,
    });
  },
  grepnavi_graph_add_node: async (args) => {
    const a = args as {
      file: string;
      line: number;
      label?: string;
      memo?: string;
      parent_id?: string;
      text?: string;
      tags?: string[];
      badge_color?: string;
      badge_text?: string;
      word?: string;
      client_node_id?: string;
      edge_label?: string;
      tree?: string;
    };
    // word が来てるのに label 空なら、シンボル名:line を default に使う
    // (grepnavi の自動 label は basename:line で tree 上の可読性が悪い)
    const effectiveLabel = a.label || (a.word ? `${a.word}:${a.line}` : undefined);
    const file = normalizeInputPath(a.file);
    const v = hasVerifiedTag(a.memo)
      ? verifyMemo(a.memo, await memoAnchors(file, a.line, a.word))
      : { memo: a.memo ?? "", downgraded: false as const };
    const r = await client.addNode({
      ...a,
      file,
      label: effectiveLabel,
      memo: a.memo === undefined ? undefined : v.memo,
    });
    return ok({
      node_id: r.node.id,
      label: r.node.label,
      memo: r.node.memo ?? "",
      tags: r.node.tags ?? [],
      badge_color: r.node.badge_color ?? "",
      badge_text: r.node.badge_text ?? "",
      ...(r.tree ? { tree: r.tree } : {}),
      ...verificationField(v),
    });
  },
  grepnavi_graph_add_nodes: async (args) => {
    const a = args as { nodes: BatchNodeInput[]; tree?: string };
    const normalized = a.nodes.map((n) => ({ ...n, file: normalizeInputPath(n.file) }));
    return ok(await addNodesBatch(normalized, a.tree));
  },
  grepnavi_graph_set_memo: async (args) => {
    const a = args as { node_id: string; memo: string };
    const v = await verifyNodeMemo(a.node_id, a.memo);
    const n = await client.updateNode(a.node_id, { memo: v.memo });
    return ok({ node_id: n.id, memo: n.memo ?? "", ...verificationField(v) });
  },
  grepnavi_graph_update_node: async (args) => {
    const a = args as {
      node_id: string;
      label?: string;
      memo?: string;
      badge_color?: string;
      badge_text?: string;
      line?: number;
      tags?: string[];
    };
    const { node_id, ...fields } = a;
    const v = await verifyNodeMemo(node_id, fields.memo);
    if (fields.memo !== undefined) fields.memo = v.memo;
    const n = await client.updateNode(node_id, fields);
    return ok({
      node_id: n.id,
      label: n.label,
      memo: n.memo ?? "",
      tags: n.tags ?? [],
      badge_color: n.badge_color ?? "",
      badge_text: n.badge_text ?? "",
      ...verificationField(v),
    });
  },
  grepnavi_graph_delete_node: async (args) => {
    const a = args as { node_id: string };
    await client.deleteNode(a.node_id);
    return ok({ deleted: a.node_id });
  },
  grepnavi_graph_move_node: async (args) => {
    const a = args as {
      node_id: string;
      new_parent_id: string;
      edge_label?: string;
    };
    await client.moveNode(a.node_id, a.new_parent_id, a.edge_label);
    return ok({ moved: a.node_id, new_parent_id: a.new_parent_id });
  },
  grepnavi_graph_rename_tree: async (args) => {
    const a = args as { tree: string; new_name: string };
    const name = (a.new_name ?? "").trim();
    if (!name) throw new Error("new_name must not be empty");
    const g = await client.graph();
    const trees = g.trees ?? [];
    const id = resolveTreeId(trees, a.tree);
    if (!id) throw new Error(`tab '${a.tree}' not found; tabs: ${trees.map((t) => t.name).join(", ")}`);
    const after = await client.renameTree(id, name);
    return ok({
      tree_id: id,
      name,
      tabs: (after.trees ?? []).map((t) => ({ name: t.name, nodes: t.node_count, active: t.id === after.active_tree_id })),
    });
  },
};
