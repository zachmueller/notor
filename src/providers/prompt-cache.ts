/**
 * Prompt caching for Claude models (Bedrock `cachePoint`, Anthropic
 * `cache_control`).
 *
 * Notor places up to three cache breakpoints per request, in prefix order:
 *   1. after the tool definitions,
 *   2. after the stable part of the system prompt (before the auto-context,
 *      vault-rule and task sections, which change between requests),
 *   3. at the end of the conversation, so the next request in a tool loop or
 *      chat reads everything up to here from the cache.
 * A change to the volatile system sections only re-writes what follows (2);
 * prompts shorter than the model's minimum cacheable size are simply not
 * cached (no error). Cost tracking prices whatever the provider reports, so it
 * never depends on these settings.
 */

import type { PromptCachingMode } from "../types";

/** Used when neither the request nor the provider sets a mode. */
export const DEFAULT_PROMPT_CACHING: PromptCachingMode = "5m";

/** Cache lifetimes Bedrock and the Anthropic API accept (2026-12). */
export const PROMPT_CACHE_TTLS = ["5m", "1h"] as const;

/** The mode for one request: request override > provider setting > default. */
export function resolvePromptCaching(
	providerSetting: PromptCachingMode | undefined,
	requestOverride: PromptCachingMode | undefined,
): PromptCachingMode {
	return requestOverride ?? providerSetting ?? DEFAULT_PROMPT_CACHING;
}

/**
 * A preset's caching override by name, or undefined to use the provider's
 * setting. Reads the preset's current definition.
 */
export function presetPromptCaching(
	presetName: string | null | undefined,
	presets: ReadonlyArray<{ name: string; prompt_caching?: PromptCachingMode | null }>,
): PromptCachingMode | undefined {
	if (!presetName) return undefined;
	return presets.find((p) => p.name === presetName)?.prompt_caching ?? undefined;
}

/**
 * Split system text at its stable prefix. Returns `[text]` when there's no
 * usable split (no prefix, or the whole text is stable).
 */
export function splitSystemText(text: string, prefixLength: number | undefined): [string] | [string, string] {
	if (prefixLength === undefined || prefixLength <= 0 || prefixLength >= text.length) return [text];
	return [text.slice(0, prefixLength), text.slice(prefixLength)];
}

// Models whose provider rejected a cache breakpoint this session — caching is
// skipped for them until reload, mirroring the 1M-beta rejection handling.
const rejected = new Set<string>();

export function recordPromptCachingRejected(modelId: string): void {
	rejected.add(modelId);
}

export function isPromptCachingRejected(modelId: string): boolean {
	return rejected.has(modelId);
}

/** Test hook. */
export function resetPromptCachingRejections(): void {
	rejected.clear();
}
