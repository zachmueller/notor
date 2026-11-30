/**
 * Notor settings type definitions.
 *
 * All interfaces and types used by the settings module. Settings are
 * persisted via Obsidian's loadData/saveData mechanism. Credentials
 * are stored separately in Obsidian's SecretStorage.
 *
 * @see specs/01-mvp/data-model.md — Plugin Settings table
 */

import type { ConversationMode, LLMProviderConfig, ModelPreset, VaultEventHookConfig } from "../types";
import type { McpServerConfig } from "../mcp/mcp-types";
import type { LogLevel } from "../utils/logger";
import type { ModelLimitsCache } from "../providers/model-limits";
import type { PathScopeRule } from "./path-scoping";

// ---------------------------------------------------------------------------
// Settings interface
// ---------------------------------------------------------------------------

/**
 * One set of user-entered rates (USD per 1K tokens). Blank cache fields fall
 * back to multiples of `input` — see providers/pricing.ts.
 */
export interface ModelPricingRates {
	input: number;
	output: number;
	/** Cache-read rate. */
	cache_read?: number;
	/** Default cache-write rate (writes with no reported TTL, and TTLs ≤ 5 min). */
	cache_write?: number;
	/** Cache-write rates keyed by TTL in minutes, e.g. `{ "5": 0.00375, "60": 0.006 }`. */
	cache_write_by_ttl?: Record<string, number>;
}

/** A long-context tier: the whole request bills at these rates above `above` input tokens. */
export interface ModelPricingTier extends ModelPricingRates {
	above: number;
}

/**
 * Per-model pricing override (cost per 1K tokens). When set it REPLACES the
 * bundled pricing for that model entirely — base, cache rates and tiers.
 */
export interface ModelPricing extends ModelPricingRates {
	tiers?: ModelPricingTier[];
}

// ---------------------------------------------------------------------------
// Hook configuration interfaces
// ---------------------------------------------------------------------------

/** A single lifecycle hook — shell command tied to an event. */
export interface Hook {
	/** Unique identifier (UUID). */
	id: string;
	/** Lifecycle event this hook fires on. */
	event: HookEvent;
	/** Shell command to execute (for execute_command action). */
	command: string;
	/** Human-readable label (optional; falls back to command or workflow_path). */
	label: string;
	/** Whether this hook is active. */
	enabled: boolean;
	/**
	 * Action type for this hook. Defaults to "execute_command" for backward
	 * compatibility with hooks created before F-004.
	 *
	 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-001, F-004
	 */
	action_type?: "execute_command" | "run_workflow" | "run_circuit" | "run_orchestration";
	/**
	 * Vault-relative workflow path (required when action_type is "run_workflow").
	 *
	 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-001, F-004
	 */
	workflow_path?: string | null;
	/**
	 * Circuit name or circuit-directory path (required when action_type is
	 * "run_circuit"; gated on `circuits_enabled`, FR-119b). Read through
	 * `hookCircuitRef()`, which falls back to the legacy field.
	 */
	circuit?: string | null;
	/**
	 * @deprecated Legacy name of {@link circuit} (with `action_type:
	 * "run_orchestration"`). Migrated on load; still read as a fallback.
	 */
	orchestration_flow?: string | null;
}

/** Supported lifecycle hook event types. */
export type HookEvent = "pre_send" | "on_tool_call" | "on_tool_result" | "after_completion" | "on_approval_required";

/** Ordered lists of hooks grouped by lifecycle event. */
export interface HookConfig {
	pre_send: Hook[];
	on_tool_call: Hook[];
	on_tool_result: Hook[];
	after_completion: Hook[];
	on_approval_required: Hook[];
}

/** How much mid-turn progress voice mode speaks aloud. */
export type VoiceProgressVerbosity = "silent" | "needs_me" | "periodic" | "every_tool";

/** Notor plugin settings persisted via loadData/saveData. */
export interface NotorSettings {
	/** Vault-relative path for Notor-managed files. */
	notor_dir: string;

	/** Currently active provider type. */
	active_provider: string;

	/** Per-provider configurations. */
	providers: LLMProviderConfig[];

	/** Per-tool auto-approve settings. */
	auto_approve: Record<string, boolean>;

	/**
	 * Seconds to wait for manual tool approval before auto-skipping.
	 * 0 means no timeout (wait indefinitely). When a tool call times out,
	 * the AI receives an error and can proceed without user input.
	 */
	approval_timeout: number;

	/** Per-tool enabled/disabled state. Tools default to enabled when absent. */
	tool_enabled: Record<string, boolean>;

	/** Per-automation enabled/disabled state. Automations default to enabled when absent. */
	automation_enabled: Record<string, boolean>;

	/** Per-workflow enabled/disabled state. Workflows default to enabled when absent. */
	workflow_enabled: Record<string, boolean>;

	/**
	 * Per-flow scheduled-run enabled/disabled state, keyed by flow directory.
	 * Scheduled orchestration flows default to enabled when absent. Kept separate
	 * from `workflow_enabled` to avoid key collisions with workflow file paths.
	 */
	flow_enabled: Record<string, boolean>;

	/** Current Plan/Act mode. */
	mode: ConversationMode;

	/** Open notes in editor when AI reads/modifies them. */
	open_notes_on_access: boolean;

	/** Set opened notes as the active tab and give them editor focus. */
	focus_notes_on_access: boolean;

	/** Render <popover> tags in assistant messages as interactive superscript references. */
	enable_popover_references: boolean;

	/** Fire OS-native desktop notifications when a chat turn or background workflow completes (desktop only). */
	os_notifications_completion_enabled: boolean;

	/** Fire OS-native desktop notifications when the conversation blocks on the user (approval, diff, follow-up question; desktop only). */
	os_notifications_input_required_enabled: boolean;

	/** Only fire OS notifications when Obsidian is NOT the active OS application. */
	os_notifications_only_when_app_inactive: boolean;

	/** Whether multiple pending approvals collapse into one notification ("coalesce") or fire one each ("per_call"). */
	os_notifications_coalesce_approvals: "coalesce" | "per_call";

	/** Maximum number of lines the chat input auto-resizes to before capping. */
	chat_input_max_lines: number;

	/** Maximum height of the chat input as a percentage of the window height (0–100). */
	chat_input_max_height_pct: number;

	/** Chat history storage path (vault-relative). */
	history_path: string;

	/** Max total history size in MB. */
	history_max_size_mb: number;

	/** Max history age in days. */
	history_max_age_days: number;

	/** Checkpoint storage path (vault-relative). */
	checkpoint_path: string;

	/** Max checkpoints per conversation. */
	checkpoint_max_per_conversation: number;

	/** Max checkpoint age in days. */
	checkpoint_max_age_days: number;

	/** Per-model pricing (per 1K tokens), keyed by model ID. */
	model_pricing: Record<string, ModelPricing>;

	/**
	 * Per-model context window overrides (tokens), keyed by model ID.
	 * A bare ID applies to both the standard and 1M variants; an
	 * `{id}::1m` key applies to the 1M variant only. Wins over all
	 * built-in, API-reported, inferred and learned limits.
	 */
	model_context_overrides: Record<string, number>;

	/**
	 * Internal: context limits reported by provider model-list APIs,
	 * learned from overflow errors, and rejected 1M betas. Managed by
	 * `providers/model-limits.ts`; not user-editable.
	 */
	model_limits_cache: ModelLimitsCache;

	// -------------------------------------------------------------------
	// Phase 3: Auto-context settings
	// -------------------------------------------------------------------

	/** Enable open note paths auto-context. */
	auto_context_open_notes: boolean;

	/** Enable vault structure auto-context. */
	auto_context_vault_structure: boolean;

	/** Enable OS platform auto-context. */
	auto_context_os: boolean;

	// -------------------------------------------------------------------
	// Phase 3: Compaction settings
	// -------------------------------------------------------------------

	/** Fraction of context window that triggers auto-compaction (0–1). */
	compaction_threshold: number;

	/** Custom compaction system prompt (empty = use default). */
	compaction_prompt_override: string;

	// -------------------------------------------------------------------
	// Phase 3: fetch_webpage settings
	// -------------------------------------------------------------------

	/** HTTP request timeout in seconds. */
	fetch_webpage_timeout: number;

	/** Maximum raw download size in MB. */
	fetch_webpage_max_download_mb: number;

	/** Maximum output character count after conversion. */
	fetch_webpage_max_output_chars: number;

	/** Blocked domain patterns for fetch_webpage and web_search. */
	domain_denylist: string[];

	// -------------------------------------------------------------------
	// Phase 3: execute_command settings
	// -------------------------------------------------------------------

	/** Per-command timeout in seconds. */
	execute_command_timeout: number;

	/** Maximum command output character count. */
	execute_command_max_output_chars: number;

	/** When true, truncated tool output is written to a temp file for AI retrieval via read_file. */
	output_spillover_enabled: boolean;

	/** Character threshold at which tool output is spilled to a temp file (applies to all tools via the dispatcher). */
	output_spillover_threshold: number;

	/** Additional allowed working directory absolute paths. */
	execute_command_allowed_paths: string[];

	/** Custom shell executable (empty = platform default). */
	execute_command_shell: string;

	/** Custom shell launch arguments (empty = platform default). */
	execute_command_shell_args: string[];

	// -------------------------------------------------------------------
	// Phase 3: File attachment settings
	// -------------------------------------------------------------------

	/** File size in MB above which a confirmation dialog is shown. */
	external_file_size_threshold_mb: number;

	// -------------------------------------------------------------------
	// Phase 3: Hook settings
	// -------------------------------------------------------------------

	/** Hook configurations grouped by lifecycle event. */
	hooks: HookConfig;

	/** Global hook timeout in seconds. */
	hook_timeout: number;

	/** Max environment variable value size for hooks (chars). */
	hook_env_truncation_chars: number;

	// -------------------------------------------------------------------
	// Phase 4: Persona settings
	// -------------------------------------------------------------------

	/** Name of the currently active persona (empty string = no persona active). */
	active_persona: string;

	/** Behavior when creating a new conversation: "inherit" uses the panel's current persona; "default" resets to default_persona. */
	new_chat_persona_mode: "inherit" | "default";

	/** Persona to activate on new conversations when new_chat_persona_mode is "default". Empty = no persona. */
	default_persona: string;

	// -------------------------------------------------------------------
	// Group F: Vault event hook settings
	// -------------------------------------------------------------------

	/**
	 * Vault event hooks grouped by event type.
	 *
	 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-001
	 */
	vault_event_hooks: VaultEventHookConfig;

	/**
	 * Debounce cooldown in seconds for debounced vault events
	 * (on_note_open, on_save, on_manual_save). Shared across all
	 * debounced event types.
	 *
	 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-001
	 */
	vault_event_debounce_seconds: number;

	/**
	 * Maximum number of concurrent background workflow executions.
	 * Executions beyond this limit are queued (FIFO).
	 *
	 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-001
	 */
	workflow_concurrency_limit: number;

	/**
	 * Number of recent workflow executions to show in the activity
	 * indicator dropdown.
	 *
	 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-001
	 */
	workflow_activity_indicator_count: number;

	/**
	 * Local time ("HH:MM", 24-hour) at which the logical day resets for the
	 * `on_daily_start` trigger. The first user activity after this time fires
	 * daily-start hooks once for that day (activity before it still counts as
	 * the previous day).
	 */
	daily_start_reset_time: string;

	/**
	 * How many times a daily-start run retries after its provider pre-flight
	 * fails (expired credentials, offline, …). `0` disables retries.
	 */
	daily_start_retry_max_attempts: number;

	/** First daily-start retry delay in minutes; doubles each attempt. */
	daily_start_retry_base_minutes: number;

	/** Upper bound for a single daily-start retry delay, in minutes. */
	daily_start_retry_max_minutes: number;

	// -------------------------------------------------------------------
	// Phase 4.1: MCP server settings
	// -------------------------------------------------------------------

	/**
	 * MCP server configurations keyed by server name (slug format).
	 *
	 * @see specs/04-mcp/data-model.md — McpServerConfig
	 */
	mcp_servers: Record<string, McpServerConfig>;

	// -------------------------------------------------------------------
	// Developer escape hatch: log level filtering
	// -------------------------------------------------------------------

	/**
	 * Minimum log level. Entries below this level are silently dropped.
	 * Not exposed in the Settings UI — edit data.json directly.
	 * Default: "error" (production-quiet). Set to "debug" for development.
	 */
	log_level: LogLevel;

	// -------------------------------------------------------------------
	// Image & PDF settings
	// -------------------------------------------------------------------

	/** Maximum image dimension (width or height) in pixels before resizing. */
	image_max_dimension: number;

	/** JPEG compression quality (0–100) for the compression cascade. */
	image_compression_quality: number;

	/** Maximum PDF size in MB for native document blocks (default: 10). */
	pdf_native_max_size_mb: number;

	/** Maximum characters for PDF text extraction (default: 400000). */
	pdf_text_max_chars: number;

	/** Whether to prefer native PDF blocks when the provider supports them (default: true). */
	pdf_prefer_native: boolean;

	// Phase 4c: docx & file tools

	/**
	 * Additional filesystem paths allowed for `read_file`, `read_docx`, and `write_docx`.
	 * Vault root is always implicitly allowed.
	 */
	read_file_allowed_paths: string[];

	/**
	 * Global path-scoping rules (Settings → Tools → Path scoping): one per path
	 * prefix, each choosing what the AI may do when reading and when writing it.
	 * Projected into per-group path lists by `buildGlobalPathScopes()`.
	 *
	 * These **restrict** what the AI may touch; `read_file_allowed_paths` above
	 * **expands** it.
	 */
	path_scope_rules: PathScopeRule[];

	/** Default output directory for `write_docx`. Vault-relative or absolute. */
	write_docx_default_output_dir: string;

	/** Default template `.docx` path for `write_docx`. Vault-relative or absolute. */
	write_docx_default_template_path: string;

	// -------------------------------------------------------------------
	// Sub-agent settings
	// -------------------------------------------------------------------

	/**
	 * Per-profile visibility toggle for sub-agents.
	 * Keys are profile names, values are whether the profile is available
	 * to the LLM via the `use_subagent` tool. Profiles not present default
	 * to visible (true).
	 *
	 * @see specs/ZZ-misc/sub-agents-design.md — Section 7.2
	 */
	sub_agent_visibility: Record<string, boolean>;

	/**
	 * Whether read-only tools in sub-agents are auto-approved without
	 * user confirmation. Default: true.
	 *
	 * @see specs/ZZ-misc/sub-agents-design.md — Section 9.7
	 */
	sub_agent_auto_approve_reads: boolean;

	/**
	 * Maximum concurrent sub-agent executions. Executions beyond this
	 * limit wait until a slot is available.
	 *
	 * @see specs/ZZ-misc/sub-agents-design.md — Section 9.3
	 */
	sub_agent_concurrency_cap: number;

	/**
	 * Maximum LLM turns per sub-agent invocation. Sub-agents that exceed
	 * this limit return partial results.
	 *
	 * @see specs/ZZ-misc/sub-agents-design.md — Section 2.2
	 */
	sub_agent_iteration_cap: number;

	/**
	 * Maximum total tokens (input + output) per sub-agent invocation.
	 * 0 means no token limit (only iteration cap applies).
	 */
	sub_agent_token_limit: number;

	// -------------------------------------------------------------------
	// Network retry
	// -------------------------------------------------------------------

	/**
	 * Automatic retries after a transient provider failure (network drop,
	 * throttling, overloaded/5xx) before a turn fails. 0 disables
	 * automatic retry. Applies to chat, sub-agents, orchestration steps,
	 * background workflows, compaction and extension llmCall.
	 */
	network_retry_max_retries: number;

	/** Cap on the exponential backoff delay between retries, in ms. */
	network_retry_max_delay_ms: number;

	/**
	 * Longest time to wait for the network to come back while the device
	 * reports offline, in ms. Offline waiting doesn't spend retries.
	 */
	network_offline_wait_max_ms: number;

	// -------------------------------------------------------------------
	// Model presets
	// -------------------------------------------------------------------

	/**
	 * Ordered list of model presets. Order determines display order in chat panel dropdown.
	 *
	 * @see specs/ZZ-misc/model-presets-design.md — Section 3.2
	 */
	model_presets: ModelPreset[];

	/**
	 * Name of the default preset for new conversations (must reference a configured preset).
	 *
	 * @see specs/ZZ-misc/model-presets-design.md — Section 3.2
	 */
	default_preset: string;

	/**
	 * @deprecated Migrated to `automation_enabled["title-generation"]`.
	 * Kept temporarily for migration support; will be removed in a future version.
	 */
	title_generation_enabled: boolean;

	/**
	 * @deprecated Migrated to `user_extension_settings["Title Generation"].preset`.
	 * Kept temporarily for migration support; will be removed in a future version.
	 */
	title_generation_preset: string;

	// -------------------------------------------------------------------
	// Phase 5: User-defined extension settings
	// -------------------------------------------------------------------

	/**
	 * Per-extension settings, keyed by extension name then setting key.
	 * Values are persisted via loadData/saveData. Secret fields use
	 * SecretStorage instead and are not stored here.
	 *
	 * @see specs/05-user-tools/plan.md — EXT-004
	 */
	user_extension_settings: Record<string, Record<string, string | number | boolean | string[]>>;

	/**
	 * Global shared extension settings from `notor/settings.md`, keyed
	 * by setting key. Shared across all extensions.
	 *
	 * @see specs/05-user-tools/plan.md — EXT-004
	 */
	user_shared_settings: Record<string, string | number | boolean | string[]>;

	// -------------------------------------------------------------------
	// Settings UI state
	// -------------------------------------------------------------------

	/**
	 * Persisted expand/collapse state for top-level settings groups.
	 * Keys are group titles, values are `true` (open) / `false` (collapsed).
	 * Groups not present in this record use their hardcoded defaults.
	 */
	settings_collapsed_sections: Record<string, boolean>;

	// -------------------------------------------------------------------
	// Knowledge Memory
	// -------------------------------------------------------------------

	/** Master toggle for the memory subsystem. When false, all memory scaffolds are excluded from compilation. */
	memory_enabled: boolean;

	/** Subfolder under `notor_dir` for Evergreen concept notes (default: "memory"). */
	memory_folder: string;

	/**
	 * Controls when captured memory notes are committed to the vault.
	 * - "auto": write immediately (default, existing behaviour).
	 * - "bulk": queue in `pending-memories/`; user approves via the bulk panel.
	 * - "bulk_and_inline": same as bulk, plus per-memory approval blocks appear in the conversation thread.
	 */
	memory_approval_mode: "auto" | "bulk" | "bulk_and_inline";

	// -------------------------------------------------------------------
	// Templates Integration
	// -------------------------------------------------------------------

	/** Master toggle for the templates subsystem. When false, template tool scaffolds are excluded. */
	templates_enabled: boolean;

	/** Timeout in seconds for Templater template execution (default 30). */
	templates_apply_timeout: number;

	// -------------------------------------------------------------------
	// Orchestration
	// -------------------------------------------------------------------

	/**
	 * Master toggle for the orchestration subsystem (feature group
	 * `orchestration`). When false, all orchestration tool scaffolds are
	 * excluded from registration. Additive, mirrors {@link memory_enabled}.
	 *
	 * @see specs/ZZ-misc/orchestration/spec.md — FR-119
	 */
	circuits_enabled: boolean;

	/**
	 * Days to keep finished circuit runs (session folder, its step conversations
	 * and their sub-agent runs). A run tree is deleted in the daily cleanup only
	 * when every session in it has finished and its newest activity is older
	 * than this. Active and interrupted runs are never deleted. 0 keeps all.
	 */
	circuits_session_retention_days: number;

	/**
	 * When true, a run that terminates with `status: "error"` writes a
	 * human-readable Markdown debug report to
	 * `{notor_dir}/orchestrations/failures/{flow-slug}-{session_id}.md` — composed
	 * from the session metadata, run result, and event log already captured — so
	 * the user (or Notor) can open or `@`-reference it to debug the failure.
	 * Opt-in (default false); read at finalize time, so no extension reload needed.
	 */
	circuits_write_failure_notes: boolean;

	/**
	 * When true, each evaluated circuit session gets a Markdown report note under
	 * `{notor_dir}/{circuits|orchestrations}/evals/` with the scores in flat
	 * frontmatter (one key per evaluator dimension) so Dataview / Bases can
	 * compare runs. The scores are always appended to the session's `evals.jsonl`
	 * regardless. Default true; read at evaluation time, so no reload needed.
	 */
	circuits_write_eval_reports: boolean;

	/**
	 * Expose `app.plugins.plugins.notor.api` to other plugins and scripts
	 * (Templater, QuickAdd, …). When false, every API call throws `api_disabled`.
	 * Runs still follow Plan/Act mode and the normal approval rules.
	 */
	external_api_enabled: boolean;

	/**
	 * Allow API callers to pass `approval: "auto"`, which approves every allowed
	 * tool call in that run (never-auto-approve paths and blocked command
	 * patterns still prompt). Off by default; the AI can't change it.
	 */
	external_api_allow_auto_approve: boolean;

	/**
	 * When true, notes an orchestration step reads or writes are opened in the
	 * Obsidian editor (so the user can follow along). Defaults to false so a flow
	 * that touches many notes does not spray tabs across the workspace. A flow can
	 * override this per-run via the `notor-open-notes-in-editor` frontmatter key.
	 *
	 * Independent of {@link open_notes_on_access} (which governs foreground chat):
	 * orchestration opening is decided solely by this setting / the frontmatter
	 * override, in both directions. Read at launch time, so no extension reload is
	 * needed on change.
	 */
	circuits_open_notes_in_editor: boolean;

	// -------------------------------------------------------------------
	// Phase 12: Extension block rate limiting
	// -------------------------------------------------------------------

	/** Maximum extension block emissions per rate window per conversation (default 10). */
	extension_block_max_emits_per_window: number;

	/** Rate window duration in seconds (default 60). */
	extension_block_rate_window_seconds: number;

	/**
	 * Wall-clock timeout (seconds) for a single user-tool or automation
	 * execution. On timeout the run is abandoned with an `ExtensionTimeoutError`
	 * (surfaced to the LLM as a structured tool error, or to the user as an
	 * automation-error Notice) instead of wedging the conversation. `0` disables
	 * the guard. Default 300, matching the orchestration code-step timeout.
	 *
	 * Caveat: the guard is a `setTimeout` and fires only at an `await` boundary —
	 * an unbounded synchronous loop is not interruptible.
	 */
	extension_execution_timeout_seconds: number;

	/**
	 * When true, tools that suspend awaiting human input (e.g. `ask_user`, or any
	 * tool declaring `notor-awaits-user-input`) are subject to the execution
	 * timeout like any other tool, so a stale prompt auto-skips once
	 * {@link extension_execution_timeout_seconds} elapses. Default false: such
	 * tools wait indefinitely for the human in a foreground session (a live
	 * interaction channel), which is the usual intent — the user can still cancel
	 * via Stop. Has no effect when the execution timeout is `0` (guard disabled)
	 * or in headless/no-channel runs (which keep the guard regardless).
	 */
	auto_skip_user_input_prompts: boolean;

	// -----------------------------------------------------------------------
	// Voice mode — macOS-only hands-free loop (docs/voice.md)
	// -----------------------------------------------------------------------

	/** Master toggle: shows the mic button and command, enables the `voice` feature group. */
	voice_enabled: boolean;
	/** whisper.cpp server binary — a bare name found on the login-shell PATH, or an absolute path. */
	voice_whisper_server_path: string;
	/** Absolute path to a ggml whisper model file (required). */
	voice_whisper_model_path: string;
	/** Loopback port the spawned whisper server listens on. */
	voice_whisper_server_port: number;
	/** Whisper language code (`-l`). */
	voice_whisper_language: string;
	/** Extra vocabulary (names, jargon) added to whisper's initial prompt after the wake word. */
	voice_whisper_vocabulary: string;
	/** Additional whisper-server arguments (shell-style string). */
	voice_whisper_extra_args: string;
	/** Phrase that addresses Notor; nothing is sent until it is heard. */
	voice_wake_word: string;
	/** Comma-separated alternative spellings of the wake word for the keyword spotter. */
	voice_wake_word_variants: string;
	/** How long to wait for speech to start after a bare wake word. */
	voice_wake_listen_timeout_ms: number;
	/** Play a short chime when the wake word is heard. */
	voice_wake_earcon_enabled: boolean;
	/** Python interpreter that runs the sherpa-onnx keyword spotter — a bare name on the login-shell PATH, or an absolute path. */
	voice_kws_python_path: string;
	/** Directory of the sherpa-onnx keyword-spotting model (tokens.txt, bpe.model, encoder/decoder/joiner .onnx). */
	voice_kws_model_dir: string;
	/** Keyword-spotter trigger threshold (0–1); lower wakes more easily. */
	voice_kws_threshold: number;
	/** Keyword-spotter boosting score; higher favours the wake word. */
	voice_kws_score: number;
	/** Threads used by the keyword spotter. */
	voice_kws_num_threads: number;
	/** Silence after speech that ends what was said after the wake word. */
	voice_end_of_turn_pause_ms: number;
	/** RMS level (0–1) at or above which audio counts as speech. */
	voice_silence_threshold: number;
	/** While Notor is speaking, speech must exceed threshold × this to count as a barge-in. */
	voice_barge_in_threshold_multiplier: number;
	/** Utterances shorter than this are discarded as noise. */
	voice_min_utterance_ms: number;
	/** Turn listening off after this much continuous silence; 0 disables. */
	voice_stop_on_silence_ms: number;
	/** How much mid-turn progress is spoken. */
	voice_progress_verbosity: VoiceProgressVerbosity;
	/** Minimum spacing between spoken progress lines at the `periodic` level. */
	voice_progress_interval_ms: number;
	/** Model preset for the clean-up and speech-summary passes; "" = the panel's current model. */
	voice_shaping_preset: string;
	/** Run the LLM clean-up pass on transcripts before sending them. */
	voice_input_cleanup_enabled: boolean;
	/** Target length of the spoken summary, in characters. */
	voice_speech_summary_max_chars: number;
	/** Text-to-speech command; it reads the text to speak from stdin. */
	voice_tts_command: string;
	/** Voice name passed to the TTS command (`say -v`); "" = system default. */
	voice_tts_voice: string;
	/** Speech rate in words per minute (`say -r`); 0 = default. */
	voice_tts_rate: number;
}
