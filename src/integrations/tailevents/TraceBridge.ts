import * as vscode from "vscode"
import type { ClineMessage } from "@/shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"
import type { ClineMessageChange, MessageStateHandler } from "@/core/task/message-state"

const DEFAULT_API_BASE_URL = "http://127.0.0.1:8766"
const FLUSH_DELAY_MS = 250
const TRACE_MESSAGE_KINDS = new Set(["task", "tool", "completion_result", "error"])

export type TailEventsTraceBridgeConfig = {
	enabled: boolean
	apiBaseUrl: string
}

export type TailEventsTracePayload = {
	task_id: string
	cwd: string
	source: string
	messages: Array<Partial<ClineMessage>>
}

export type TailEventsPoster = (url: string, payload: TailEventsTracePayload) => Promise<void>

export type TailEventsTraceBridgeParams = {
	taskId: string
	cwd: string
	messageStateHandler: Pick<MessageStateHandler, "on" | "off">
	config?: TailEventsTraceBridgeConfig
	poster?: TailEventsPoster
	flushDelayMs?: number
}

export function readTailEventsTraceConfig(): TailEventsTraceBridgeConfig {
	try {
		const config = vscode.workspace.getConfiguration("cline")
		const enabled = config.get<boolean>("tailEvents.enabled", false)
		const apiBaseUrl = config.get<string>("tailEvents.apiBaseUrl", DEFAULT_API_BASE_URL)
		return {
			enabled,
			apiBaseUrl: apiBaseUrl || DEFAULT_API_BASE_URL,
		}
	} catch (error) {
		Logger.debug(`[TailEvents] Failed to read trace bridge configuration: ${String(error)}`)
		return {
			enabled: false,
			apiBaseUrl: DEFAULT_API_BASE_URL,
		}
	}
}

export function attachTailEventsTraceBridge(params: TailEventsTraceBridgeParams): TailEventsTraceBridge | undefined {
	const config = params.config ?? readTailEventsTraceConfig()
	if (!config.enabled) {
		return undefined
	}

	const bridge = new TailEventsTraceBridge({
		...params,
		config,
	})
	bridge.start()
	return bridge
}

export class TailEventsTraceBridge {
	private readonly taskId: string
	private readonly cwd: string
	private readonly messageStateHandler: Pick<MessageStateHandler, "on" | "off">
	private readonly config: TailEventsTraceBridgeConfig
	private readonly poster: TailEventsPoster
	private readonly flushDelayMs: number
	private readonly pendingMessages: Array<Partial<ClineMessage>> = []
	private readonly sentFingerprints = new Set<string>()
	private flushTimer: ReturnType<typeof setTimeout> | undefined
	private started = false

	constructor(params: TailEventsTraceBridgeParams & { config: TailEventsTraceBridgeConfig }) {
		this.taskId = params.taskId
		this.cwd = params.cwd
		this.messageStateHandler = params.messageStateHandler
		this.config = params.config
		this.poster = params.poster ?? defaultPoster
		this.flushDelayMs = params.flushDelayMs ?? FLUSH_DELAY_MS
	}

	start(): void {
		if (this.started) {
			return
		}
		this.messageStateHandler.on("clineMessagesChanged", this.handleMessageChange)
		this.started = true
	}

	dispose(): void {
		if (!this.started) {
			return
		}
		this.messageStateHandler.off("clineMessagesChanged", this.handleMessageChange)
		if (this.flushTimer) {
			clearTimeout(this.flushTimer)
			this.flushTimer = undefined
		}
		this.started = false
	}

	async flushNow(): Promise<void> {
		await this.flush()
	}

	private readonly handleMessageChange = (change: ClineMessageChange): void => {
		if (change.type !== "add" && change.type !== "update") {
			return
		}
		const message = change.message
		if (!message || !this.shouldSend(message)) {
			return
		}

		this.pendingMessages.push(toTraceMessage(message))
		this.scheduleFlush()
	}

	private shouldSend(message: ClineMessage): boolean {
		if (message.partial === true) {
			return false
		}
		const kind = message.ask ?? message.say
		if (!kind || !TRACE_MESSAGE_KINDS.has(kind)) {
			return false
		}

		const fingerprint = [
			message.ts,
			message.type,
			message.ask ?? "",
			message.say ?? "",
			message.text ?? "",
			message.reasoning ?? "",
		].join(":")
		if (this.sentFingerprints.has(fingerprint)) {
			return false
		}

		this.sentFingerprints.add(fingerprint)
		return true
	}

	private scheduleFlush(): void {
		if (this.flushTimer) {
			return
		}
		this.flushTimer = setTimeout(() => {
			this.flushTimer = undefined
			void this.flush()
		}, this.flushDelayMs)
	}

	private async flush(): Promise<void> {
		if (this.flushTimer) {
			clearTimeout(this.flushTimer)
			this.flushTimer = undefined
		}
		if (this.pendingMessages.length === 0) {
			return
		}

		const messages = this.pendingMessages.splice(0, this.pendingMessages.length)
		const payload: TailEventsTracePayload = {
			task_id: this.taskId,
			cwd: this.cwd,
			source: "cline-tracebridge",
			messages,
		}

		try {
			await this.poster(buildEndpointUrl(this.config.apiBaseUrl), payload)
		} catch (error) {
			Logger.debug(`[TailEvents] Failed to post Cline trace batch: ${String(error)}`)
		}
	}
}

export function toTraceMessage(message: ClineMessage): Partial<ClineMessage> {
	return {
		ts: message.ts,
		type: message.type,
		ask: message.ask,
		say: message.say,
		text: message.text,
		reasoning: message.reasoning,
		files: message.files,
		partial: message.partial,
		commandCompleted: message.commandCompleted,
		isOperationOutsideWorkspace: message.isOperationOutsideWorkspace,
		conversationHistoryIndex: message.conversationHistoryIndex,
		conversationHistoryDeletedRange: message.conversationHistoryDeletedRange,
	}
}

function buildEndpointUrl(apiBaseUrl: string): string {
	return `${apiBaseUrl.replace(/\/$/, "")}/api/v1/host/cline/events`
}

async function defaultPoster(url: string, payload: TailEventsTracePayload): Promise<void> {
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
		},
		body: JSON.stringify(payload),
	})
	if (!response.ok) {
		throw new Error(`TailEvents trace post failed with status ${response.status}`)
	}
}
