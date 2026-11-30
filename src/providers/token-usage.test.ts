import { describe, expect, it } from "vitest";
import {
	cacheWriteTokens,
	fromAnthropicUsage,
	fromBedrockUsage,
	fromOpenAIUsage,
	parseTtlMinutes,
	uncachedInputTokens,
} from "./token-usage";

describe("parseTtlMinutes", () => {
	it.each([
		["5m", 5],
		["1h", 60],
		["60m", 60],
		["30m", 30],
		["3600s", 60],
		["1d", 1440],
		[300, 5],
	] as const)("parses %s", (ttl, minutes) => {
		expect(parseTtlMinutes(ttl)).toBe(minutes);
	});

	it("returns undefined for missing or unparseable values", () => {
		expect(parseTtlMinutes(undefined)).toBeUndefined();
		expect(parseTtlMinutes("forever")).toBeUndefined();
		expect(parseTtlMinutes("0m")).toBeUndefined();
	});
});

// Fixtures are verbatim Bedrock Converse usage blocks from live probes (2026-12).
describe("fromBedrockUsage", () => {
	it("passes through a request with no caching", () => {
		const usage = fromBedrockUsage({
			inputTokens: 19833, outputTokens: 4, cacheReadInputTokens: 0, cacheWriteInputTokens: 0,
		});
		expect(usage).toEqual({ input_tokens: 19833, output_tokens: 4 });
	});

	it("counts a Claude cachePoint write (with TTL detail) in the total", () => {
		const usage = fromBedrockUsage({
			inputTokens: 14, outputTokens: 4, cacheReadInputTokens: 0, cacheWriteInputTokens: 19819,
			cacheDetails: [{ ttl: "5m", inputTokens: 19819 }],
		});
		expect(usage).toEqual({
			input_tokens: 19833, output_tokens: 4,
			cache_writes: [{ ttl_minutes: 5, tokens: 19819 }],
		});
		expect(uncachedInputTokens(usage)).toBe(14);
	});

	it("maps a 1-hour write to 60 minutes", () => {
		const usage = fromBedrockUsage({
			inputTokens: 14, outputTokens: 1, cacheWriteInputTokens: 19824,
			cacheDetails: [{ ttl: "1h", inputTokens: 19824 }],
		});
		expect(usage.cache_writes).toEqual([{ ttl_minutes: 60, tokens: 19824 }]);
	});

	it("counts a cache read in the total", () => {
		const usage = fromBedrockUsage({
			inputTokens: 14, outputTokens: 4, cacheReadInputTokens: 19819, cacheWriteInputTokens: 0,
		});
		expect(usage).toEqual({ input_tokens: 19833, output_tokens: 4, cache_read_tokens: 19819 });
	});

	it("keeps an implicit GPT cache write with no TTL as unattributed", () => {
		// GPT-6.1 Terra: Bedrock reports inputTokens=2 for a 14,425-token prompt.
		const usage = fromBedrockUsage({
			inputTokens: 2, outputTokens: 5, cacheReadInputTokens: 0, cacheWriteInputTokens: 14423,
		});
		expect(usage).toEqual({ input_tokens: 14425, output_tokens: 5, cache_writes: [{ tokens: 14423 }] });
	});

	it("splits a write total the TTL breakdown only partly covers", () => {
		const usage = fromBedrockUsage({
			inputTokens: 10, outputTokens: 1, cacheWriteInputTokens: 300,
			cacheDetails: [{ ttl: "1h", inputTokens: 200 }],
		});
		expect(usage.cache_writes).toEqual([{ ttl_minutes: 60, tokens: 200 }, { tokens: 100 }]);
		expect(cacheWriteTokens(usage)).toBe(300);
		expect(usage.input_tokens).toBe(310);
	});
});

describe("fromAnthropicUsage", () => {
	it("adds cache reads and creation to the uncached input", () => {
		const usage = fromAnthropicUsage({
			input_tokens: 50, output_tokens: 9, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0,
		});
		expect(usage).toEqual({ input_tokens: 1050, output_tokens: 9, cache_read_tokens: 1000 });
	});

	it("treats a creation total without a TTL split as unattributed", () => {
		const usage = fromAnthropicUsage({ input_tokens: 5, cache_creation_input_tokens: 400 }, 2);
		expect(usage).toEqual({ input_tokens: 405, output_tokens: 2, cache_writes: [{ tokens: 400 }] });
	});
});

describe("fromOpenAIUsage", () => {
	it("treats cached_tokens as a subset of prompt_tokens", () => {
		const usage = fromOpenAIUsage({
			prompt_tokens: 2000, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1536 },
		});
		expect(usage).toEqual({ input_tokens: 2000, output_tokens: 30, cache_read_tokens: 1536 });
		expect(uncachedInputTokens(usage)).toBe(464);
	});

	it("handles servers that omit prompt_tokens_details", () => {
		expect(fromOpenAIUsage({ prompt_tokens: 12, completion_tokens: 3 })).toEqual({ input_tokens: 12, output_tokens: 3 });
	});
});
