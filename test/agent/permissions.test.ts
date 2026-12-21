import {
  Approval,
  type ApprovalRequest,
  evaluatePermission,
  Permission,
  type PermissionEvents,
  type PermissionRule,
  permissionsPlugin,
  permissionVisible
} from "@etsc/agent-permissions"
import {
  Agents,
  decodeSessionEvent,
  Llm,
  memorySessionPersistencePlugin,
  Model,
  plugin as runtime,
  ToolError,
  Tools,
  toolsPlugin
} from "@etsc/agent-runtime"
import { boot } from "@etsc/app-boot"
import { App, Cordis, type Events, Plugin } from "@etsc/core"
import { expect, test } from "bun:test"
import { Effect, Exit, Fiber, Queue, Result, Schema, Scope } from "effect"
import { LanguageModel } from "effect/ai"
import assert from "node:assert/strict"
import { withMixedRuntimeProfile } from "../../examples/mixed-runtime/Profile.ts"
import { modelStream } from "./model-stream.ts"

test("last match wins, blanket denial hides only actions without exceptions and commands match literally", () => {
  const rules: Array<PermissionRule> = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "/repo/*", effect: "allow" },
    { action: "read", resource: "*/private/*", effect: "ask" },
    { action: "shell", resource: "echo *", effect: "allow" }
  ]
  expect(evaluatePermission([], { action: "read", resource: "a" })).toBe("ask")
  expect(evaluatePermission(rules, { action: "read", resource: "/repo/a/b" })).toBe("allow")
  expect(evaluatePermission(rules, { action: "read", resource: "/repo/private/key" })).toBe("ask")
  expect(evaluatePermission(rules, { action: "read", resource: "/repox/file" })).toBe("deny")
  expect(evaluatePermission(rules, { action: "shell", resource: "echo *" })).toBe("allow")
  expect(evaluatePermission(rules, { action: "shell", resource: "echo ok && date" })).toBe("deny")
  expect(permissionVisible(rules, "read")).toBe(true)
  expect(permissionVisible(rules, "edit")).toBe(false)
  expect(permissionVisible(rules, "read", "/elsewhere")).toBe(false)
  expect(() => permissionsPlugin({ rules: [{ action: "", resource: "*", effect: "ask" }] })).toThrow()
})

const listen = Effect.fnUntraced(function*(events: Events.Events<PermissionEvents>) {
  const requests = yield* Queue.unbounded<ApprovalRequest>()
  yield* events.on("etsc/approval/requested", (request) => Queue.offer(requests, request))
  return Queue.take(requests)
})

test("noninteractive ask fails closed, a denial beats ask, and hooks can still veto an allow", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(Plugin.mergeAll(
      toolsPlugin(),
      permissionsPlugin({
        rules: [
          { action: "outside", resource: "*", effect: "deny" },
          { action: "ok", resource: "*", effect: "allow" }
        ]
      })
    ))
    const tools = yield* app.registry.get(Tools)
    const approval = yield* app.registry.get(Approval)
    const decisions: Array<string> = []
    yield* app.events.on("etsc/permission/decision", (event) =>
      Effect.sync(() => {
        decisions.push(event.outcome)
      }))
    for (const name of ["unknown", "ok"]) {
      yield* tools.register({
        name,
        description: name,
        inputSchema: Schema.toStandardSchemaV1(Schema.String),
        run: Effect.succeed
      })
    }
    expect((yield* Effect.flip(tools.execute("unknown", 1))).message).toContain("Invalid input")
    expect((yield* Effect.flip(tools.execute("unknown", "hello"))).message).toContain("unavailable")
    expect(
      (yield* Effect.flip(tools.authorize({
        tool: "read",
        targets: [
          { action: "read", resource: "a" },
          { action: "outside", resource: "a" }
        ]
      }))).message
    ).toContain("denied")
    expect(yield* approval.pending).toEqual([])
    expect(yield* tools.execute("ok", "works")).toBe("works")
    yield* app.events.on(
      "etsc/tools/pre-execute",
      () => Effect.fail(new ToolError({ message: "veto" }))
    )
    expect((yield* Effect.flip(tools.execute("ok", "no"))).message).toBe("veto")
    expect(decisions).toEqual(["unavailable", "deny", "allow"])
  }))))

test("headless approvals bind id, session, full resource and cwd, with no grants on cancellation or rejection", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(Plugin.mergeAll(toolsPlugin(), permissionsPlugin({ interactive: true })))
    const policy = yield* app.registry.get(Permission)
    const approval = yield* app.registry.get(Approval)
    const next = yield* listen(app.events)
    const check = (sessionId: string, cwd = "/a", resource = "pwd") =>
      policy.authorize({ tool: "shell", sessionId, targets: [{ action: "shell", resource, cwd }] })
    const first = yield* check("a").pipe(Effect.forkChild)
    const request = yield* next
    expect(yield* approval.pending).toEqual([request])
    expect(yield* approval.respond({ id: request.id, sessionId: "b", decision: "allow-once" })).toBe(false)
    expect(yield* approval.respond({ ...request, decision: "allow-session" })).toBe(true)
    expect(yield* approval.respond({ ...request, decision: "reject" })).toBe(false)
    yield* Fiber.join(first)
    yield* check("a")
    for (const call of [check("b"), check("a", "/b"), check("a", "/a", "pwd && date")]) {
      const fiber = yield* Effect.forkChild(Effect.flip(call))
      const pending = yield* next
      expect(yield* approval.respond({ ...pending, decision: "reject" })).toBe(true)
      expect((yield* Fiber.join(fiber)).message).toContain("rejected")
    }
    yield* policy.clearSession("a")
    const cancelled = yield* Effect.forkChild(Effect.flip(check("a")))
    expect(yield* approval.cancel(yield* next)).toBe(true)
    expect((yield* Fiber.join(cancelled)).message).toContain("cancelled")
    const direct = yield* Effect.forkChild(
      policy.authorize({ tool: "read", targets: [{ action: "read", resource: "a" }] })
    )
    const single = yield* next
    expect(yield* approval.respond({ ...single, decision: "allow-session" })).toBe(false)
    expect(yield* approval.respond({ ...single, decision: "allow-once" })).toBe(true)
    yield* Fiber.join(direct)
    expect(yield* approval.pending).toEqual([])
  }))))

test("interactive approvals expire and drop late replies", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(
      Plugin.mergeAll(toolsPlugin(), permissionsPlugin({ interactive: true, timeoutMs: 20 }))
    )
    const policy = yield* app.registry.get(Permission)
    const approval = yield* app.registry.get(Approval)
    const next = yield* listen(app.events)
    const failure = yield* Effect.flip(policy.authorize({ tool: "read", targets: [{ action: "read", resource: "a" }] }))
    expect(failure.message).toContain("timeout")
    expect(yield* approval.pending).toEqual([])
    expect(yield* approval.respond({ ...yield* next, decision: "allow-once" })).toBe(false)
  }))))

test("agent cancellation closes pending approvals, only approved calls start, and audit data stays out of history", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(
      Plugin.mergeAll(memorySessionPersistencePlugin(), runtime(), permissionsPlugin({ interactive: true }))
    )
    const approval = yield* app.registry.get(Approval)
    const events = app.events
    const next = yield* listen(events)
    const outcomes: Array<string> = []
    yield* events.on("etsc/approval/resolved", ({ outcome }) =>
      Effect.sync(() => {
        outcomes.push(outcome)
      }))
    const tools = yield* app.registry.get(Tools)
    let executions = 0
    yield* tools.register({
      name: "probe",
      description: "Count executions",
      inputSchema: Schema.toStandardSchemaV1(Schema.Struct({})),
      run: () => Effect.sync(() => ++executions)
    })
    let id = 0
    const llm = yield* app.registry.get(Llm)
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die("Expected streaming"),
      streamText: ({ prompt }) =>
        modelStream(Effect.sync(() =>
          prompt.content.at(-1)?.role === "tool"
            ? [{ type: "text-delta", id: "reply", delta: "Done" }]
            : [{ type: "tool-call", id: String(++id), name: "probe", params: {} }]
        ))
    })
    const ref = Model.make({ providerId: "test", id: "test" })
    yield* llm.registerProvider(ref.providerId, () => Effect.succeed(model))
    const agent = yield* (yield* app.registry.get(Agents)).create({ model: ref })
    for (const decision of ["allow-once", "reject", "cancel"] as const) {
      const turn = yield* agent.send("probe").pipe(Effect.forkChild)
      const request = yield* next
      const turnId = yield* agent.activeTurn
      assert(turnId)
      expect(request.sessionId).toBe(agent.id)
      expect(request.turnId).toBe(turnId)
      expect(request.callId).toBe(String(id))
      expect(request.targets).toEqual([{ action: "probe", resource: "probe" }])
      expect(yield* approval.respond({ ...request, decision: "allow-session" })).toBe(false)
      if (decision === "cancel") {
        expect(yield* agent.cancelTurn(turnId)).toBe(true)
        expect(Exit.isFailure(yield* Fiber.await(turn))).toBe(true)
        expect(yield* approval.respond({ ...request, decision: "allow-once" })).toBe(false)
      } else {
        expect(yield* approval.respond({ ...request, decision })).toBe(true)
        expect(yield* Fiber.join(turn)).toBe("Done")
      }
      expect(yield* approval.pending).toEqual([])
      expect(JSON.stringify(yield* agent.session.records)).not.toContain(request.id)
    }
    expect(outcomes).toEqual(["allow-once", "reject", "cancelled"])
    expect(executions).toBe(1)
    const eventsInSession = (yield* agent.session.records).flatMap(({ data }) => {
      const decoded = decodeSessionEvent(data)
      return Result.isSuccess(decoded) ? [decoded.success] : []
    })
    expect(eventsInSession.filter(({ kind }) => kind === "tool-started")).toEqual([{ kind: "tool-started", id: "1" }])
    expect(eventsInSession.filter(({ kind }) => kind === "tool-result")).toHaveLength(3)
  }))))

test("mixed runtime protects native and DSH definitions, including direct Cordis dispatch", () =>
  withMixedRuntimeProfile("toml", (profile) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { launched } = yield* boot(profile)
      const tools = yield* launched.registry.get(Tools)
      const seen: Array<string> = []
      yield* tools.registerPolicy({
        visible: () => true,
        authorize: ({ targets }) => {
          seen.push(targets[0].resource)
          return Effect.fail(new ToolError({ message: "denied" }))
        }
      })
      yield* tools.register({
        name: "custom",
        description: "Custom",
        inputSchema: Schema.toStandardSchemaV1(Schema.Struct({ name: Schema.String })),
        permission: { action: "read", resolve: ({ name }) => Effect.succeed({ resource: name }) },
        run: () => Effect.die("Must not run")
      })
      expect((yield* Effect.flip(tools.execute("custom", { name: "file" }))).message).toContain("denied")
      expect((yield* Effect.flip(tools.execute("load_workspace_dependencies", {}))).message).toContain("denied")
      const ctx = yield* Cordis.Context.from(launched)
      const direct = ctx.get("tools") as {
        get: (name: string) => {
          execute: (input: unknown, context: { signal: AbortSignal }) => Promise<unknown>
        }
      }
      for (const name of ["custom", "load_workspace_dependencies"]) {
        const result = yield* Effect.result(
          Effect.tryPromise(() =>
            direct.get(name).execute(name === "custom" ? { name: "file" } : {}, {
              signal: new AbortController().signal
            })
          )
        )
        expect(Result.isFailure(result)).toBe(true)
      }
      expect(seen).toEqual(["file", "load_workspace_dependencies", "file", "load_workspace_dependencies"])
    })))))

test("unloading a policy invalidates old snapshots and fails closed until replacement", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(toolsPlugin())
    const tools = yield* app.registry.get(Tools)
    yield* tools.register({
      name: "probe",
      description: "probe",
      inputSchema: Schema.toStandardSchemaV1(Schema.String),
      run: Effect.succeed
    })
    const original = yield* tools.snapshot
    const policy = { visible: () => true, authorize: () => Effect.void }
    const snapshot = yield* Effect.scoped(Effect.gen(function*() {
      yield* tools.registerPolicy(policy)
      expect((yield* Effect.flip(tools.registerPolicy(policy))).message).toContain("already registered")
      expect((yield* Effect.flip(original.execute("probe", "old"))).message).toContain("no longer available")
      return yield* tools.snapshot
    }))
    expect(yield* tools.list).toEqual([])
    expect((yield* Effect.flip(snapshot.execute("probe", "expired"))).message).toContain("no longer available")
    expect((yield* Effect.flip(tools.execute("probe", "closed"))).message).toContain("unavailable")
    yield* tools.registerPolicy({ ...policy })
    expect(yield* tools.execute("probe", "new")).toBe("new")
  }))))

test("disposing the approval service releases all concurrent waiters", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const scope = yield* Scope.fork(yield* Effect.scope)
    const app = yield* App.launch(Plugin.mergeAll(toolsPlugin(), permissionsPlugin({ interactive: true }))).pipe(
      Scope.provide(scope)
    )
    const approval = yield* app.registry.get(Approval)
    const next = yield* listen(app.events)
    const ask = (resource: string) => approval.request({ tool: "read", targets: [{ action: "read", resource }] })
    const left = yield* Effect.forkChild(ask("a"))
    const right = yield* Effect.forkChild(ask("b"))
    const first = yield* next
    yield* next
    expect(yield* approval.pending).toHaveLength(2)
    yield* Scope.close(scope, Exit.void)
    expect(yield* Fiber.join(left)).toBe("cancelled")
    expect(yield* Fiber.join(right)).toBe("cancelled")
    expect(yield* approval.pending).toEqual([])
    expect(yield* approval.respond({ ...first, decision: "allow-once" })).toBe(false)
  }))))

test("changing only the environment binding invalidates session grants and pending approvals", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const app = yield* App.launch(Plugin.mergeAll(toolsPlugin(), permissionsPlugin({ interactive: true })))
    const policy = yield* app.registry.get(Permission)
    const approval = yield* app.registry.get(Approval)
    const tools = yield* app.registry.get(Tools)
    const next = yield* listen(app.events)
    let bindingId = "first"
    const target = () => ({ action: "read", resource: "/repo/a", bindingId })
    const check = () => policy.authorize({ tool: "read", sessionId: "same", targets: [target()] })
    const first = yield* Effect.forkChild(check())
    expect(yield* approval.respond({ ...yield* next, decision: "allow-session" })).toBe(true)
    yield* Fiber.join(first)
    yield* check()
    bindingId = "second"
    const second = yield* Effect.forkChild(Effect.flip(check()))
    expect(yield* approval.respond({ ...yield* next, decision: "reject" })).toBe(true)
    expect((yield* Fiber.join(second)).message).toContain("rejected")
    yield* tools.register({
      name: "read",
      description: "Read",
      inputSchema: Schema.toStandardSchemaV1(Schema.String),
      permission: { action: "read", resolve: () => Effect.succeed({ resource: "/repo/a", bindingId }) },
      run: () => Effect.die("stale approval executed")
    })
    const pending = yield* Effect.forkChild(Effect.flip(tools.execute("read", "a")))
    const request = yield* next
    bindingId = "third"
    expect(yield* approval.respond({ ...request, decision: "allow-once" })).toBe(true)
    expect((yield* Fiber.join(pending)).message).toContain("target changed")
  }))))
