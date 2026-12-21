/**
 * Hook event dispatching — triggers hooks at correct lifecycle points.
 *
 * Provides four dispatch functions corresponding to the four hook events:
 * - `dispatchPreSend` — awaits sequentially, returns concatenated stdout
 * - `dispatchOnToolCall` — fire-and-forget sequential
 * - `dispatchOnToolResult` — fire-and-forget sequential
 * - `dispatchAfterCompletion` — fire-and-forget sequential
 *
 * F-022: Each dispatch function now checks `hook.action_type` before executing.
 * Hooks with `action_type: "run_workflow"` are routed to `executeRunWorkflowAction()`
 * via lazy import to avoid circular dependencies. Hooks without `action_type` or
 * with `action_type: "execute_command"` use the existing `executeHook()` path.
 *
 * G-004: Each dispatch function now accepts an optional `overrideManager` parameter
 * (WorkflowHookOverrideManager). When provided, `getEffectiveHooks()` is called
 * instead of `getEnabledHooks()` so that workflow-scoped hook overrides take
 * precedence for the duration of a workflow execution. Callers that do not pass an
 * `overrideManager` receive identical behaviour to the pre-G-004 implementation.
 *
 * @see specs/02-context-intelligence/data-model.md — Hook entity
 * @see specs/02-context-intelligence/tasks.md — HOOK-003
 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-022
 * @see specs/03-workflows-personas/tasks/group-g-tasks.md — G-004
 */

import { Notice } from "obsidian";
import type { NotorSettings } from "../settings";
import type { Hook } from "../settings";
import { getEnabledHooks } from "./hook-config";
import { executeHook, type HookContext } from "./hook-engine";
import type { WorkflowHookOverrideManager } from "./workflow-hook-override";
import type { WorkflowScopedHook } from "../types";
import type { AutomationTrigger, UserAutomationDefinition } from "../extensions/types";
import { logger } from "../utils/logger";
import { hookCircuitRef, isRunCircuitAction } from "./hook-action-type";

const log = logger("HookEvents");

// ---------------------------------------------------------------------------
// EXT-013: Extension automation accessor types
// ---------------------------------------------------------------------------

/**
 * Accessor for user-defined automations matching a lifecycle trigger
 * (`pre_send` or `after_completion`).
 *
 * Injected via callbacks to avoid coupling the hook module to the
 * extension module at runtime.
 */
export interface LifecycleAutomationAccessors {
	getForTrigger: (trigger: AutomationTrigger) => UserAutomationDefinition[];
	execute: (automation: UserAutomationDefinition, context: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Accessor for user-defined automations matching a tool event trigger
 * (`on_tool_call`, `on_tool_result`, or `on_approval_required`).
 */
export interface ToolEventAutomationAccessors {
	getForToolEvent: (trigger: "on_tool_call" | "on_tool_result" | "on_approval_required", toolName: string) => UserAutomationDefinition[];
	execute: (automation: UserAutomationDefinition, context: Record<string, unknown>) => Promise<unknown>;
}

// ---------------------------------------------------------------------------
// F-022: run_workflow action dispatcher for Phase 3 lifecycle hooks
// ---------------------------------------------------------------------------

/**
 * Context passed to `executeRunWorkflowAction()` when called from a Phase 3
 * lifecycle hook. Lifecycle hooks have conversationId but no note path.
 *
 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-022
 */
interface LifecycleHookWorkflowContext {
	conversationId: string;
	hookEvent: string;
	timestamp: string;
}

/**
 * Execute a `run_workflow` action for a Phase 3 LLM lifecycle hook.
 *
 * Builds a minimal `VaultEventHookContext` from the lifecycle hook context,
 * then delegates to `executeRunWorkflowAction()` from the vault event dispatcher.
 *
 * Fire-and-forget: callers do not await this function directly —
 * it is awaited inside sequential loops or wrapped in void().
 *
 * If `workflow_path` is missing or empty, skips with a Notice.
 *
 * @param hook    - The lifecycle hook with `action_type: "run_workflow"`.
 * @param context - Lifecycle hook context (conversation ID, event, timestamp).
 * @param settings - Plugin settings (for vault root path access).
 *
 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-022
 */
async function executeLifecycleHookWorkflowAction(
	hook: Hook,
	context: LifecycleHookWorkflowContext,
	_settings: NotorSettings
): Promise<void> {
	const workflowPath = hook.workflow_path;
	if (!workflowPath?.trim()) {
		log.warn("run_workflow lifecycle hook has no workflow_path; skipping", {
			hookId: hook.id,
			hookEvent: context.hookEvent,
		});
		new Notice(`Hook '${hook.label || hook.id}' has no workflow path configured; skipping.`);
		return;
	}

	log.info("Routing lifecycle hook to run_workflow action", {
		hookId: hook.id,
		hookEvent: context.hookEvent,
		workflowPath,
	});

	// Lazily import to avoid circular dependency (dispatcher imports orchestrator,
	// orchestrator imports hook-events).
	const { executeRunWorkflowAction } = await import("./vault-event-dispatcher");

	// We need DispatcherDeps — retrieve them from the singleton wired in main.ts.
	// Since lifecycle hooks do not carry dispatcher deps directly, we access the
	// globally-registered deps object (set by main.ts via registerDispatcherDeps).
	const deps = getRegisteredDispatcherDeps();
	if (!deps) {
		log.warn("Dispatcher deps not registered; cannot execute run_workflow lifecycle hook", {
			hookId: hook.id,
		});
		new Notice(`Cannot run workflow '${workflowPath}': plugin not fully initialised.`);
		return;
	}

	// Build a VaultEventHookContext for the lifecycle trigger
	// (lifecycle events have no note path or tag diff)
	const vaultContext: import("./vault-event-hook-engine").VaultEventHookContext = {
		hookEvent: context.hookEvent,
		timestamp: context.timestamp,
		notePath: null,
		tagsAdded: null,
		tagsRemoved: null,
	};

	await executeRunWorkflowAction(workflowPath, vaultContext, null, deps);
}

// ---------------------------------------------------------------------------
// Dispatcher deps registry (for lifecycle hook → run_workflow routing)
// ---------------------------------------------------------------------------

/**
 * Globally registered dispatcher dependencies, set by `main.ts` after the
 * vault event hook system is initialised (F-023).
 *
 * Used exclusively by `executeLifecycleHookWorkflowAction()` to execute
 * `run_workflow` actions from Phase 3 lifecycle hooks.
 */
let _registeredDispatcherDeps: import("./vault-event-dispatcher").DispatcherDeps | null = null;

/**
 * Register the dispatcher dependencies for lifecycle hook → run_workflow routing.
 *
 * Called by `main.ts` after the vault event hook dispatcher is fully wired.
 * Safe to call multiple times (e.g., on settings reload).
 *
 * @see specs/03-workflows-personas/tasks/group-f-tasks.md — F-022
 */
export function registerDispatcherDeps(
	deps: import("./vault-event-dispatcher").DispatcherDeps
): void {
	_registeredDispatcherDeps = deps;
}

/**
 * Retrieve the registered dispatcher deps, or null if not yet set.
 */
function getRegisteredDispatcherDeps(): import("./vault-event-dispatcher").DispatcherDeps | null {
	return _registeredDispatcherDeps;
}

// ---------------------------------------------------------------------------
// G-004: WorkflowScopedHook execution helpers
// ---------------------------------------------------------------------------

/**
 * Execute a `WorkflowScopedHook` with `action_type: "execute_command"`.
 *
 * Adapts the scoped hook into a `Hook`-compatible object and runs it via
 * the existing `executeHook()` engine. The global `hook_timeout` is used.
 *
 * Returns the stdout string (empty string on failure or no output).
 */
async function executeScopedCommandHook(
	scopedHook: WorkflowScopedHook,
	hookContext: HookContext,
	settings: NotorSettings,
	vaultRootPath: string
): Promise<string> {
	if (!scopedHook.command?.trim()) {
		log.warn("Scoped execute_command hook has no command; skipping", {
			event: scopedHook.event,
		});
		return "";
	}

	// Build a minimal Hook-compatible object so we can reuse executeHook()
	const syntheticHook: Hook = {
		id: `scoped-${scopedHook.event}-${Date.now()}`,
		label: `workflow-scoped:${scopedHook.event}`,
		event: hookContext.hookEvent as Hook["event"],
		action_type: "execute_command",
		command: scopedHook.command,
		workflow_path: null,
		enabled: true,
	};

	const result = await executeHook(syntheticHook, hookContext, settings, vaultRootPath);
	return result.stdout && result.stdout.length > 0 ? result.stdout : "";
}

/**
 * Execute a `WorkflowScopedHook` with `action_type: "run_workflow"`.
 *
 * Delegates to `executeRunWorkflowAction()` from the vault event dispatcher
 * via lazy import (to avoid circular dependencies). NOT subject to
 * `hook_timeout` per FR-51.
 */
async function executeScopedWorkflowHook(
	scopedHook: WorkflowScopedHook,
	lifecycleContext: LifecycleHookWorkflowContext,
	_settings: NotorSettings
): Promise<void> {
	const workflowPath = scopedHook.workflow_path;
	if (!workflowPath?.trim()) {
		log.warn("Scoped run_workflow hook has no workflow_path; skipping", {
			event: scopedHook.event,
		});
		return;
	}

	log.info("Routing scoped lifecycle hook to run_workflow action", {
		event: scopedHook.event,
		workflowPath,
	});

	const { executeRunWorkflowAction } = await import("./vault-event-dispatcher");
	const deps = getRegisteredDispatcherDeps();
	if (!deps) {
		log.warn(
			"Dispatcher deps not registered; cannot execute scoped run_workflow hook",
			{ event: scopedHook.event }
		);
		new Notice(
			`Cannot run workflow '${workflowPath}': plugin not fully initialised.`
		);
		return;
	}

	const vaultContext: import("./vault-event-hook-engine").VaultEventHookContext = {
		hookEvent: lifecycleContext.hookEvent,
		timestamp: lifecycleContext.timestamp,
		notePath: null,
		tagsAdded: null,
		tagsRemoved: null,
	};

	await executeRunWorkflowAction(workflowPath, vaultContext, null, deps);
}

/**
 * Execute a `run_orchestration` action for a Phase 3 LLM lifecycle hook
 * (FR-119b / FEAT-012). Mirrors {@link executeLifecycleHookWorkflowAction}:
 * builds a lifecycle `VaultEventHookContext` and delegates to
 * `executeRunOrchestrationAction()` (which is feature-group-gated via
 * `deps.launchCircuit`).
 */
async function executeLifecycleHookOrchestrationAction(
	hook: Hook,
	context: LifecycleHookWorkflowContext,
	_settings: NotorSettings,
): Promise<void> {
	const flowRef = hookCircuitRef(hook);
	if (!flowRef?.trim()) {
		log.warn("run_circuit lifecycle hook has no circuit; skipping", {
			hookId: hook.id,
			hookEvent: context.hookEvent,
		});
		new Notice(`Hook '${hook.label || hook.id}' has no circuit configured; skipping.`);
		return;
	}

	const { executeRunOrchestrationAction } = await import("./vault-event-dispatcher");
	const deps = getRegisteredDispatcherDeps();
	if (!deps) {
		log.warn("Dispatcher deps not registered; cannot execute run_orchestration lifecycle hook", {
			hookId: hook.id,
		});
		return;
	}

	const vaultContext: import("./vault-event-hook-engine").VaultEventHookContext = {
		hookEvent: context.hookEvent,
		timestamp: context.timestamp,
		notePath: null,
		tagsAdded: null,
		tagsRemoved: null,
	};
	await executeRunOrchestrationAction(flowRef, vaultContext, null, deps);
}

/** Scoped-hook analog of {@link executeLifecycleHookOrchestrationAction}. */
async function executeScopedOrchestrationHook(
	scopedHook: WorkflowScopedHook,
	lifecycleContext: LifecycleHookWorkflowContext,
	_settings: NotorSettings,
): Promise<void> {
	const flowRef = hookCircuitRef(scopedHook);
	if (!flowRef?.trim()) {
		log.warn("Scoped run_circuit hook has no circuit; skipping", {
			event: scopedHook.event,
		});
		return;
	}

	const { executeRunOrchestrationAction } = await import("./vault-event-dispatcher");
	const deps = getRegisteredDispatcherDeps();
	if (!deps) {
		log.warn("Dispatcher deps not registered; cannot execute scoped run_orchestration hook", {
			event: scopedHook.event,
		});
		return;
	}

	const vaultContext: import("./vault-event-hook-engine").VaultEventHookContext = {
		hookEvent: lifecycleContext.hookEvent,
		timestamp: lifecycleContext.timestamp,
		notePath: null,
		tagsAdded: null,
		tagsRemoved: null,
	};
	await executeRunOrchestrationAction(flowRef, vaultContext, null, deps);
}

// ---------------------------------------------------------------------------
// Pre-send context (specific to pre_send hooks)
// ---------------------------------------------------------------------------

/** Context for pre-send hook dispatch. */
export interface PreSendContext {
	conversationId: string;
	timestamp: string;
}

/** Context for tool-related hook dispatch. */
export interface ToolHookContext {
	conversationId: string;
	timestamp: string;
	toolName: string;
	toolParams: Record<string, unknown>;
	/** Tool result (only for on_tool_result). */
	toolResult?: string;
	/** Tool status: "success" or "error" (only for on_tool_result). */
	toolStatus?: string;
}

/** Context for after-completion hook dispatch. */
export interface CompletionContext {
	conversationId: string;
	timestamp: string;
}

// ---------------------------------------------------------------------------
// Pre-send dispatch (blocking, stdout captured)
// ---------------------------------------------------------------------------

/**
 * Dispatch all enabled `pre_send` hooks sequentially.
 *
 * Each hook is awaited. Stdout from all hooks is collected and returned
 * as an array of strings (one per hook that produced output).
 *
 * Hook failures do not block subsequent hooks or message dispatch.
 *
 * G-004: When `overrideManager` is provided and a workflow-scoped override
 * is active for `context.conversationId`, the scoped hooks are executed
 * instead of global hooks. `run_workflow` scoped hooks fire-and-forget
 * (no stdout capture); `execute_command` scoped hooks are awaited and
 * their stdout is collected.
 *
 * @param context - Pre-send context metadata.
 * @param settings - Plugin settings.
 * @param vaultRootPath - Vault root path for hook cwd.
 * @param overrideManager - Optional workflow hook override manager (G-004).
 * @param extensionAutomations - Optional extension automation accessors (EXT-013).
 * @returns Array of non-empty stdout strings from hooks.
 */
export async function dispatchPreSend(
	context: PreSendContext,
	settings: NotorSettings,
	vaultRootPath: string,
	overrideManager?: WorkflowHookOverrideManager,
	extensionAutomations?: LifecycleAutomationAccessors,
): Promise<string[]> {
	// G-004: Resolve effective hooks (scoped or global)
	const globalHooks = getEnabledHooks(settings.hooks, "pre_send");
	const effectiveHooks = overrideManager
		? overrideManager.getEffectiveHooks(context.conversationId, "pre_send", globalHooks)
		: globalHooks;

	// EXT-013: Collect matching user automations
	const automations = extensionAutomations?.getForTrigger("pre_send") ?? [];

	if (effectiveHooks.length === 0 && automations.length === 0) return [];

	// Discriminate scoped vs global: override is active AND returned a different array
	const areScopedHooks = overrideManager?.isOverrideActive(context.conversationId) &&
		effectiveHooks !== globalHooks;

	log.info("Dispatching pre_send hooks", {
		count: effectiveHooks.length,
		scoped: areScopedHooks,
	});

	const stdoutResults: string[] = [];

	const hookContext: HookContext = {
		conversationId: context.conversationId,
		hookEvent: "pre_send",
		timestamp: context.timestamp,
	};

	const lifecycleCtx: LifecycleHookWorkflowContext = {
		conversationId: context.conversationId,
		hookEvent: "pre_send",
		timestamp: context.timestamp,
	};

	if (areScopedHooks) {
		// G-004: Execute workflow-scoped hooks
		for (const hook of effectiveHooks as WorkflowScopedHook[]) {
			if (hook.action_type === "run_workflow") {
				// run_workflow: fire-and-forget for pre_send scoped hooks
				// (stdout capture not applicable to workflow actions per F-022)
				void executeScopedWorkflowHook(hook, lifecycleCtx, settings);
			} else if (isRunCircuitAction(hook.action_type)) {
				void executeScopedOrchestrationHook(hook, lifecycleCtx, settings);
			} else {
				// execute_command: await and capture stdout
				const stdout = await executeScopedCommandHook(
					hook,
					hookContext,
					settings,
					vaultRootPath
				);
				if (stdout.length > 0) {
					stdoutResults.push(stdout);
				}
			}
		}
	} else {
		// Original global hook path (unchanged from pre-G-004)
		for (const hook of effectiveHooks as Hook[]) {
			// F-022: Route based on action_type
			const actionType = hook.action_type ?? "execute_command";
			if (actionType === "run_workflow") {
				// run_workflow: fire-and-forget (no stdout capture applicable)
				// NOT subject to hook timeout per FR-51
				void executeLifecycleHookWorkflowAction(
					hook,
					lifecycleCtx,
					settings
				);
				continue;
			}
			if (isRunCircuitAction(actionType)) {
				// run_orchestration: fire-and-forget (FR-119b)
				void executeLifecycleHookOrchestrationAction(hook, lifecycleCtx, settings);
				continue;
			}

			// execute_command: existing path (await; captures stdout)
			const result = await executeHook(hook, hookContext, settings, vaultRootPath);
			if (result.stdout && result.stdout.length > 0) {
				stdoutResults.push(result.stdout);
			}
			// Failures are logged and noticed inside executeHook; continue to next
		}
	}

	// EXT-013: Execute user automations after shell hooks (sequentially, blocking)
	if (automations.length > 0 && extensionAutomations) {
		const automationCtx = {
			hookEvent: "pre_send",
			timestamp: context.timestamp,
			conversationId: context.conversationId,
		};
		for (const automation of automations) {
			try {
				const result = await extensionAutomations.execute(automation, automationCtx);
				if (typeof result === "string" && result.length > 0) {
					stdoutResults.push(result);
				}
			} catch (e) {
				const displayName = automation.displayName ?? automation.filePath;
				const message = e instanceof Error ? e.message : String(e);
				new Notice(`Automation error in ${displayName}: ${message}`);
				log.error("User automation execution failed", {
					automation: displayName,
					trigger: "pre_send",
					error: String(e),
					stack: e instanceof Error ? e.stack : undefined,
				});
			}
		}
	}

	log.info("Pre-send hooks complete", {
		total: effectiveHooks.length,
		automations: automations.length,
		withOutput: stdoutResults.length,
		scoped: areScopedHooks,
	});

	return stdoutResults;
}

// ---------------------------------------------------------------------------
// On-tool-call dispatch (fire-and-forget)
// ---------------------------------------------------------------------------

/**
 * Dispatch all enabled `on_tool_call` hooks non-blocking.
 *
 * Hooks are executed sequentially but the entire dispatch is
 * fire-and-forget — the caller does not wait for completion.
 *
 * G-004: When `overrideManager` is provided and a workflow-scoped override
 * is active for `context.conversationId`, scoped hooks are executed
 * instead of global hooks using the same fire-and-forget semantics.
 *
 * @param context - Tool call context metadata.
 * @param settings - Plugin settings.
 * @param vaultRootPath - Vault root path for hook cwd.
 * @param overrideManager - Optional workflow hook override manager (G-004).
 * @param extensionAutomations - Optional extension automation accessors (EXT-013).
 */
export function dispatchOnToolCall(
	context: ToolHookContext,
	settings: NotorSettings,
	vaultRootPath: string,
	overrideManager?: WorkflowHookOverrideManager,
	extensionAutomations?: ToolEventAutomationAccessors,
): void {
	// G-004: Resolve effective hooks (scoped or global)
	const globalHooks = getEnabledHooks(settings.hooks, "on_tool_call");
	const effectiveHooks = overrideManager
		? overrideManager.getEffectiveHooks(context.conversationId, "on_tool_call", globalHooks)
		: globalHooks;

	// EXT-013: Collect matching user automations
	const automations = extensionAutomations?.getForToolEvent("on_tool_call", context.toolName) ?? [];

	if (effectiveHooks.length === 0 && automations.length === 0) return;

	const areScopedHooks = overrideManager?.isOverrideActive(context.conversationId) &&
		effectiveHooks !== globalHooks;

	log.info("Dispatching on_tool_call hooks", {
		count: effectiveHooks.length,
		tool: context.toolName,
		scoped: areScopedHooks,
	});

	const hookContext: HookContext = {
		conversationId: context.conversationId,
		hookEvent: "on_tool_call",
		timestamp: context.timestamp,
		toolName: context.toolName,
		toolParams: JSON.stringify(context.toolParams),
	};

	const lifecycleCtx: LifecycleHookWorkflowContext = {
		conversationId: context.conversationId,
		hookEvent: "on_tool_call",
		timestamp: context.timestamp,
	};

	// Fire-and-forget: run sequentially but don't block caller
	void (async () => {
		if (areScopedHooks) {
			// G-004: Execute workflow-scoped hooks
			for (const hook of effectiveHooks as WorkflowScopedHook[]) {
				if (hook.action_type === "run_workflow") {
					await executeScopedWorkflowHook(hook, lifecycleCtx, settings);
				} else if (isRunCircuitAction(hook.action_type)) {
					await executeScopedOrchestrationHook(hook, lifecycleCtx, settings);
				} else {
					await executeScopedCommandHook(hook, hookContext, settings, vaultRootPath);
				}
			}
		} else {
			// Original global hook path (unchanged from pre-G-004)
			for (const hook of effectiveHooks as Hook[]) {
				// F-022: Route based on action_type
				const actionType = hook.action_type ?? "execute_command";
				if (actionType === "run_workflow") {
					await executeLifecycleHookWorkflowAction(hook, lifecycleCtx, settings);
					continue;
				}
				if (isRunCircuitAction(actionType)) {
					await executeLifecycleHookOrchestrationAction(hook, lifecycleCtx, settings);
					continue;
				}
				await executeHook(hook, hookContext, settings, vaultRootPath);
			}
		}
		// EXT-013: Execute user automations after shell hooks
		if (automations.length > 0 && extensionAutomations) {
			const automationCtx = {
				hookEvent: "on_tool_call",
				timestamp: context.timestamp,
				conversationId: context.conversationId,
				toolName: context.toolName,
				params: context.toolParams,
			};
			for (const automation of automations) {
				try {
					await extensionAutomations.execute(automation, automationCtx);
				} catch (e) {
					const displayName = automation.displayName ?? automation.filePath;
					const message = e instanceof Error ? e.message : String(e);
					new Notice(`Automation error in ${displayName}: ${message}`);
					log.error("User automation execution failed", {
						automation: displayName,
						trigger: "on_tool_call",
						error: String(e),
						stack: e instanceof Error ? e.stack : undefined,
					});
				}
			}
		}

		log.info("on_tool_call hooks complete", {
			count: effectiveHooks.length,
			automations: automations.length,
			scoped: areScopedHooks,
		});
	})();
}

// ---------------------------------------------------------------------------
// On-tool-result dispatch (fire-and-forget)
// ---------------------------------------------------------------------------

/**
 * Dispatch all enabled `on_tool_result` hooks non-blocking.
 *
 * G-004: When `overrideManager` is provided and a workflow-scoped override
 * is active for `context.conversationId`, scoped hooks are executed
 * instead of global hooks using the same fire-and-forget semantics.
 *
 * @param context - Tool result context metadata.
 * @param settings - Plugin settings.
 * @param vaultRootPath - Vault root path for hook cwd.
 * @param overrideManager - Optional workflow hook override manager (G-004).
 * @param extensionAutomations - Optional extension automation accessors (EXT-013).
 */
export function dispatchOnToolResult(
	context: ToolHookContext,
	settings: NotorSettings,
	vaultRootPath: string,
	overrideManager?: WorkflowHookOverrideManager,
	extensionAutomations?: ToolEventAutomationAccessors,
): void {
	// G-004: Resolve effective hooks (scoped or global)
	const globalHooks = getEnabledHooks(settings.hooks, "on_tool_result");
	const effectiveHooks = overrideManager
		? overrideManager.getEffectiveHooks(context.conversationId, "on_tool_result", globalHooks)
		: globalHooks;

	// EXT-013: Collect matching user automations
	const automations = extensionAutomations?.getForToolEvent("on_tool_result", context.toolName) ?? [];

	if (effectiveHooks.length === 0 && automations.length === 0) return;

	const areScopedHooks = overrideManager?.isOverrideActive(context.conversationId) &&
		effectiveHooks !== globalHooks;

	log.info("Dispatching on_tool_result hooks", {
		count: effectiveHooks.length,
		tool: context.toolName,
		scoped: areScopedHooks,
	});

	const hookContext: HookContext = {
		conversationId: context.conversationId,
		hookEvent: "on_tool_result",
		timestamp: context.timestamp,
		toolName: context.toolName,
		toolParams: JSON.stringify(context.toolParams),
		toolResult: context.toolResult,
		toolStatus: context.toolStatus,
	};

	const lifecycleCtx: LifecycleHookWorkflowContext = {
		conversationId: context.conversationId,
		hookEvent: "on_tool_result",
		timestamp: context.timestamp,
	};

	// Fire-and-forget
	void (async () => {
		if (areScopedHooks) {
			// G-004: Execute workflow-scoped hooks
			for (const hook of effectiveHooks as WorkflowScopedHook[]) {
				if (hook.action_type === "run_workflow") {
					await executeScopedWorkflowHook(hook, lifecycleCtx, settings);
				} else if (isRunCircuitAction(hook.action_type)) {
					await executeScopedOrchestrationHook(hook, lifecycleCtx, settings);
				} else {
					await executeScopedCommandHook(hook, hookContext, settings, vaultRootPath);
				}
			}
		} else {
			// Original global hook path (unchanged from pre-G-004)
			for (const hook of effectiveHooks as Hook[]) {
				// F-022: Route based on action_type
				const actionType = hook.action_type ?? "execute_command";
				if (actionType === "run_workflow") {
					await executeLifecycleHookWorkflowAction(
						hook,
						lifecycleCtx,
						settings
					);
					continue;
				}
				if (isRunCircuitAction(actionType)) {
					await executeLifecycleHookOrchestrationAction(hook, lifecycleCtx, settings);
					continue;
				}
				await executeHook(hook, hookContext, settings, vaultRootPath);
			}
		}
		// EXT-013: Execute user automations after shell hooks
		if (automations.length > 0 && extensionAutomations) {
			const automationCtx = {
				hookEvent: "on_tool_result",
				timestamp: context.timestamp,
				conversationId: context.conversationId,
				toolName: context.toolName,
				params: context.toolParams,
				result: context.toolResult,
				status: context.toolStatus,
			};
			for (const automation of automations) {
				try {
					await extensionAutomations.execute(automation, automationCtx);
				} catch (e) {
					const displayName = automation.displayName ?? automation.filePath;
					const message = e instanceof Error ? e.message : String(e);
					new Notice(`Automation error in ${displayName}: ${message}`);
					log.error("User automation execution failed", {
						automation: displayName,
						trigger: "on_tool_result",
						error: String(e),
						stack: e instanceof Error ? e.stack : undefined,
					});
				}
			}
		}

		log.info("on_tool_result hooks complete", {
			count: effectiveHooks.length,
			automations: automations.length,
			scoped: areScopedHooks,
		});
	})();
}

// ---------------------------------------------------------------------------
// After-completion dispatch (fire-and-forget)
// ---------------------------------------------------------------------------

/**
 * Dispatch all enabled `after_completion` hooks non-blocking.
 *
 * G-004: When `overrideManager` is provided and a workflow-scoped override
 * is active for `context.conversationId`, scoped hooks are executed
 * instead of global hooks using the same fire-and-forget semantics.
 *
 * @param context - Completion context metadata.
 * @param settings - Plugin settings.
 * @param vaultRootPath - Vault root path for hook cwd.
 * @param overrideManager - Optional workflow hook override manager (G-004).
 * @param extensionAutomations - Optional extension automation accessors (EXT-013).
 */
export function dispatchAfterCompletion(
	context: CompletionContext,
	settings: NotorSettings,
	vaultRootPath: string,
	overrideManager?: WorkflowHookOverrideManager,
	extensionAutomations?: LifecycleAutomationAccessors,
): void {
	// G-004: Resolve effective hooks (scoped or global)
	const globalHooks = getEnabledHooks(settings.hooks, "after_completion");
	const effectiveHooks = overrideManager
		? overrideManager.getEffectiveHooks(context.conversationId, "after_completion", globalHooks)
		: globalHooks;

	// EXT-013: Collect matching user automations
	const automations = extensionAutomations?.getForTrigger("after_completion") ?? [];

	if (effectiveHooks.length === 0 && automations.length === 0) return;

	const areScopedHooks = overrideManager?.isOverrideActive(context.conversationId) &&
		effectiveHooks !== globalHooks;

	log.info("Dispatching after_completion hooks", {
		count: effectiveHooks.length,
		scoped: areScopedHooks,
	});

	const hookContext: HookContext = {
		conversationId: context.conversationId,
		hookEvent: "after_completion",
		timestamp: context.timestamp,
	};

	const lifecycleCtx: LifecycleHookWorkflowContext = {
		conversationId: context.conversationId,
		hookEvent: "after_completion",
		timestamp: context.timestamp,
	};

	// Fire-and-forget
	void (async () => {
		if (areScopedHooks) {
			// G-004: Execute workflow-scoped hooks
			for (const hook of effectiveHooks as WorkflowScopedHook[]) {
				if (hook.action_type === "run_workflow") {
					await executeScopedWorkflowHook(hook, lifecycleCtx, settings);
				} else if (isRunCircuitAction(hook.action_type)) {
					await executeScopedOrchestrationHook(hook, lifecycleCtx, settings);
				} else {
					await executeScopedCommandHook(hook, hookContext, settings, vaultRootPath);
				}
			}
		} else {
			// Original global hook path (unchanged from pre-G-004)
			for (const hook of effectiveHooks as Hook[]) {
				// F-022: Route based on action_type
				const actionType = hook.action_type ?? "execute_command";
				if (actionType === "run_workflow") {
					await executeLifecycleHookWorkflowAction(
						hook,
						lifecycleCtx,
						settings
					);
					continue;
				}
				if (isRunCircuitAction(actionType)) {
					await executeLifecycleHookOrchestrationAction(hook, lifecycleCtx, settings);
					continue;
				}
				await executeHook(hook, hookContext, settings, vaultRootPath);
			}
		}
		// EXT-013: Execute user automations after shell hooks
		if (automations.length > 0 && extensionAutomations) {
			const automationCtx = {
				hookEvent: "after_completion",
				timestamp: context.timestamp,
				conversationId: context.conversationId,
			};
			for (const automation of automations) {
				try {
					await extensionAutomations.execute(automation, automationCtx);
				} catch (e) {
					const displayName = automation.displayName ?? automation.filePath;
					const message = e instanceof Error ? e.message : String(e);
					new Notice(`Automation error in ${displayName}: ${message}`);
					log.error("User automation execution failed", {
						automation: displayName,
						trigger: "after_completion",
						error: String(e),
						stack: e instanceof Error ? e.stack : undefined,
					});
				}
			}
		}

		log.info("after_completion hooks complete", {
			count: effectiveHooks.length,
			automations: automations.length,
			scoped: areScopedHooks,
		});
	})();
}

// ---------------------------------------------------------------------------
// on_conversation_start dispatch (fire-and-forget, extension automations only)
// ---------------------------------------------------------------------------

/** Context for on_conversation_start dispatch. */
export interface ConversationStartContext {
	conversationId: string;
	firstMessage: string;
	timestamp: string;
}

/**
 * Dispatch all `on_conversation_start` automations.
 *
 * Fires once per conversation after the first user message is submitted,
 * before the LLM call.
 *
 * Blocking automations (notor-blocking: true) are awaited sequentially before
 * the function resolves, subject to per-automation timeout. Non-blocking
 * automations are fired-and-forgotten as before.
 *
 * NOTE: Unlike other dispatchers, this handles only extension automations —
 * no shell hooks and no workflow-scoped override support. This is intentional:
 * `on_conversation_start` has no corresponding shell hook trigger, and workflow
 * overrides are not applicable to conversation-level events.
 */
export async function dispatchOnConversationStart(
	context: ConversationStartContext,
	extensionAutomations?: LifecycleAutomationAccessors,
	opts?: {
		/** Called before each blocking automation runs if it has a blockingEmitKind. */
		emitLoadingBlock?: (kind: string) => { id: string };
		/** Called when a blocking automation completes to signal the loading block is done. */
		resolveLoadingBlock?: (messageId: string) => void;
	},
): Promise<void> {
	const automations = extensionAutomations?.getForTrigger("on_conversation_start") ?? [];
	if (automations.length === 0) {
		log.debug("on_conversation_start: no automations registered, skipping", {
			hasAccessors: !!extensionAutomations,
		});
		return;
	}

	log.info("Dispatching on_conversation_start automations", {
		count: automations.length,
	});

	const automationCtx: Record<string, unknown> = {
		hookEvent: "on_conversation_start",
		timestamp: context.timestamp,
		conversationId: context.conversationId,
		firstMessage: context.firstMessage,
	};

	const blockingAutomations = automations.filter((a) => a.blocking === true);
	const nonBlockingAutomations = automations.filter((a) => !a.blocking);

	// --- Blocking automations: awaited sequentially ---
	for (const automation of blockingAutomations) {
		const displayName = automation.displayName ?? automation.filePath;
		const timeoutMs = automation.blockingTimeout ?? 10000;

		let loadingMessageId: string | undefined;
		if (automation.blockingEmitKind && opts?.emitLoadingBlock) {
			try {
				const msg = opts.emitLoadingBlock(automation.blockingEmitKind);
				loadingMessageId = msg.id;
			} catch (e) {
				log.error("Failed to emit loading block for blocking automation", {
					automation: displayName,
					kind: automation.blockingEmitKind,
					error: String(e),
				});
			}
		}

		let timedOut = false;
		try {
			await Promise.race([
				extensionAutomations!.execute(automation, automationCtx),
				new Promise<never>((_, reject) =>
					window.setTimeout(() => reject(new Error("timeout")), timeoutMs)
				),
			]);
		} catch (e) {
			const isTimeout = e instanceof Error && e.message === "timeout";
			if (isTimeout) {
				timedOut = true;
				log.warn("Blocking on_conversation_start automation timed out — detaching", {
					automation: displayName,
					timeoutMs,
				});
				// Detach: let the automation continue in background without awaiting
				void extensionAutomations!.execute(automation, automationCtx).catch((e2) => {
					log.error("Detached blocking automation failed", {
						automation: displayName,
						error: String(e2),
					});
				});
			} else {
				const message = e instanceof Error ? e.message : String(e);
				new Notice(`Automation error in ${displayName}: ${message}`);
				log.error("Blocking on_conversation_start automation failed", {
					automation: displayName,
					trigger: "on_conversation_start",
					error: String(e),
					stack: e instanceof Error ? e.stack : undefined,
				});
			}
		}

		if (loadingMessageId && !timedOut && opts?.resolveLoadingBlock) {
			try {
				opts.resolveLoadingBlock(loadingMessageId);
			} catch (e) {
				log.error("Failed to resolve loading block after blocking automation", {
					automation: displayName,
					error: String(e),
				});
			}
		}
	}

	// --- Non-blocking automations: fire-and-forget ---
	if (nonBlockingAutomations.length > 0) {
		void (async () => {
			for (const automation of nonBlockingAutomations) {
				try {
					await extensionAutomations!.execute(automation, automationCtx);
				} catch (e) {
					const displayName = automation.displayName ?? automation.filePath;
					const message = e instanceof Error ? e.message : String(e);
					new Notice(`Automation error in ${displayName}: ${message}`);
					log.error("User automation execution failed", {
						automation: displayName,
						trigger: "on_conversation_start",
						error: String(e),
						stack: e instanceof Error ? e.stack : undefined,
					});
				}
			}
			log.info("on_conversation_start non-blocking automations complete", {
				count: nonBlockingAutomations.length,
			});
		})();
	}

	log.info("on_conversation_start dispatch complete", {
		blocking: blockingAutomations.length,
		nonBlocking: nonBlockingAutomations.length,
	});
}

// ---------------------------------------------------------------------------
// on_approval_required dispatch (blocking, sequential, short-circuit)
// ---------------------------------------------------------------------------

/** Context for on_approval_required dispatch. */
export interface ApprovalRequiredContext {
	conversationId: string;
	timestamp: string;
	toolName: string;
	toolParams: Record<string, unknown>;
	mode: string;
}

/**
 * Dispatch `on_approval_required` hooks sequentially and return the first
 * non-"pass" decision. Hooks that return "approved" or "rejected" on stdout
 * short-circuit the sequence. All other outputs (empty, errors, timeouts)
 * are treated as "pass".
 *
 * Only `execute_command` hooks are supported — `run_workflow` hooks are
 * skipped since they are fire-and-forget and cannot return a decision.
 *
 * No workflow override support: this event is not overridable by workflows
 * to prevent scoped workflows from self-approving their own tools.
 */
export async function dispatchOnApprovalRequired(
	context: ApprovalRequiredContext,
	settings: NotorSettings,
	vaultRootPath: string,
	extensionAutomations?: ToolEventAutomationAccessors,
): Promise<"approved" | "rejected" | "pass"> {
	const hooks = getEnabledHooks(settings.hooks, "on_approval_required");
	const automations = extensionAutomations?.getForToolEvent("on_approval_required", context.toolName) ?? [];

	if (hooks.length === 0 && automations.length === 0) return "pass";

	log.info("Dispatching on_approval_required hooks", {
		hooks: hooks.length,
		automations: automations.length,
		toolName: context.toolName,
	});

	const hookContext: HookContext = {
		conversationId: context.conversationId,
		hookEvent: "on_approval_required",
		timestamp: context.timestamp,
		toolName: context.toolName,
		toolParams: JSON.stringify(context.toolParams),
		mode: context.mode,
	};

	// Execute shell hooks sequentially; short-circuit on first decision
	for (const hook of hooks) {
		const actionType = hook.action_type ?? "execute_command";
		if (actionType === "run_workflow" || isRunCircuitAction(actionType)) {
			log.debug("Skipping non-command hook for on_approval_required", {
				hookId: hook.id,
				actionType,
			});
			continue;
		}

		const result = await executeHook(hook, hookContext, settings, vaultRootPath);
		if (result.success && result.stdout) {
			const decision = result.stdout.trim().toLowerCase();
			if (decision === "approved") {
				log.info("Hook approved tool call", { hookId: hook.id, toolName: context.toolName });
				return "approved";
			}
			if (decision === "rejected") {
				log.info("Hook rejected tool call", { hookId: hook.id, toolName: context.toolName });
				return "rejected";
			}
		}
	}

	// Execute extension automations sequentially with same semantics
	if (automations.length > 0 && extensionAutomations) {
		const automationCtx: Record<string, unknown> = {
			hookEvent: "on_approval_required",
			timestamp: context.timestamp,
			conversationId: context.conversationId,
			toolName: context.toolName,
			toolParams: context.toolParams,
			mode: context.mode,
		};

		for (const automation of automations) {
			try {
				const result = await extensionAutomations.execute(automation, automationCtx);
				if (typeof result === "string") {
					const decision = result.trim().toLowerCase();
					if (decision === "approved") {
						log.info("Automation approved tool call", {
							automation: automation.displayName ?? automation.filePath,
							toolName: context.toolName,
						});
						return "approved";
					}
					if (decision === "rejected") {
						log.info("Automation rejected tool call", {
							automation: automation.displayName ?? automation.filePath,
							toolName: context.toolName,
						});
						return "rejected";
					}
				}
			} catch (e) {
				const displayName = automation.displayName ?? automation.filePath;
				const message = e instanceof Error ? e.message : String(e);
				new Notice(`Approval automation error in ${displayName}: ${message}`);
				log.error("Approval automation execution failed", {
					automation: displayName,
					trigger: "on_approval_required",
					error: String(e),
					stack: e instanceof Error ? e.stack : undefined,
				});
			}
		}
	}

	log.info("All on_approval_required hooks returned pass", { toolName: context.toolName });
	return "pass";
}

// ---------------------------------------------------------------------------
// on_voice_command dispatch (awaited, sequential, first handler wins)
// ---------------------------------------------------------------------------

/** Context for `on_voice_command` automations (see docs/voice.md). */
export interface VoiceCommandContext {
	conversationId: string;
	timestamp: string;
	/** Exactly what was recognized. */
	rawTranscript: string;
	/** The transcript with any leading wake word removed. */
	transcript: string;
	/**
	 * True when the user addressed Notor with the wake word. False only for the
	 * short replies voice mode accepts without it while an approval or question
	 * is pending.
	 */
	addressed: boolean;
	/** The configured wake word (e.g. "Hey Notor"), for spoken help. */
	wakeWord: string;
	isTurnRunning: boolean;
	isSpeaking: boolean;
	/** Dictated text waiting to be sent after the current turn. */
	queuedText: string;
	pendingApproval: { toolName: string; parameters: Record<string, unknown>; count: number } | null;
	pendingInteraction:
		| { questions: Array<{ question: string; suggestions?: string[] }> }
		| { planReview: string }
		| null;
}

export interface VoiceCommandDispatchResult {
	handled: boolean;
	/** Display name or path of the automation that consumed the utterance. */
	handledBy?: string;
}

/** `{ handled: true }`, `true`, or the string "handled" all consume the utterance. */
function isVoiceCommandHandled(result: unknown): boolean {
	if (result === true) return true;
	if (typeof result === "string") return result.trim().toLowerCase() === "handled";
	return typeof result === "object" && result !== null && (result as { handled?: unknown }).handled === true;
}

/**
 * Dispatch a recognized utterance to `on_voice_command` automations.
 *
 * Unlike the fire-and-forget lifecycle events, automations run sequentially in
 * `notor-automation-order` and are awaited: the first one that reports the
 * utterance as handled stops the chain, and the voice loop then does not send
 * the utterance as a chat message. Errors are reported and skipped.
 */
export async function dispatchOnVoiceCommand(
	context: VoiceCommandContext,
	extensionAutomations?: LifecycleAutomationAccessors,
): Promise<VoiceCommandDispatchResult> {
	const automations = extensionAutomations?.getForTrigger("on_voice_command") ?? [];
	if (automations.length === 0 || !extensionAutomations) return { handled: false };

	const automationCtx: Record<string, unknown> = { hookEvent: "on_voice_command", ...context };
	for (const automation of automations) {
		const displayName = automation.displayName ?? automation.filePath;
		try {
			const result = await extensionAutomations.execute(automation, automationCtx);
			if (isVoiceCommandHandled(result)) {
				log.info("Voice command handled", { automation: displayName, addressed: context.addressed });
				return { handled: true, handledBy: displayName };
			}
		} catch (e) {
			const message = e instanceof Error ? e.message : String(e);
			new Notice(`Voice command automation error in ${displayName}: ${message}`);
			log.error("Voice command automation failed", {
				automation: displayName,
				trigger: "on_voice_command",
				error: String(e),
				stack: e instanceof Error ? e.stack : undefined,
			});
		}
	}
	return { handled: false };
}
