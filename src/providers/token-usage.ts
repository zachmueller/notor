/**
 * Normalized token usage, including prompt-cache activity.
 *
 * Providers report cache activity in different shapes; each provider maps its
 * wire usage through one of the `from*Usage` helpers here so everything
 * downstream (cost estimation, budgets, persisted messages) sees one shape:
 *
 * - `input_tokens` is the TOTAL prompt size: uncached + cache read + cache
 *   write. Bedrock and Anthropic report only the uncached remainder in their
 *   own `inputTokens`/`input_tokens`, so reading that field alone under-counts
 *   any cached request (a 14K-token cached GPT prompt on Bedrock reports
 *   `inputTokens: 2`). OpenAI's `prompt_tokens` is already the total.
 * - `cache_read_tokens` and `cache_writes` are subsets of `input_tokens`.
 * - A cache write's TTL is normalized to minutes (`"5m"` → 5, `"1h"` → 60) so
 *   pricing can key on it without caring how a provider spells the duration.
 *   Writes whose TTL the provider doesn't report carry no `ttl_minutes`.
 */

/** Tokens written to the prompt cache under one TTL. */
export interface CacheWrite {
	/** Cache lifetime in minutes; undefined when the provider doesn't report it. */
	ttl_minutes?: number;
	tokens: number;
}

/** Prompt-cache activity for one request (all counts are part of input_tokens). */
export interface CacheUsage {
	cache_read_tokens?: number;
	cache_writes?: CacheWrite[];
}

/** One request's token usage. `input_tokens` is the total prompt size. */
export interface TokenUsage extends CacheUsage {
	input_tokens: number;
	output_tokens: number;
}

/**
 * Parse a provider TTL string into minutes. Accepts `"5m"`, `"1h"`, `"30m"`,
 * `"3600s"`, and bare numbers of seconds. Returns undefined if unparseable.
 */
export function parseTtlMinutes(ttl: string | number | null | undefined): number | undefined {
	if (ttl == null) return undefined;
	if (typeof ttl === "number") return ttl > 0 ? ttl / 60 : undefined;
	const match = /^\s*(\d+(?:\.\d+)?)\s*([smhd]?)\s*$/i.exec(ttl);
	if (!match) return undefined;
	const value = Number(match[1]);
	if (!(value > 0)) return undefined;
	switch ((match[2] ?? "").toLowerCase()) {
		case "m": return value;
		case "h": return value * 60;
		case "d": return value * 60 * 24;
		default: return value / 60; // "s" or bare number = seconds
	}
}

/** Sum of all cache-write tokens in a usage record. */
export function cacheWriteTokens(usage: CacheUsage): number {
	return (usage.cache_writes ?? []).reduce((sum, w) => sum + w.tokens, 0);
}

/** Tokens billed at the plain input rate (total minus cache reads and writes). */
export function uncachedInputTokens(usage: TokenUsage): number {
	return Math.max(0, usage.input_tokens - (usage.cache_read_tokens ?? 0) - cacheWriteTokens(usage));
}

/** Drop empty cache fields so usage without caching stays `{input, output}`. */
function withCache(base: TokenUsage, read: number, writes: CacheWrite[]): TokenUsage {
	const usage: TokenUsage = { ...base };
	if (read > 0) usage.cache_read_tokens = read;
	const nonEmpty = writes.filter((w) => w.tokens > 0);
	if (nonEmpty.length > 0) usage.cache_writes = nonEmpty;
	return usage;
}

/** Bedrock Converse `TokenUsage` (only the fields we read). */
export interface BedrockWireUsage {
	inputTokens?: number;
	outputTokens?: number;
	cacheReadInputTokens?: number;
	cacheWriteInputTokens?: number;
	cacheDetails?: Array<{ ttl?: string; inputTokens?: number }>;
}

/**
 * Bedrock Converse: `inputTokens` excludes cache reads and writes, which come
 * separately; `cacheDetails` breaks writes down by TTL when the model reports
 * it (Claude does; implicit caching on GPT models reports a write total only).
 */
export function fromBedrockUsage(u: BedrockWireUsage): TokenUsage {
	const uncached = u.inputTokens ?? 0;
	const read = u.cacheReadInputTokens ?? 0;
	const writeTotal = u.cacheWriteInputTokens ?? 0;
	const writes: CacheWrite[] = [];
	let attributed = 0;
	for (const detail of u.cacheDetails ?? []) {
		const tokens = detail.inputTokens ?? 0;
		if (tokens <= 0) continue;
		writes.push({ ttl_minutes: parseTtlMinutes(detail.ttl), tokens });
		attributed += tokens;
	}
	// Any write tokens the TTL breakdown doesn't cover are an unattributed write.
	if (writeTotal > attributed) writes.push({ tokens: writeTotal - attributed });
	return withCache(
		{ input_tokens: uncached + read + Math.max(writeTotal, attributed), output_tokens: u.outputTokens ?? 0 },
		read,
		writes,
	);
}

/** Anthropic Messages API `usage` (message_start / message_delta). */
export interface AnthropicWireUsage {
	input_tokens?: number;
	output_tokens?: number;
	cache_read_input_tokens?: number | null;
	cache_creation_input_tokens?: number | null;
	cache_creation?: {
		ephemeral_5m_input_tokens?: number | null;
		ephemeral_1h_input_tokens?: number | null;
	} | null;
}

/**
 * Anthropic Messages API: `input_tokens` is the uncached remainder;
 * `cache_creation` splits writes into the 5-minute and 1-hour buckets.
 */
export function fromAnthropicUsage(u: AnthropicWireUsage, outputTokens = u.output_tokens ?? 0): TokenUsage {
	const uncached = u.input_tokens ?? 0;
	const read = u.cache_read_input_tokens ?? 0;
	const writeTotal = u.cache_creation_input_tokens ?? 0;
	const w5 = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
	const w60 = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
	const writes: CacheWrite[] = [
		{ ttl_minutes: 5, tokens: w5 },
		{ ttl_minutes: 60, tokens: w60 },
	];
	if (writeTotal > w5 + w60) writes.push({ tokens: writeTotal - w5 - w60 });
	return withCache(
		{ input_tokens: uncached + read + Math.max(writeTotal, w5 + w60), output_tokens: outputTokens },
		read,
		writes,
	);
}

/** OpenAI-compatible `usage` (chat completions). */
export interface OpenAIWireUsage {
	prompt_tokens?: number;
	completion_tokens?: number;
	prompt_tokens_details?: { cached_tokens?: number | null } | null;
}

/**
 * OpenAI-compatible: `prompt_tokens` already includes cached tokens;
 * `prompt_tokens_details.cached_tokens` is the cache-read subset. Chat
 * Completions doesn't report cache writes.
 */
export function fromOpenAIUsage(u: OpenAIWireUsage): TokenUsage {
	const input = u.prompt_tokens ?? 0;
	const read = Math.min(input, u.prompt_tokens_details?.cached_tokens ?? 0);
	return withCache({ input_tokens: input, output_tokens: u.completion_tokens ?? 0 }, read, []);
}
