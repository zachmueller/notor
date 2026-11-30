/**
 * Message pipeline — pure transformations for the chat orchestrator.
 *
 * Extracted from `ChatOrchestrator` (Phase B7). These are stateless functions
 * with no orchestrator field access:
 * - `toChatMessages` — converts internal Message[] to provider ChatMessage[]
 * - `processStream` — transforms provider stream into a typed StreamResult
 * - `extractPendingMessages` — splits messages at the last assistant turn
 * - `calculateCost` — computes cost from token counts and pricing metadata
 *
 * @see specs/ZZ-misc/multi-conversation-robustness-implementation-tasks.md — B7
 */

import type { Message } from "../types";
import { assertUnreachable } from "../utils/assert-unreachable";
import type { ChatMessage, ProviderErrorCode, ProviderErrorDetails, StreamChunk } from "../providers/provider";
import type { ContentBlock } from "../media/types";
import { getBundledPricing } from "../providers/model-metadata";
import { priceRequest, scheduleFromOverride } from "../providers/pricing";
import { parseStreamEvents, type ParseStreamOpts } from "./stream-utils";
import type { ToolCallInfo } from "./tool-orchestration";
import type { NotorChatView } from "../ui/chat-view";
import type { NotorSettings } from "../settings";
import { logger } from "../utils/logger";
import { estimateCutOffOutputTokens, estimateTokenCount } from "../utils/tokens";
import type { CacheUsage, TokenUsage } from "../providers/token-usage";

const log = logger("MessagePipeline");

// ---------------------------------------------------------------------------
// ChatBlockRegistry stub — wired at plugin init via setChatBlockRegistry()
// ---------------------------------------------------------------------------

interface ChatBlockRegistryLike {
	get(kind: string): { toLLMText?: (data: Record<string, unknown>) => string | null } | undefined;
}

let moduleRegistry: ChatBlockRegistryLike | undefined;

/** Called once at plugin init to wire in the real ChatBlockRegistry. */
export function setChatBlockRegistry(registry: ChatBlockRegistryLike): void {
	moduleRegistry = registry;
}

/**
 * Resolve custom_block entries to wire text.
 *
 * Calls toLLMText from the registry when available; falls back to
 * fallback_text. Returns null when all blocks produce empty output
 * (message should be dropped from wire entirely).
 */
export function getWireText(
	content: string | ContentBlock[],
	registry?: ChatBlockRegistryLike,
): string | null {
	if (typeof content === "string") {
		return content || null;
	}
	const parts: string[] = [];
	for (const block of content) {
		if (block.type !== "custom_block") {
			continue;
		}
		const def = registry?.get(block.kind);
		let text: string | null = null;
		if (def?.toLLMText) {
			text = def.toLLMText(block.data);
		} else {
			text = block.fallback_text ?? null;
		}
		if (text != null && text !== "") {
			parts.push(text);
		}
	}
	return parts.length > 0 ? parts.join("\n\n") : null;
}

/**
 * Result type for stream processing.
 *
 * `tool_calls.cutOff` marks a stream stopped at a blocked tool call (see
 * `ParseStreamOpts.isToolCallBlocked`): the blocked call is the last entry,
 * with `{}` parameters, and the token counts are estimates when the provider
 * never reported usage.
 */
export type StreamResult =
	| { type: "text"; text: string; thinking: string; thinkingDurationMs: number; thinkingTokens: number; inputTokens: number; outputTokens: number; cache?: CacheUsage; contentEl?: HTMLElement }
	| { type: "tool_calls"; calls: ToolCallInfo[]; cutOff?: true; text: string; thinking: string; thinkingDurationMs: number; thinkingTokens: number; inputTokens: number; outputTokens: number; cache?: CacheUsage; contentEl?: HTMLElement }
	| { type: "cancelled"; text: string; thinking: string; thinkingDurationMs: number; thinkingTokens: number; inputTokens: number; outputTokens: number; cache?: CacheUsage; contentEl?: HTMLElement }
	| { type: "error"; error: string; details?: ProviderErrorDetails; code?: ProviderErrorCode; retryable?: boolean; text: string; inputTokens: number; outputTokens: number; cache?: CacheUsage; contentEl?: HTMLElement };

/**
 * Process a provider stream into a typed result.
 *
 * The `viewResolver` callback resolves the view dynamically per-chunk so
 * mid-stream navigation causes rendering to become a no-op while data
 * writes continue.
 *
 * `estimateInputTokens` supplies the request's input-token estimate for a
 * stream cut off at a blocked tool call, which never reaches the provider's
 * usage report.
 */
export async function processStream(
	stream: AsyncIterable<StreamChunk>,
	abortController: AbortController,
	eagerContentEl?: HTMLElement,
	viewResolver?: () => NotorChatView | undefined,
	thinkingEnabled = false,
	parseOpts?: ParseStreamOpts,
	estimateInputTokens?: () => number,
): Promise<StreamResult> {
	let textContent = "";
	let thinkingContent = "";
	let inputTokens = 0;
	let outputTokens = 0;
	// Prompt-cache activity from the provider's usage report (subset of inputTokens).
	let cache: CacheUsage | undefined;
	// Use the eagerly-created placeholder if provided; first text_delta
	// will use it rather than creating a second element.
	let contentEl: HTMLElement | undefined = eagerContentEl;

	const resolveView = viewResolver ?? (() => undefined);

	// Thinking state. The pipeline owns the authoritative elapsed time
	// (Date.now() deltas survive mid-stream view navigation) and the estimated
	// reasoning-token count the live indicator displays.
	//
	// Detection is optimistic-then-confirmed: when thinking is enabled for the
	// turn we start the indicator immediately (the model reasons server-side
	// during the multi-second pre-first-token window — on Bedrock the only
	// thinking signal arrives ~2ms before the answer text, far too late to show
	// a live timer). The indicator is *confirmed* by a `thinking_started` event
	// (any provider/format) and *retracted* if the first real output arrives
	// without one (e.g. an adaptive model that chose not to think).
	let thinkingStartTime: number | null = null;
	let thinkingDurationMs = 0;
	let thinkingConfirmed = false;
	let thinkingStopped = false;
	let thinkingTokens = 0;

	const startThinking = () => {
		if (thinkingStartTime !== null) return; // already running (optimistic or confirmed)
		thinkingStartTime = Date.now();
		const view = resolveView();
		if (!contentEl) contentEl = view?.createAssistantMessagePlaceholder();
		if (contentEl) view?.startThinkingIndicator(contentEl);
	};

	const stopThinking = () => {
		if (thinkingStartTime === null || thinkingStopped) return;
		thinkingStopped = true;
		const view = resolveView();
		if (thinkingConfirmed) {
			thinkingDurationMs = Date.now() - thinkingStartTime;
			if (contentEl) view?.stopThinkingIndicator(contentEl, thinkingDurationMs, thinkingTokens);
		} else {
			// Optimistically started but never confirmed — the model didn't think.
			// Retract the indicator entirely and record no duration.
			thinkingDurationMs = 0;
			if (contentEl) view?.cancelThinkingIndicator(contentEl);
		}
	};

	// Optimistic start: show the indicator for the pre-first-token window.
	if (thinkingEnabled) startThinking();

	const accumulatedToolCalls: ToolCallInfo[] = [];
	let cutOff = false;
	let usageReported = false;

	for await (const event of parseStreamEvents(stream, abortController.signal, parseOpts)) {
		switch (event.type) {
			case "thinking_started": {
				// Confirm thinking actually happened; keep the optimistic start
				// time if already running so the pre-first-token window counts.
				thinkingConfirmed = true;
				startThinking();
				break;
			}

			case "thinking_delta": {
				// Streamed reasoning text confirms thinking (parseStreamEvents
				// emits thinking_started first, but confirm defensively).
				thinkingConfirmed = true;
				startThinking();
				thinkingContent += event.delta;
				// Estimate on the cumulative text so per-delta ceil() rounding
				// doesn't drift the count.
				thinkingTokens = estimateTokenCount(thinkingContent);
				const view = resolveView();
				if (contentEl) {
					view?.appendThinkingChunk(contentEl, event.delta, thinkingTokens);
				}
				break;
			}

			case "text_delta": {
				// First visible text ends the thinking phase.
				stopThinking();
				// contentEl may already be set from the eager placeholder
				const view = resolveView();
				if (!contentEl) {
					contentEl = view?.createAssistantMessagePlaceholder();
				}
				textContent = event.text;
				if (contentEl) {
					view?.appendStreamChunk(contentEl, event.delta);
				}
				break;
			}

			case "tool_call_started": {
				// A tool call opened mid-stream — show a name-only placeholder
				// card immediately (params are NOT streamed; they arrive on the
				// finalized `tool_call`). This also ends the thinking phase, just
				// like the finalized tool_call below. `stopThinking()` is latched,
				// so calling it again on `tool_call` is a safe no-op.
				stopThinking();
				const view = resolveView();
				view?.renderStreamingToolCall(event.id, event.name);
				break;
			}

			case "tool_call":
				// First tool call ends the thinking phase.
				stopThinking();
				accumulatedToolCalls.push({
					toolCallId: event.id,
					toolName: event.name,
					parameters: event.parameters,
				});
				break;

			case "tool_call_blocked":
				// The parser stopped at a call the policy rejects by name. Queue it
				// with empty parameters: dispatch runs the same name-only checks
				// before validating arguments, so it reports the real block reason
				// through the normal card/hook/tool_result path.
				stopThinking();
				accumulatedToolCalls.push({
					toolCallId: event.id,
					toolName: event.name,
					parameters: {},
				});
				cutOff = true;
				break;

			case "message_end":
				usageReported = true;
				inputTokens = event.inputTokens;
				outputTokens = event.outputTokens;
				cache = event.cache;
				log.debug("processStream message_end", {
					inputTokens,
					outputTokens,
					cache,
					toolCallCount: accumulatedToolCalls.length,
				});
				break;

			case "error":
				stopThinking();
				return {
					type: "error",
					error: event.message,
					details: event.details,
					code: event.code,
					retryable: event.retryable,
					text: textContent,
					contentEl,
					inputTokens,
					outputTokens,
					...(cache ? { cache } : {}),
				};

			case "cancelled":
				stopThinking();
				return {
					type: "cancelled",
					text: event.text,
					thinking: thinkingContent,
					thinkingDurationMs,
					thinkingTokens,
					inputTokens,
					outputTokens,
					...(cache ? { cache } : {}),
					contentEl,
				};

			default:
				assertUnreachable(event);
		}
	}

	// Stream ended normally. Stop any still-running thinking timer (covers
	// hidden-thinking-only turns that emit no text and no tool calls).
	stopThinking();

	// A cut-off stream never reaches the provider's usage report, but the
	// request was still billed — record estimates instead of zeros.
	if (cutOff && !usageReported) {
		inputTokens = estimateInputTokens?.() ?? 0;
		outputTokens = estimateCutOffOutputTokens(textContent, thinkingContent, accumulatedToolCalls);
	}

	// If we accumulated tool calls, return them all
	if (accumulatedToolCalls.length > 0) {
		return {
			type: "tool_calls",
			calls: accumulatedToolCalls,
			...(cutOff ? { cutOff: true as const } : {}),
			text: textContent,
			thinking: thinkingContent,
			thinkingDurationMs,
			thinkingTokens,
			inputTokens,
			outputTokens,
			...(cache ? { cache } : {}),
			contentEl,
		};
	}

	return {
		type: "text",
		text: textContent,
		thinking: thinkingContent,
		thinkingDurationMs,
		thinkingTokens,
		inputTokens,
		outputTokens,
		...(cache ? { cache } : {}),
		contentEl,
	};
}

/**
 * Convert internal Message objects to ChatMessage format for the provider.
 *
 * Handles role mapping, tool call coalescing, synthetic result injection
 * for orphaned tool_calls, and pre-tool-call text absorption.
 */
export function toChatMessages(messages: Message[], systemPrompt: string, systemCachePrefixLength?: number): ChatMessage[] {
	const chatMessages: ChatMessage[] = [];

	for (const msg of messages) {
		switch (msg.role) {
			case "system":
				chatMessages.push({
					role: "system",
					content: systemPrompt,
					...(systemCachePrefixLength !== undefined && { cache_prefix_length: systemCachePrefixLength }),
				});
				break;

			case "user":
				chatMessages.push({
					role: "user",
					content: msg.content,
				});
				break;

			case "assistant": {
				// Defensive: skip assistant messages with blank content.
				// Providers like Bedrock reject empty text fields. This can
				// happen if a response is cancelled before any text arrives.
				const assistantText = typeof msg.content === "string"
					? msg.content
					: (() => { throw new Error("Expected string content for assistant message"); })();
				if (!assistantText.trim()) {
					log.warn("Skipping assistant message with empty content", { id: msg.id });
					break;
				}
				chatMessages.push({
					role: "assistant",
					content: assistantText,
				});
				break;
			}

			case "tool_call":
				if (msg.tool_call) {
					chatMessages.push({
						role: "tool_call",
						content: "",
						tool_calls: [
							{
								// Use the provider-assigned ID (e.g., Bedrock toolUseId) when
								// available; fall back to the message UUID for other providers.
								id: msg.tool_call.id ?? msg.id,
								tool_name: msg.tool_call.tool_name,
								parameters: msg.tool_call.parameters,
							},
						],
					});
				}
				break;

			case "tool_result":
				if (msg.tool_result) {
					const resultStr = typeof msg.tool_result.result === "string"
						? msg.tool_result.result
						: JSON.stringify(msg.tool_result.result);

					chatMessages.push({
						role: "tool_result",
						content: "",
						tool_results: [
							{
								// Must match the tool_calls[].id used above for the same call.
								tool_call_id: msg.tool_result.tool_call_id ?? msg.id,
								tool_name: msg.tool_result.tool_name,
								result: resultStr || msg.tool_result.error || "",
								is_error: !msg.tool_result.success,
								...(msg.tool_result.content_blocks?.length ? { content_blocks: msg.tool_result.content_blocks } : {}),
							},
						],
					});
				}
				break;

			case "extension_block": {
				const wireText = getWireText(msg.content, moduleRegistry);
				if (wireText != null) {
					const source = msg.source_extension ?? "";
					const tagged = source
						? `<notor-ext source="${source}">${wireText}</notor-ext>`
						: `<notor-ext>${wireText}</notor-ext>`;
					chatMessages.push({ role: "user", content: tagged });
				}
				// null → drop entirely (zero wire tokens)
				break;
			}

			case "error":
				// Error records are diagnostic-only — never replayed to the LLM.
				break;

			default:
				assertUnreachable(msg.role);
		}
	}

	// Safety net: ensure every tool_call has a matching tool_result.
	// Providers (Bedrock, Anthropic) reject conversations where a tool_use
	// block is not immediately followed by a tool_result block.
	//
	// With grouped ordering (Phase 2), consecutive tool_calls are followed
	// by consecutive tool_results:
	//   [tool_call_A, tool_call_B, tool_result_A, tool_result_B]
	// We scan each run of tool_calls, collect the subsequent tool_results,
	// and match by tool_call_id.  Unmatched tool_calls get synthetic results.
	const repaired: ChatMessage[] = [];
	let i = 0;
	while (i < chatMessages.length) {
		const msg = chatMessages[i]!;

		// Standalone orphaned tool_result: a tool_result reached here without a
		// preceding tool_call run (its originating call was truncated/compacted
		// away). Drop it — Bedrock/Anthropic reject a tool_result with no
		// matching tool_use, and the model never saw the call it answers.
		if (msg.role === "tool_result" && msg.tool_results?.length) {
			for (const tr of msg.tool_results) {
				log.warn("Dropped orphaned tool_result (no preceding tool_call)", {
					toolName: tr.tool_name,
					toolCallId: tr.tool_call_id,
				});
			}
			i++;
			continue;
		}

		// Not a tool_call — pass through
		if (msg.role !== "tool_call" || !msg.tool_calls?.length) {
			repaired.push(msg);
			i++;
			continue;
		}

		// Collect the run of consecutive tool_call messages
		const toolCallRun: ChatMessage[] = [];
		while (i < chatMessages.length && chatMessages[i]!.role === "tool_call" && chatMessages[i]!.tool_calls?.length) {
			toolCallRun.push(chatMessages[i]!);
			i++;
		}

		// Collect the run of consecutive tool_result messages that follow
		const toolResultRun: ChatMessage[] = [];
		while (i < chatMessages.length && chatMessages[i]!.role === "tool_result" && chatMessages[i]!.tool_results?.length) {
			toolResultRun.push(chatMessages[i]!);
			i++;
		}

		// Build a set of tool_call_ids that have matching results
		const matchedIds = new Set(
			toolResultRun.flatMap((r) => r.tool_results!.map((tr) => tr.tool_call_id))
		);

		// Build the set of tool_call_ids actually present in this run, so we can
		// drop orphaned result blocks (a result whose call was truncated, e.g.
		// only part of a parallel batch survived). An orphan would otherwise
		// make the coalesced tool_result turn carry more blocks than the
		// tool_call turn → Bedrock "toolResult blocks exceed toolUse blocks".
		const callIds = new Set(
			toolCallRun.flatMap((tc) => tc.tool_calls!.map((tcData) => tcData.id))
		);

		// Emit all tool_calls
		for (const tc of toolCallRun) {
			repaired.push(tc);
		}

		// Emit existing tool_results, dropping any orphaned result blocks
		// whose tool_call_id is not present in this run's calls.
		for (const tr of toolResultRun) {
			const kept = tr.tool_results!.filter((r) => callIds.has(r.tool_call_id));
			for (const dropped of tr.tool_results!) {
				if (!callIds.has(dropped.tool_call_id)) {
					log.warn("Dropped orphaned tool_result block (no matching tool_call in run)", {
						toolName: dropped.tool_name,
						toolCallId: dropped.tool_call_id,
					});
				}
			}
			if (kept.length === tr.tool_results!.length) {
				repaired.push(tr);
			} else if (kept.length > 0) {
				repaired.push({ ...tr, tool_results: kept });
			}
			// else: all blocks orphaned → skip the message entirely
		}

		// Inject synthetic results for any unmatched tool_calls
		for (const tc of toolCallRun) {
			for (const tcData of tc.tool_calls!) {
				if (!matchedIds.has(tcData.id)) {
					repaired.push({
						role: "tool_result",
						content: "",
						tool_results: [
							{
								tool_call_id: tcData.id,
								tool_name: tcData.tool_name,
								result: "Tool call was cancelled by the user.",
								is_error: true,
							},
						],
					});
					log.warn("Injected synthetic tool_result for orphaned tool_call", {
						toolName: tcData.tool_name,
						toolCallId: tcData.id,
					});
				}
			}
		}
	}

	// Phase 3: Coalesce consecutive tool_call/tool_result messages into
	// single messages with arrays, matching the provider-expected format
	// (one assistant message with N tool_use blocks, one user message with
	// N tool_result blocks).
	const coalesced: ChatMessage[] = [];
	let j = 0;
	while (j < repaired.length) {
		const msg = repaired[j]!;

		if (msg.role === "tool_call" && msg.tool_calls?.length) {
			// Look back: if the preceding coalesced message is an assistant
			// message (pre-tool-call text + token carrier), absorb its content
			// into the coalesced tool_call message.
			let preToolCallText = "";
			const prev = coalesced[coalesced.length - 1];
			if (prev && prev.role === "assistant" && !prev.tool_calls) {
				preToolCallText = typeof prev.content === "string"
					? prev.content
					: (() => { throw new Error("Expected string content for assistant message"); })();
				coalesced.pop(); // absorb into the coalesced message
			}

			// Collect all consecutive tool_call entries
			const allToolCalls: ChatMessage["tool_calls"] = [];
			while (j < repaired.length && repaired[j]!.role === "tool_call" && repaired[j]!.tool_calls?.length) {
				allToolCalls.push(...repaired[j]!.tool_calls!);
				j++;
			}

			coalesced.push({
				role: "tool_call",
				content: preToolCallText,
				tool_calls: allToolCalls,
			});
			continue;
		}

		if (msg.role === "tool_result" && msg.tool_results?.length) {
			// Collect all consecutive tool_result entries
			const allToolResults: ChatMessage["tool_results"] = [];
			while (j < repaired.length && repaired[j]!.role === "tool_result" && repaired[j]!.tool_results?.length) {
				allToolResults.push(...repaired[j]!.tool_results!);
				j++;
			}

			coalesced.push({
				role: "tool_result",
				content: "",
				tool_results: allToolResults,
			});
			continue;
		}

		coalesced.push(msg);
		j++;
	}

	// Phase 4: Consecutive same-role coalescing pass.
	// Merges adjacent messages with the same role (no tool_calls/tool_results).
	// Addresses extension_block adjacency AND the pre-existing hook-injection
	// alternation bug (Bedrock's strict alternation requirement).
	const final: ChatMessage[] = [];
	for (const msg of coalesced) {
		const prev = final[final.length - 1];
		if (
			prev &&
			prev.role === msg.role &&
			!prev.tool_calls &&
			!prev.tool_results &&
			!msg.tool_calls &&
			!msg.tool_results
		) {
			// Normalize both sides to ContentBlock[] and concatenate
			const aContent = typeof prev.content === "string"
				? [{ type: "text" as const, text: prev.content }]
				: prev.content;
			const bContent = typeof msg.content === "string"
				? [{ type: "text" as const, text: msg.content }]
				: msg.content;
			prev.content = [...aContent, ...bContent];
		} else {
			final.push({ ...msg });
		}
	}

	// Phase 5: Final wire-validation guard (belt-and-suspenders).
	// Every tool_result block must correlate to a tool_use block in the
	// immediately preceding tool_call turn, or Bedrock/Anthropic reject the
	// request ("toolResult blocks exceed toolUse blocks"). Phases 1–4 plus the
	// pair-aware truncation should make this unreachable; if an orphan slips
	// through, drop it here and log at error level to surface the regression.
	const validated: ChatMessage[] = [];
	for (let k = 0; k < final.length; k++) {
		const msg = final[k]!;
		if (msg.role !== "tool_result" || !msg.tool_results?.length) {
			validated.push(msg);
			continue;
		}
		const prev = validated[validated.length - 1];
		const callIds = prev?.role === "tool_call" && prev.tool_calls?.length
			? new Set(prev.tool_calls.map((tc) => tc.id))
			: new Set<string>();
		const kept = msg.tool_results.filter((tr) => callIds.has(tr.tool_call_id));
		for (const tr of msg.tool_results) {
			if (!callIds.has(tr.tool_call_id)) {
				log.error("Phase 5 guard dropped orphaned tool_result block (unreachable after upstream repair)", {
					toolName: tr.tool_name,
					toolCallId: tr.tool_call_id,
				});
			}
		}
		if (kept.length === msg.tool_results.length) {
			validated.push(msg);
		} else if (kept.length > 0) {
			validated.push({ ...msg, tool_results: kept });
		}
		// else: all blocks orphaned → drop the message entirely
	}

	log.info("ChatMessages built for provider", {
		totalCount: validated.length,
		firstRole: validated[0]?.role ?? "none",
		secondRole: validated[1]?.role ?? "none",
		lastRole: validated[validated.length - 1]?.role ?? "none",
		roles: validated.map((m) => m.role),
	});

	return validated;
}

/**
 * Extract messages that follow the last assistant turn.
 *
 * These are "pending" messages the LLM hasn't responded to yet (typically
 * the current user message, or tool_call + tool_result during a tool loop).
 * They must be re-appended after compaction so the conversation ends on a
 * user turn, as required by providers like Bedrock that reject assistant
 * message prefill.
 */
export function extractPendingMessages(messages: Message[]): Message[] {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "assistant") {
			return messages.slice(i + 1);
		}
	}
	// No prior assistant response — all messages are pending
	return [...messages];
}

/**
 * Estimate one request's cost from its token usage — cache reads and writes
 * and long-context tiers included (see providers/pricing.ts).
 *
 * A user pricing override for the model replaces the bundled pricing
 * entirely; otherwise the bundled schedule applies. Returns null when the
 * model has no pricing.
 *
 * Price each request separately: tiers depend on one request's input, so
 * pricing summed totals would put every multi-turn run in the top tier.
 */
export function calculateCost(
	usage: TokenUsage,
	modelId: string,
	settings: NotorSettings,
): number | null {
	const override = settings.model_pricing[modelId];
	const schedule = override ? scheduleFromOverride(override) : getBundledPricing(modelId);
	return schedule ? priceRequest(schedule, usage) : null;
}

/** The TokenUsage of a stream result (its token counts plus any cache activity). */
export function usageOf(result: { inputTokens: number; outputTokens: number; cache?: CacheUsage }): TokenUsage {
	return { input_tokens: result.inputTokens, output_tokens: result.outputTokens, ...result.cache };
}
