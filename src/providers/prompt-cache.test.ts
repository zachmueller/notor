import { afterEach, describe, expect, it } from "vitest";
import type { App } from "obsidian";
import {
	isPromptCachingRejected,
	presetPromptCaching,
	resetPromptCachingRejections,
	resolvePromptCaching,
	splitSystemText,
} from "./prompt-cache";
import { BedrockProvider } from "./bedrock-provider";
import { addAnthropicCacheControl } from "./anthropic-provider";
import type { ChatMessage, SendMessageOptions, ToolDefinition } from "./provider";

describe("prompt caching settings", () => {
	it("resolves request override > provider setting > 5m default", () => {
		expect(resolvePromptCaching(undefined, undefined)).toBe("5m");
		expect(resolvePromptCaching("1h", undefined)).toBe("1h");
		expect(resolvePromptCaching("1h", "off")).toBe("off");
	});

	it("reads a preset's override by name, treating null as 'use the provider setting'", () => {
		const presets = [
			{ name: "tiny", prompt_caching: "off" as const },
			{ name: "large", prompt_caching: null },
			{ name: "medium" },
		];
		expect(presetPromptCaching("tiny", presets)).toBe("off");
		expect(presetPromptCaching("large", presets)).toBeUndefined();
		expect(presetPromptCaching("medium", presets)).toBeUndefined();
		expect(presetPromptCaching(null, presets)).toBeUndefined();
	});

	it("splits system text only at a real interior boundary", () => {
		expect(splitSystemText("stable|volatile", 7)).toEqual(["stable|", "volatile"]);
		expect(splitSystemText("all stable", undefined)).toEqual(["all stable"]);
		expect(splitSystemText("all stable", 10)).toEqual(["all stable"]);
		expect(splitSystemText("x", 0)).toEqual(["x"]);
	});
});

const TOOLS: ToolDefinition[] = [
	{ name: "read_note", description: "Read a note.", input_schema: { type: "object", properties: {} } },
];
const MESSAGES: ChatMessage[] = [
	{ role: "system", content: "Base prompt. <auto-context>a.md</auto-context>", cache_prefix_length: 13 },
	{ role: "user", content: "Read a.md" },
	{ role: "tool_call", content: "", tool_calls: [{ id: "t1", tool_name: "read_note", parameters: {} }] },
	{ role: "tool_result", content: "", tool_results: [{ tool_call_id: "t1", tool_name: "read_note", result: "hello", is_error: false }] },
];

/** Run Bedrock sendMessage and capture the Converse input it would send. */
async function bedrockInput(
	options: Partial<SendMessageOptions> & { model: string },
	config: Record<string, unknown> = {},
	send?: () => Promise<unknown>,
): Promise<{ input: Record<string, unknown>; thrown?: unknown }> {
	const provider = new BedrockProvider({ id: "t", region: "us-east-1", ...config } as never, {} as App);
	let input: Record<string, unknown> = {};
	(provider as unknown as { sendWithCredentialRetry: unknown }).sendWithCredentialRetry = (
		_client: unknown,
		makeCommand: () => { input: Record<string, unknown> },
	) => {
		input = makeCommand().input;
		return send ? send() : Promise.resolve({ stream: [] });
	};
	try {
		for await (const _ of provider.sendMessage(MESSAGES, TOOLS, options)) { /* drain */ }
		return { input };
	} catch (thrown) {
		return { input, thrown };
	}
}

describe("Bedrock cache points", () => {
	afterEach(() => resetPromptCachingRejections());

	it("caches tools, the stable system prefix and the conversation tail for Claude (default 5m)", async () => {
		const { input } = await bedrockInput({ model: "us.anthropic.claude-sonnet-5-5" });
		const point = { cachePoint: { type: "default", ttl: "5m" } };
		expect(input.system).toEqual([{ text: "Base prompt. " }, point, { text: "<auto-context>a.md</auto-context>" }]);
		const tools = (input.toolConfig as { tools: unknown[] }).tools;
		expect(tools[tools.length - 1]).toEqual(point);
		const messages = input.messages as Array<{ content: unknown[] }>;
		const tail = messages[messages.length - 1]!.content;
		expect(tail[tail.length - 1]).toEqual(point);
	});

	it("uses the 1-hour TTL from the provider setting, and a preset override wins", async () => {
		const hour = await bedrockInput({ model: "us.anthropic.claude-sonnet-5-5" }, { prompt_caching: "1h" });
		expect((hour.input.system as unknown[])[1]).toEqual({ cachePoint: { type: "default", ttl: "1h" } });
		const off = await bedrockInput({ model: "us.anthropic.claude-sonnet-5-5", prompt_caching: "off" }, { prompt_caching: "1h" });
		expect(JSON.stringify(off.input)).not.toContain("cachePoint");
	});

	it("never adds cache points for non-Claude models", async () => {
		const { input } = await bedrockInput({ model: "us.openai.gpt-6.2-sol" });
		expect(JSON.stringify(input)).not.toContain("cachePoint");
		expect(input.system).toEqual([{ text: "Base prompt. " }, { text: "<auto-context>a.md</auto-context>" }]);
	});

	it("stops sending cache points for a model after Bedrock rejects them", async () => {
		const reject = () => {
			const e = new Error("Malformed input request: cachePoint is not supported for this model.");
			e.name = "ValidationException";
			return Promise.reject(e);
		};
		const first = await bedrockInput({ model: "us.anthropic.claude-old" }, {}, reject);
		expect(String((first.thrown as Error).message)).toMatch(/stop requesting it/);
		expect(isPromptCachingRejected("us.anthropic.claude-old")).toBe(true);
		const second = await bedrockInput({ model: "us.anthropic.claude-old" });
		expect(JSON.stringify(second.input)).not.toContain("cachePoint");
	});
});

describe("Anthropic cache_control", () => {
	it("marks the last tool, the stable system block and the last content block", () => {
		const body: Record<string, unknown> = {
			system: "Base prompt. <auto-context/>",
			tools: [{ name: "a" }, { name: "b" }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "hi" }] },
				{ role: "assistant", content: "ok" },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] },
			],
		};
		addAnthropicCacheControl(body, 13, "1h");
		const cc = { type: "ephemeral", ttl: "1h" };
		expect(body.tools).toEqual([{ name: "a" }, { name: "b", cache_control: cc }]);
		expect(body.system).toEqual([
			{ type: "text", text: "Base prompt. ", cache_control: cc },
			{ type: "text", text: "<auto-context/>" },
		]);
		const messages = body.messages as Array<{ content: unknown }>;
		expect(messages[2]!.content).toEqual([{ type: "tool_result", tool_use_id: "t", content: "x", cache_control: cc }]);
		expect(messages[0]!.content).toEqual([{ type: "text", text: "hi" }]);
	});

	it("caches the whole system prompt when no prefix is given, and wraps a string tail", () => {
		const body: Record<string, unknown> = { system: "All stable.", messages: [{ role: "user", content: "hello" }] };
		addAnthropicCacheControl(body, undefined, "5m");
		const cc = { type: "ephemeral", ttl: "5m" };
		expect(body.system).toEqual([{ type: "text", text: "All stable.", cache_control: cc }]);
		expect((body.messages as Array<{ content: unknown }>)[0]!.content).toEqual([{ type: "text", text: "hello", cache_control: cc }]);
	});
});
