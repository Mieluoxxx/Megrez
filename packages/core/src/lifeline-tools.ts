import type { SegmentDetail } from "@mizar/sdk";
import type { Context } from "cordis";

import type { ChatIndexStore } from "./chat-index.js";
import type { LifelineState } from "./lifeline.js";
import { readSegmentNote } from "./steward.js";

function resolvePartSessionId(
  state: LifelineState | undefined,
  part?: number,
): string | undefined {
  if (!state) return undefined;
  if (typeof part === "number") {
    if (part === state.activePartNumber) return state.activeSessionId;
    return state.segments.find((s) => s.partNumber === part)?.sessionId;
  }
  return state.activeSessionId;
}

export interface LifelineToolsHost {
  readonly ctx: Context;
  readonly chatIndex: ChatIndexStore;
  readonly segmentNotesDir: string;
  getLifeline(lifelineKey: string): LifelineState | undefined;
}

export async function registerLifelineTools(
  host: LifelineToolsHost,
): Promise<void> {
  // Register `read_own_chat` so Bots can search/browse/expand all archived Parts of their permanent conversation
    await host.ctx.agentTools.registerTool<{
      action?: "search" | "browse" | "around" | "parts" | "note" | "segments" | "segment";
      query?: string;
      part?: number;
      seq?: number;
      radius?: number;
      before_seq?: number;
      role?: string;
      limit?: number;
      segment_id?: string;
      detail?: SegmentDetail;
    }>(
      {
        name: "read_own_chat",
        description:
          "Search, browse, expand around a [Part N #seq] anchor, read handoff notes, or inspect sealed Mizar segments of this permanent conversation.",
        exposure: "direct",
        defaultActive: false,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
        promptSnippet: "Search, browse, or inspect archived parts and sealed segments of your permanent conversation.",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["search", "browse", "around", "parts", "note", "segments", "segment"],
              description:
                "'search' (full-text query), 'browse' (chronological messages), 'around' (expand around part + seq), 'parts' (list archived parts), 'note' (read handoff note of a part), 'segments' (list Mizar sealed segments in a part), or 'segment' (read a specific Mizar segment + digest).",
            },
            query: {
              type: "string",
              description: "Keyword(s) for action='search'.",
            },
            part: {
              type: "integer",
              description: "Specific part number (1-based).",
            },
            seq: {
              type: "integer",
              description: "Center message sequence number for action='around'.",
            },
            radius: {
              type: "integer",
              description: "Number of surrounding messages on each side for action='around' (default 5, max 25).",
            },
            before_seq: {
              type: "integer",
              description: "Pagination cursor for action='browse'.",
            },
            role: {
              type: "string",
              enum: ["all", "user", "assistant"],
            },
            limit: {
              type: "integer",
              description: "Max results (default 15, max 50).",
            },
            segment_id: {
              type: "string",
              description: "Sealed Mizar segment ID (e.g. 'seg-001') for action='segment'.",
            },
            detail: {
              type: "string",
              enum: ["default", "tools", "full"],
              description: "Detail level for action='segment' (default 'default').",
            },
          },
        },
        execute: async (args, tctx) => {
          const lifelineKey = tctx.lifelineKey;
          if (!lifelineKey) {
            return {
              text: "No active lifeline context for this tool call.",
              isError: true,
            };
          }
          const action = args.action ?? (args.query ? "search" : "parts");

          if ((action === "segments" || action === "segment") && tctx.engine !== "mizar") {
            return { text: "Native segments are unavailable. Use parts, note or browse.", isError: true };
          }
          if (action === "parts") {
            const state = host.getLifeline(lifelineKey);
            const summaries = host.chatIndex.getPartSummaries(lifelineKey);
            const lines = [
              `Lifeline: ${lifelineKey} (active Part ${state?.activePartNumber ?? 1})`,
            ];
            for (const s of summaries) {
              const seg = state?.segments.find(
                (item) => item.partNumber === s.partNumber,
              );
              const noteTag = seg?.hasHandoffNote ? " [has handoff note]" : "";
              lines.push(
                `- Part ${s.partNumber}: ${s.messageCount} messages (${s.sealed ? "archived" : "active"})${noteTag}`,
              );
            }
            return { text: lines.join("\n") };
          }

          if (action === "segments") {
            const state = host.getLifeline(lifelineKey);
            const targetSessionId = resolvePartSessionId(state, args.part);
            if (!targetSessionId) {
              return { text: `No session found for Part ${args.part ?? "active"}.` };
            }
            const res = await host.ctx.mizar.client.listSessionSegments({
              sessionId: targetSessionId,
            });
            if (!res.segments || res.segments.length === 0) {
              return {
                text: res.index?.trim()
                  ? res.index
                  : `No sealed Mizar segments yet in Part ${args.part ?? state?.activePartNumber ?? 1}.`,
              };
            }
            const out = [
              `Sealed segments in Part ${args.part ?? state?.activePartNumber ?? 1} (${res.segments.length}):`,
              ...res.segments.map((seg) => {
                const tags = seg.tags?.length ? ` [${seg.tags.join(", ")}]` : "";
                return `- ${seg.id} (${seg.kind}, seq ${seg.seqStart}..${seg.seqEnd})${tags}: ${seg.title}`;
              }),
            ];
            return { text: out.join("\n") };
          }

          if (action === "segment") {
            const segmentId = String(args.segment_id ?? "").trim();
            if (!segmentId) {
              return {
                text: "action='segment' requires `segment_id` (e.g. 'seg-001'). Call action='segments' first to list IDs.",
                isError: true,
              };
            }
            const state = host.getLifeline(lifelineKey);
            const targetSessionId = resolvePartSessionId(state, args.part);
            if (!targetSessionId) {
              return { text: `No session found for Part ${args.part ?? "active"}.` };
            }
            const res = await host.ctx.mizar.client.readSessionSegment({
              sessionId: targetSessionId,
              segmentId,
              detail: args.detail ?? "default",
            });
            const lines = [
              `Segment ${res.segmentId} (${res.meta.kind}, seq ${res.meta.seqStart}..${res.meta.seqEnd}): ${res.meta.title}`,
            ];
            if (res.digest?.modifiedFiles?.length) {
              lines.push(`Modified files: ${res.digest.modifiedFiles.join(", ")}`);
            }
            if (res.digest?.commandsRun?.length) {
              lines.push(`Commands run: ${res.digest.commandsRun.slice(0, 10).join(" | ")}`);
            }
            if (res.content?.trim()) {
              const body =
                res.content.length > 8000
                  ? `${res.content.slice(0, 8000)}\n...(truncated)`
                  : res.content;
              lines.push("", body);
            }
            return { text: lines.join("\n") };
          }

          if (action === "note") {
            const state = host.getLifeline(lifelineKey);
            const targetPart =
              typeof args.part === "number"
                ? args.part
                : (state?.segments.at(-1)?.partNumber ?? 1);
            const seg = state?.segments.find((s) => s.partNumber === targetPart);
            if (!seg) {
              return { text: `No archived Part ${targetPart} found.` };
            }
            const note = readSegmentNote(host.segmentNotesDir, seg.sessionId);
            return {
              text: note
                ? `Handoff note for Part ${targetPart}:\n\n${note}`
                : `Part ${targetPart} has no saved handoff note.`,
            };
          }

          if (action === "around") {
            if (typeof args.part !== "number" || typeof args.seq !== "number") {
              return {
                text: "action='around' requires numeric `part` and `seq`.",
                isError: true,
              };
            }
            const rows = host.chatIndex.around({
              lifelineKey,
              partNumber: args.part,
              seq: args.seq,
              radius: typeof args.radius === "number" ? args.radius : 5,
            });
            if (rows.length === 0) {
              return {
                text: `No messages found around [Part ${args.part} #${args.seq}].`,
              };
            }
            return {
              text: rows
                .map(
                  (r) =>
                    `[Part ${r.partNumber} #${r.seq} ${r.role}] ${r.content.slice(0, 900)}`,
                )
                .join("\n"),
            };
          }

          if (action === "browse") {
            const rows = host.chatIndex.browse({
              lifelineKey,
              partNumber: typeof args.part === "number" ? args.part : undefined,
              beforeSeq:
                typeof args.before_seq === "number" ? args.before_seq : undefined,
              limit: typeof args.limit === "number" ? args.limit : 15,
            });
            if (rows.length === 0) {
              return { text: "No archived messages found for those filters." };
            }
            return {
              text: rows
                .map(
                  (r) =>
                    `[Part ${r.partNumber} #${r.seq} ${r.role}] ${r.content.slice(0, 600)}`,
                )
                .join("\n"),
            };
          }

          const query = String(args.query ?? "").trim();
          if (!query) {
            return {
              text: "Provide a query string for action='search'.",
              isError: true,
            };
          }
          const hits = host.chatIndex.search({
            lifelineKey,
            query,
            partNumber: typeof args.part === "number" ? args.part : undefined,
            role: typeof args.role === "string" ? args.role : undefined,
            limit: typeof args.limit === "number" ? args.limit : 15,
          });
          if (hits.length === 0) {
            return { text: `No matches for "${query}" in archived history.` };
          }
          return {
            text: hits
              .map(
                (r) =>
                  `[Part ${r.partNumber} #${r.seq} ${r.role}] ${r.content.slice(0, 600)}`,
              )
              .join("\n"),
          };
        },
      },
      host.ctx,
    );
}
