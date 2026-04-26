import { describe, it } from "mocha"
import "should"
import should from "should"
import { MessageStateHandler } from "../../../core/task/message-state"
import { TaskState } from "../../../core/task/TaskState"
import { attachTailEventsTraceBridge, TailEventsTracePayload, toTraceMessage } from "../TraceBridge"
import { ClineMessage } from "../../../shared/ExtensionMessage"

function createTestHandler(): MessageStateHandler {
	return new MessageStateHandler({
		taskId: "test-task-id",
		ulid: "test-ulid",
		taskState: new TaskState(),
		updateTaskHistory: async () => [],
	})
}

function emitMessage(handler: MessageStateHandler, message: ClineMessage): void {
	handler.emit("clineMessagesChanged", {
		type: "add",
		messages: [message],
		index: 0,
		message,
	})
}

function toolMessage(ts: number, payload: Record<string, unknown>, partial = false): ClineMessage {
	return {
		ts,
		type: "say",
		say: "tool",
		text: JSON.stringify(payload),
		partial,
	}
}

describe("TailEvents TraceBridge", () => {
	it("does not attach when disabled", () => {
		const handler = createTestHandler()
		const bridge = attachTailEventsTraceBridge({
			taskId: "task-disabled",
			cwd: "/workspace",
			messageStateHandler: handler,
			config: { enabled: false, apiBaseUrl: "http://127.0.0.1:8766" },
		})

		should.not.exist(bridge)
	})

	it("posts non-partial message batches when enabled", async () => {
		const handler = createTestHandler()
		const posts: Array<{ url: string; payload: TailEventsTracePayload }> = []
		const bridge = attachTailEventsTraceBridge({
			taskId: "task-enabled",
			cwd: "/workspace",
			messageStateHandler: handler,
			config: { enabled: true, apiBaseUrl: "http://127.0.0.1:8766" },
			flushDelayMs: 60_000,
			poster: async (url, payload) => {
				posts.push({ url, payload })
			},
		})

		should.exist(bridge)
		emitMessage(handler, toolMessage(1, { tool: "readFile", path: "target.py" }, true))
		emitMessage(handler, {
			ts: 1.5,
			type: "say",
			say: "api_req_started",
			text: JSON.stringify({ modelId: "do-not-send" }),
		})
		emitMessage(handler, toolMessage(2, { tool: "editedExistingFile", path: "target.py", diff: "-1\n+2" }))
		await bridge!.flushNow()

		posts.length.should.equal(1)
		posts[0].url.should.equal("http://127.0.0.1:8766/api/v1/host/cline/events")
		posts[0].payload.task_id.should.equal("task-enabled")
		posts[0].payload.cwd.should.equal("/workspace")
		posts[0].payload.messages.length.should.equal(1)
		posts[0].payload.messages[0].text?.should.containEql("editedExistingFile")
		should.not.exist((posts[0].payload.messages[0] as any).modelInfo)
		bridge!.dispose()
	})

	it("does not throw when posting fails", async () => {
		const handler = createTestHandler()
		const bridge = attachTailEventsTraceBridge({
			taskId: "task-failure",
			cwd: "/workspace",
			messageStateHandler: handler,
			config: { enabled: true, apiBaseUrl: "http://127.0.0.1:8766" },
			flushDelayMs: 60_000,
			poster: async () => {
				throw new Error("network down")
			},
		})

		emitMessage(handler, toolMessage(3, { tool: "newFileCreated", path: "created.py", content: "x = 1\n" }))
		await bridge!.flushNow()
		bridge!.dispose()
	})

	it("sanitizes messages before sending", () => {
		const message = {
			...toolMessage(4, { tool: "editedExistingFile", path: "target.py", diff: "-1\n+2" }),
			modelInfo: { modelId: "secret-model-config" },
			images: ["data:image/png;base64,secret"],
		} as ClineMessage

		const sanitized = toTraceMessage(message)

		should.not.exist((sanitized as any).modelInfo)
		should.not.exist((sanitized as any).images)
		sanitized.text?.should.containEql("editedExistingFile")
	})
})
