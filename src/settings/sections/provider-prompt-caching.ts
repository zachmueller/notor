/**
 * "Prompt caching" dropdown shared by the Bedrock and Anthropic provider
 * sections.
 */

import { Setting } from "obsidian";
import type { LLMProviderConfig, PromptCachingMode } from "../../types";
import { DEFAULT_PROMPT_CACHING } from "../../providers/prompt-cache";
import { updateProvider } from "../helpers";
import type { SettingsContext } from "./context";

/** Dropdown labels for each mode, in display order. */
export const PROMPT_CACHING_OPTIONS: ReadonlyArray<[PromptCachingMode, string]> = [
	["5m", "5 minutes"],
	["1h", "1 hour"],
	["off", "Off"],
];

/** Render the "Prompt caching" setting for a Claude-capable provider. */
export function renderPromptCachingSetting(
	containerEl: HTMLElement,
	provider: LLMProviderConfig,
	ctx: SettingsContext,
	extraNote = "",
): void {
	new Setting(containerEl)
		.setName("Prompt caching")
		.setDesc(
			"Claude models reuse the tool list, system prompt and conversation from the previous request, " +
				"so repeated input costs a fraction of the normal price. Writing to the cache costs more than " +
				"normal input: 1.25× for 5 minutes, 2× for 1 hour. Choose 1 hour if you often wait more than " +
				"5 minutes between messages." + extraNote
		)
		.addDropdown((dropdown) => {
			for (const [value, label] of PROMPT_CACHING_OPTIONS) {
				dropdown.addOption(value, label);
			}
			dropdown.setValue(provider.prompt_caching ?? DEFAULT_PROMPT_CACHING);
			dropdown.onChange(async (value) => {
				provider.prompt_caching = value as PromptCachingMode;
				updateProvider(ctx.settings, provider);
				await ctx.saveSettings();
			});
		});
}
