import { EventErrorCode } from "./eventsErrors.js";
import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { OpenCodeBackend, type QueryInput } from "./opencode.js";
import { HostBackend, CommandAdmissionError } from "./host.js";
import { exposedUnion, variantsOf, withoutFields, publicInputSchema } from "./schema.js";
import { VERSION } from "./version.js";
import { loadBuildInfo } from "./buildInfo.js";
import { safeError, AdmissionError, ConnectorError, SessionDeleteError } from "./bounds.js";
import { ProtocolErrorCode, ProtocolError } from "@modelcontextprotocol/server";
import { Events, EVENT_NAME, eventArgumentsSchema } from "./events.js";
import type { ServerContext, ContentBlock } from "@modelcontextprotocol/server";
import { toolErrorSchema, continuationSchema, outputSchemas, outputVariant, queryOutputSchema } from "./results.js";
import { CODEX_MODES, CODEX_ACTIONS, CODEX_QUERY_TYPES } from "./codex.js";
import { BrowserBackend } from "./browser/backend.js";
import { registerBrowserTools } from "./browser/tools.js";

const runtimeSchema = z.enum(["opencode", "codex"]).optional().describe("Worker runtime; omission selects OpenCode. Retain runtime with sessionId. Codex uses native ACP identities and has a narrower connector API.");
const opencodeRuntimeSchema = z.literal("opencode").optional().describe("OpenCode-only operation; omission selects OpenCode.");
const codexUnsupportedStartFields = ["model", "agent", "variant", "permissions", "forkFromSessionId", "beforeMessageId", "title", "files", "agents", "skills"] as const;

const pageShape = { offset: z.number().int().min(0).optional().meta({ default: 0 }), limit: z.number().int().min(1).max(50).optional().describe("Page size: integer 1..50; defaults to 25.").meta({ default: 25 }), fingerprint: z.string().min(1).optional() };
const textShape = { textOffset: z.number().int().min(0).optional().describe("UTF-16 text offset; nonzero continuation requires textFingerprint.").meta({ default: 0 }), textLimit: z.number().int().min(1).max(12000).optional().describe("Text page size: integer 1..12,000 UTF-16 code units; defaults to 12,000.").meta({ default: 12000 }), textFingerprint: z.string().min(1).optional() };
const mentionSchema = z.object({ start: z.number().int().min(0), end: z.number().int().min(0), text: z.string().max(65536) }).strict();
const attachmentShape = {
  files: z.array(z.object({ uri: z.string().min(1).max(90000), name: z.string().max(4096).optional(), description: z.string().max(2000).optional(), mention: mentionSchema.optional() }).strict()).max(20).optional(),
  agents: z.array(z.object({ name: z.string().min(1).max(256).describe("Canonical catalog agent ID used as prompt context, not executing selection or delegated child admission."), mention: mentionSchema.optional() }).strict()).max(20).optional().describe("Native agent prompt context; does not select the executing agent or admit child execution."),
  skills: z.array(z.object({ id: z.string().min(1).max(4096), mention: mentionSchema.optional() }).strict()).max(20).optional(),
};
export const permissionsSchema = z.array(z.object({ action: z.string().min(1).max(256), resource: z.string().min(1).max(4096), effect: z.enum(["allow", "deny", "ask"]) }).strict()).max(100);

export const hostInspectSchema = exposedUnion("type", [
  z.object({ type: z.literal("list").describe("List directory entries; continue with the returned fingerprint."), cwd: z.string().min(1), path: z.string().optional(), ...pageShape }),
  z.object({ type: z.literal("read").describe("Read bounded file bytes; offset continuation requires the returned fingerprint. image selects one small signature-checked image."), cwd: z.string().min(1), path: z.string().min(1), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(65536).optional(), fingerprint: z.string().min(1).optional(), image: z.boolean().optional() }),
  z.object({ type: z.literal("find").describe("Search filenames only (not file contents); results cap at 50."), cwd: z.string().min(1), query: z.string().min(1), fileType: z.enum(["file", "directory"]).optional(), limit: z.number().int().min(1).max(50).optional() }),
  z.object({ type: z.literal("vcs"), cwd: z.string().min(1) }),
  z.object({ type: z.literal("vcsStatus"), cwd: z.string().min(1), ...pageShape }),
  z.object({ type: z.literal("vcsBranch").describe("List native branch names; optional search filters natively and pages are fingerprinted."), cwd: z.string().min(1), search: z.string().min(1).max(256).optional(), ...pageShape }),
  z.object({ type: z.literal("vcsDiff"), cwd: z.string().min(1), mode: z.enum(["working", "branch", "committed"]).optional(), base: z.string().min(1).optional(), file: z.string().min(1).optional(), ...pageShape, ...textShape }),
  z.object({ type: z.literal("commands"), cwd: z.string().min(1), sessionId: z.string().min(1).optional(), ...pageShape }),
  z.object({ type: z.literal("terminalScreen").describe("Read a rendered screen owned by the session; this is not byte replay or proof of process success."), cwd: z.string().min(1), sessionId: z.string().min(1), lines: z.number().int().min(1).max(1000).optional(), ...textShape }).strict(),
  z.object({ type: z.literal("terminalSnapshot").describe("Read a rendered persistent-PTY snapshot by canonical handle; checkpoint bytes are excluded."), cwd: z.string().min(1), id: z.string().min(1), ...textShape }).strict(),
]);
export const hostWriteSchema = z.object({ cwd: z.string().min(1), path: z.string().min(1), encoding: z.enum(["utf8", "base64"]), data: z.string().max(90000), overwrite: z.boolean(), expectedFingerprint: z.string().min(1).optional() }).strict();
export const worktreeSchema = exposedUnion("action", [
  z.object({ action: z.literal("list").describe("List project worktrees; only this operation has pagination."), cwd: z.string().min(1), projectId: z.string().min(1).optional(), ...pageShape }).strict(),
  z.object({ action: z.literal("create").describe("Create at an explicit absolute destination; branch selects an existing Git ref, while name asks native code to create a branch."), cwd: z.string().min(1), projectId: z.string().min(1).optional(), directory: z.string().min(1), branch: z.string().max(256).optional(), name: z.string().max(256).optional() }).strict(),
  z.object({ action: z.literal("remove").describe("Remove an inventoried project worktree; force is an explicit native removal choice."), cwd: z.string().min(1), projectId: z.string().min(1).optional(), directory: z.string().min(1), force: z.boolean() }).strict(),
  z.object({ action: z.literal("refresh").describe("Refresh native project worktree inventory."), cwd: z.string().min(1), projectId: z.string().min(1).optional() }).strict(),
]);
const handleShape = { cwd: z.string().min(1), id: z.string().min(1) };
const ptyHandleShape = { ...handleShape, kind: z.enum(["pty", "persistentPty"]) };
const commandShape = { cwd: z.string().min(1), command: z.string().min(1).max(65536), title: z.string().max(2000).optional() };
export const commandStartSchema = exposedUnion("kind", [
  z.object({ kind: z.literal("shell").describe("Run a native shell command string; timeout limits execution and retained output is read separately."), ...commandShape, timeoutMs: z.number().int().min(1).max(86400000).optional() }),
  z.object({ kind: z.literal("pty").describe("Run an executable with separate args in an ordinary PTY; replay attachment ends at exit."), ...commandShape, args: z.array(z.string().max(4096)).max(100).optional() }),
  z.object({ kind: z.literal("persistentPty").describe("Experimental session-bound PTY; cwd must match the session and native retention/observer cleanup applies."), ...commandShape, sessionId: z.string().min(1), args: z.array(z.string().max(4096)).max(100).optional(), rows: z.number().int().min(1).max(1000).optional(), cols: z.number().int().min(1).max(1000).optional() }),
]);
export const commandRunSchema = z.object({
  cwd: z.string().min(1).describe("Absolute working directory; returned native canonical cwd owns the handle."),
  command: z.string().min(1).max(65536),
  timeoutMs: z.number().int().min(1).max(86400000).optional().describe("Native process timeout in milliseconds: 1..86,400,000; defaults to 120,000. Independent of waitMs.").meta({ default: 120000 }),
  waitMs: z.number().int().min(0).max(20000).optional().describe("Observation budget after admission: 0..20,000 ms; defaults to 10,000. Expiry leaves the native process running.").meta({ default: 10000 }),
  limit: z.number().int().min(1).max(65536).optional().describe("Maximum source-output bytes: 1..65,536; defaults to 12,000. JSON bounds may return an earlier read continuation.").meta({ default: 12000 }),
}).strict();
const terminalInput = z.object({
  ...ptyHandleShape,
  text: z.string().max(16384).optional().describe("Literal input, up to 16 KiB in UTF-8. Omit when sending a key."),
  key: z.enum(["Ctrl+C", "Ctrl+D"]).optional().describe("Send a control character instead of literal text."),
  takeover: z.boolean().optional(),
}).strict().refine(({ text, key }) => (text === undefined) !== (key === undefined), "Provide exactly one of text or key")
  .meta({ oneOf: [{ required: ["text"] }, { required: ["key"] }] });
export const querySchema = exposedUnion("type", [
  z.object({ runtime: runtimeSchema, type: z.literal("sessionDiff"), sessionId: z.string().min(1), from: z.string().min(1).optional(), to: z.string().min(1).optional(), context: z.number().int().min(0).max(1000).optional(), file: z.string().min(1).optional(), ...pageShape, ...textShape }).strict(),
  z.object({ runtime: runtimeSchema, type: z.literal("inbox"), sessionId: z.string().min(1), inboxId: z.string().min(1).optional(), ...pageShape, ...textShape }).strict(),
  z.object({ runtime: runtimeSchema, type: z.literal("skill"), cwd: z.string().min(1).optional(), skillId: z.string().min(1), ...textShape }).strict(),
  z.object({ runtime: runtimeSchema, type: z.literal("tools"), sessionId: z.string().min(1), messageId: z.string().min(1), ...pageShape }).strict(),
  z.object({ runtime: runtimeSchema, type: z.literal("tool"), sessionId: z.string().min(1), messageId: z.string().min(1), toolId: z.string().min(1), field: z.enum(["input", "content", "error"]), contentIndex: z.number().int().min(0).optional(), ...textShape }).strict(),
  z.object({ runtime: runtimeSchema, type: z.literal("models"), cwd: z.string().min(1).optional(), view: z.enum(["compact", "full"]).optional().describe("Compact retains native IDs, enabled state, pricing, input modalities and variants; full adds model specifications. Defaults to compact."), ...pageShape }),
  z.object({ runtime: runtimeSchema, type: z.literal("agents"), cwd: z.string().min(1).optional().describe("Select project context; response returns the native resolved location."), view: z.enum(["compact", "full"]).optional().describe("Defaults to compact catalog; full includes instructions and raw permission pages."), includeHidden: z.boolean().optional().describe("Defaults to false; true includes native internal agents."), ...pageShape }).strict(),
  z.object({ runtime: runtimeSchema, type: z.literal("agent"), cwd: z.string().min(1).optional(), agentId: z.string().min(1), field: z.enum(["system", "description", "permissions"]).optional(), ...textShape, ...pageShape }).strict(),
  z.object({ runtime: runtimeSchema, type: z.literal("messages"), ...pageShape, sessionId: z.string().min(1), cursor: z.string().min(1).optional(), order: z.enum(["asc", "desc"]).optional(), limit: z.number().int().min(1).max(50).optional() }).refine((input) => !input.cursor || !input.order, { message: "native message cursor cannot be combined with order", path: ["order"] }).meta({ not: { required: ["cursor", "order"] } }),
  z.object({ runtime: runtimeSchema, type: z.literal("message"), sessionId: z.string().min(1), messageId: z.string().min(1), field: z.enum(["summary", "recent"]).optional().describe("Compaction only: page the full native summary or recent text instead of the bounded preview."), ...textShape }),
  z.object({ runtime: runtimeSchema, type: z.literal("permissions"), sessionId: z.string().min(1), section: z.enum(["rules", "pending"]).optional().describe("Read raw ordered session rules or native pending requests."), ...pageShape }).strict(),
  z.object({ runtime: runtimeSchema, type: z.literal("savedApprovals"), sessionId: z.string().min(1), ...pageShape }),
  z.object({ runtime: runtimeSchema, type: z.literal("runtime"), cwd: z.string().min(1), ...pageShape }),
  z.object({ runtime: runtimeSchema, type: z.literal("skills"), cwd: z.string().min(1).optional(), ...pageShape }),
  z.object({ runtime: runtimeSchema, type: z.literal("providers"), cwd: z.string().min(1).optional(), ...pageShape }),
  z.object({ runtime: runtimeSchema, type: z.literal("usage") }),
  z.object({ runtime: runtimeSchema,
    type: z.literal("sessions"),
    cursor: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(50).optional().describe("OpenCode-only page size; defaults to 25. Codex uses its native page size."),
    cwd: z.string().min(1).optional(),
    searchTerm: z.string().min(1).optional(),
  }),
  z.object({ runtime: runtimeSchema, type: z.literal("session"), sessionId: z.string().min(1) }),
]);

const formValueSchema = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);
export const actSchema = exposedUnion("action", [
  z.object({ runtime: runtimeSchema, action: z.literal("steer"), sessionId: z.string().min(1), instruction: z.string().min(1).max(65536), ...attachmentShape }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("cancelInbox"), sessionId: z.string().min(1), inboxId: z.string().min(1) }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("updateInbox"), sessionId: z.string().min(1), inboxId: z.string().min(1), delivery: z.enum(["steer", "queue"]) }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("compact"), sessionId: z.string().min(1), delivery: z.enum(["steer", "queue"]).optional() }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("command").describe("Admit a catalogued native session command; upstream returns no message identity."), sessionId: z.string().min(1), name: z.string().min(1).max(256), text: z.string().max(65536), delivery: z.enum(["steer", "queue"]).optional().describe("Native steer or queue delivery."), ...attachmentShape }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("invokeSkill"), sessionId: z.string().min(1), skillId: z.string().min(1), resume: z.boolean().optional() }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("interrupt"), sessionId: z.string().min(1) }),
  z.object({ runtime: runtimeSchema,
    action: z.literal("respondPermission"),
    sessionId: z.string().min(1),
    requestId: z.string().min(1),
    decision: z.enum(["once", "always", "reject"]).optional(),
    optionId: z.string().min(1).max(512).optional().describe("Codex only: an exact optionId advertised by this pending native request."),
    message: z.string().optional(),
  }).refine(input => input.runtime === "codex" ? !!input.optionId && input.decision === undefined && input.message === undefined : !!input.decision && input.optionId === undefined, { message: "Codex requires optionId; OpenCode requires decision" }).meta({ if: { properties: { runtime: { const: "codex" } }, required: ["runtime"] }, then: { required: ["optionId"], not: { anyOf: [{ required: ["decision"] }, { required: ["message"] }] } }, else: { required: ["decision"], not: { required: ["optionId"] } } }),
  z.object({ runtime: runtimeSchema,
    action: z.literal("respondForm"),
    sessionId: z.string().min(1),
    formId: z.string().min(1),
    answer: z.record(z.string(), formValueSchema).refine(answer => Object.entries(answer).reduce((count, [, value]) => count + 1 + (Array.isArray(value) ? value.length : 1), 0) <= 4092, { message: "Form answer exceeds the maximum of 4096 elements" }),
  }),
  z.object({ runtime: runtimeSchema, action: z.literal("cancelForm"), sessionId: z.string().min(1), formId: z.string().min(1) }),
  z.object({ runtime: z.enum(["opencode", "codex"]).describe("Required for destructive deletion; no default runtime."), action: z.literal("delete"), sessionId: z.string().min(1) }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("revertStage").describe("Stage native session revert for a canonical message; this does not restore files until commit."), sessionId: z.string().min(1), messageId: z.string().min(1), files: z.boolean().optional().describe("Pass the native file-revert option; omitted preserves OpenCode default.") }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("revertClear").describe("Clear a staged native session revert without committing it."), sessionId: z.string().min(1) }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("revertCommit").describe("Commit the currently staged native session revert."), sessionId: z.string().min(1) }).strict(),
  z.object({ runtime: runtimeSchema, action: z.literal("switchModel"), sessionId: z.string().min(1), model: z.string().min(1), variant: z.string().min(1).optional() }),
  z.object({ runtime: runtimeSchema, action: z.literal("switchAgent"), sessionId: z.string().min(1), agent: z.string().min(1).describe("Executing canonical agent ID from the effective catalog; persisted session selection is read back. This does not create or edit an agent.") }),
  z.object({ runtime: runtimeSchema, action: z.literal("setPermissions"), sessionId: z.string().min(1), permissions: permissionsSchema }),
  z.object({ runtime: runtimeSchema, action: z.literal("removeSavedApproval").describe("Remove one project saved approval by exact ID with absent-target readback; never retry uncertain removal."), sessionId: z.string().min(1), approvalId: z.string().min(1) }),
  z.object({ runtime: runtimeSchema, action: z.literal("synthetic"), sessionId: z.string().min(1), text: z.string().min(1).max(12000), description: z.string().max(2000).optional(), delivery: z.enum(["steer", "queue"]).optional(), resume: z.boolean().optional() }),
]);

export function structuredResult(structuredContent: Record<string, unknown>, content: ContentBlock[] = []) {
  const result = { structuredContent, content };
  if (Buffer.byteLength(JSON.stringify({ structuredContent })) > 262_144) throw new ConnectorError("MCP structured response exceeds 256 KiB; request a smaller page or specific detail");
  return result;
}

function queryInputSchema(type: string, schema: z.ZodObject) {
  if (type === "usage" || !CODEX_QUERY_TYPES.has(type)) return schema.safeExtend({ runtime: opencodeRuntimeSchema });
  const forbidden = type === "sessions" ? ["limit", "searchTerm"] : type === "messages" ? ["cursor"] : type === "message" ? ["field"] : [];
  const pendingOnly = type === "permissions";
  if (!forbidden.length && !pendingOnly) return schema;
  return schema.superRefine((input, context) => {
    if (input.runtime !== "codex") return;
    for (const field of forbidden) if (input[field] !== undefined) context.addIssue({ code: "custom", message: `${field} is unsupported by Codex ${type}`, path: [field] });
    if (pendingOnly && input.section !== "pending") context.addIssue({ code: "custom", message: "Codex permissions require section: pending", path: ["section"] });
  }).meta({ ...schema.meta(),
    if: { properties: { runtime: { const: "codex" } }, required: ["runtime"] },
    then: {
      ...(forbidden.length ? { not: { anyOf: forbidden.map(field => ({ required: [field] })) } } : {}),
      ...(pendingOnly ? { properties: { section: { const: "pending" } }, required: ["section"] } : {}),
    },
  });
}

async function queryResult(backend: OpenCodeBackend, input: QueryInput, signal?: AbortSignal) {
  const result = await backend.query([input], signal);
  const entry = result.results[0];
  if (!entry) throw new ConnectorError("Native query returned no result");
  if ("error" in entry) return {
    ...structuredResult({ error: entry.error, ...(entry.errorCode ? { errorCode: entry.errorCode } : {}), ...(entry.agentId ? { agentId: entry.agentId } : {}) }),
    isError: true,
  };
  return structuredResult(entry.result as Record<string, unknown>);
}

export function createServer(backend = new OpenCodeBackend(), host = new HostBackend(), events?: Events, browser?: BrowserBackend): McpServer {
  const capabilities = { tools: { listChanged: false }, ...(events ? { events: {} } : {}) };
  const server = new McpServer({ name: "opencode-connect", version: VERSION }, {
    capabilities, supportedProtocolVersions: ["2026-07-28"], inputRequired: { legacyShim: false },
    // Bounds recursive validation work independently of serialized string size.
    // Full permission/attachment sets and 12-step browser workflows fit this budget.
    maxToolInputElements: 4096,
    instructions: "Use purpose-specific tools. Choose file or git for project data, command.run for shells, terminal for PTYs and browser for Chrome. Reads return direct typed results. Follow nextCall with the original handle and cwd. OpenCode controls workers, including Codex. Keep runtime and sessionId together, plus messageId for OpenCode. Reconcile uncertain mutations before retrying. Verify results after execution stops.",
  });
  if (events) {
    const authenticated = async (extra: ServerContext) => {
      const value = extra.http?.req?.headers.get("x-host-ingress-auth-context");
      if (typeof value !== "string" || !value) throw new ProtocolError(EventErrorCode.AuthorizationDenied, "Events authorization denied or unavailable");
      try { return await events.authenticate(value); }
      catch { throw new ProtocolError(EventErrorCode.AuthorizationDenied, "Events authorization denied or unavailable"); }
    };
    const metadata = { _meta: z.record(z.string(), z.unknown()).optional() };
    const identity = { name: z.literal(EVENT_NAME), arguments: eventArgumentsSchema };
    server.server.setRequestHandler("events/list", { params: z.unknown() }, async (requestParams, extra) => {
      await authenticated(extra);
      if (!z.object(metadata).strict().safeParse(requestParams === undefined ? {} : requestParams).success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "event catalog accepts an object without a cursor");
      return events.catalog();
    });
    server.server.setRequestHandler("events/subscribe", { params: z.unknown() }, async (requestParams, extra) => {
      const auth = await authenticated(extra);
      const parsed = z.object({ ...metadata, ...identity, delivery: z.object({ mode: z.literal("webhook"), url: z.string().min(1).max(2048), secret: z.string().min(1).max(128) }).strict(), ttlMs: z.number().int().nonnegative().nullable().optional(), cursor: z.null().optional() }).strict().safeParse(requestParams);
      if (!parsed.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "invalid subscription");
      return events.subscribe(parsed.data, auth, async (sessionId, messageId) => { const message = await backend.query([{ type: "message", sessionId, messageId }]); const selected = message.results[0] as any; if (!selected || "error" in selected || selected.result?.type !== "user") throw new ProtocolError(ProtocolErrorCode.InvalidParams, "sessionId/messageId must identify a canonical user prompt"); });
    });
    server.server.setRequestHandler("events/unsubscribe", { params: z.unknown() }, async (requestParams, extra) => {
      const auth = await authenticated(extra);
      const parsed = z.object({ ...metadata, ...identity, delivery: z.object({ mode: z.literal("webhook"), url: z.string().min(1).max(2048) }).strict() }).strict().safeParse(requestParams);
      if (!parsed.success) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "invalid cancellation");
      return events.unsubscribe(parsed.data, auth);
    });
  }
  // Keep upstream exception bodies out of MCP errors as well as successful data.
  const register = server.registerTool.bind(server);
  const registerTool = ((name: string, config: unknown, callback: (...args: unknown[]) => Promise<unknown>) => {
    const definition = config as Record<string, unknown> & { inputSchema: z.ZodType; outputSchema: z.ZodType };
    return register(name, { ...definition, inputSchema: publicInputSchema(definition.inputSchema), outputSchema: z.union([definition.outputSchema, toolErrorSchema(name)]) } as never, (async (...args: unknown[]) => {
      try { return await callback(...args); }
      catch (error) { return { ...structuredResult({ error: safeError(error), ...(error instanceof AdmissionError ? { recovery: error.recovery } : {}), ...(error instanceof CommandAdmissionError ? { errorCode: error.code, reason: error.message, mutationMayHaveOccurred: true, commandRecovery: { kind: error.kind, cwd: error.cwd, admission: error.admission } } : {}), ...(error instanceof SessionDeleteError ? { errorCode: error.code, reason: error.reason, mutationMayHaveOccurred: error.mutationMayHaveOccurred } : {}) }), isError: true }; }
    }) as never);
  }) as typeof server.registerTool;

  registerTool("connector.readiness", {
    title: "Check Connector Readiness",
    description: "Check connector identity and OpenCode availability without reading worker history or probing browser readiness. Does not verify the Codex plugin or browser leases.",
    inputSchema: z.object({}).strict(), outputSchema: outputSchemas.readiness,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async () => {
    const { version, buildId, release } = await loadBuildInfo();
    let opencode: { ready: boolean; release: string | null; serverPid: number | null; error: string | null };
    try {
      const health = await backend.health();
      opencode = { ready: true, release: health.opencodeRelease, serverPid: health.serverPid, error: null };
    } catch (error) {
      opencode = { ready: false, release: null, serverPid: null, error: safeError(error) };
    }
    return { ...structuredResult({
      detail: "readiness", ready: opencode.ready, connector: { version, buildId, release },
      components: {
        opencode,
        events: events?.readiness() ?? { enabled: false, storageFailed: null },
        browser: browser ? { scope: "supervisor", ...browser.snapshot() } : null,
      },
    }), ...(opencode.ready ? {} : { isError: true }) };
  });
  registerTool("opencode.recovery", {
    title: "Find Recent Workers",
    description: "Find active and recent OpenCode workers (default), or locally supervised Codex workers with runtime=codex. For persisted Codex history use opencode.sessions. Inspect the result before accepting work.",
    inputSchema: z.object({ runtime: runtimeSchema }).strict(), outputSchema: outputSchemas.recovery,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async ({ runtime }) => structuredResult({ ...await backend.status(runtime), ...(events ? { events: events.snapshot() } : {}) }));

  const hostTools = [
    ["file.list", "list", "List Directory", "List directory entries beneath canonical cwd. Continue with the returned fingerprint-bound nextCall."],
    ["file.read", "read", "Read File", "Read bounded file bytes beneath canonical cwd. Offset continuation requires its fingerprint; image mode returns one signature-checked image."],
    ["file.find", "find", "Find Files by Name", "Search native filenames only (not file contents); results cap at 50."],
    ["git.repository", "vcs", "Inspect Repository", "Read the repository provider, current branch and base branch."],
    ["git.status", "vcsStatus", "Show Git Status", "Read paginated native VCS status; continue with nextCall."],
    ["git.branches", "vcsBranch", "List Branches", "List native branch names, optionally filtered; continue with nextCall."],
    ["git.diff", "vcsDiff", "Read Git Diff", "Read native VCS diff metadata or one file patch; continue with nextCall."],
    ["command.list", "commands", "List Running Commands", "List native running shell handles in canonical cwd. Exited shell IDs must be saved by the caller; continue with nextCall."],
    ["terminal.list", "commands", "List Terminals", "List ordinary PTYs in canonical cwd and persistent PTYs only for an explicit sessionId. Follow nextCall; omitted sessionId does not list all persistent terminals."],
    ["terminal.screen", "terminalScreen", "Read Session Screen", "Read a rendered screen owned by the session; this is not byte replay or proof of process success."],
    ["terminal.snapshot", "terminalSnapshot", "Read Terminal Snapshot", "Read a rendered persistent-PTY snapshot by canonical handle; checkpoint bytes are excluded."],
  ] as const;
  for (const [name, type, title, description] of hostTools) {
    const variant = variantsOf(hostInspectSchema).find((schema) => (schema.shape as any).type.value === type)!;
    registerTool(name, {
      title, description,
      inputSchema: name === "command.list" ? variant.omit({ type: true, sessionId: true } as never) : variant.omit({ type: true } as never), outputSchema: outputVariant(outputSchemas.hostInspect, "type", type).extend({ nextCall: continuationSchema(name) }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    }, async (input) => {
      const result = await host.inspect({ ...input, type, ...(type === "commands" ? { scope: name === "command.list" ? "shell" : "terminal" } : {}) } as any);
      if ("image" in result && result.image) { const { image, ...metadata } = result; return structuredResult(metadata, [{ type: "image", mimeType: image.mimeType, data: image.data }]); }
      return structuredResult(result);
    });
  }
  registerTool("file.write", {
    title: "Write File",
    description: "Write a native file with explicit overwrite, fingerprint and persisted readback. Preflight is not atomic CAS; never retry uncertain writes automatically.",
    inputSchema: hostWriteSchema,
    outputSchema: outputSchemas.hostWrite,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
  }, async (input) => structuredResult(await host.write(input)));
  for (const [name, action, title, description, readOnly, destructive] of [
    ["git.worktrees", "list", "List Worktrees", "List project worktrees; continue with the returned fingerprint-bound nextCall.", true, false],
    ["git.createWorktree", "create", "Create Worktree", "Create a native worktree at an explicit absolute destination. Read back the created inventory; do not retry uncertain mutations.", false, true],
    ["git.removeWorktree", "remove", "Remove Worktree", "Remove an inventoried project worktree with an explicit force decision. This is destructive; never retry uncertain removal.", false, true],
    ["git.refreshWorktrees", "refresh", "Refresh Worktrees", "Refresh native project worktree inventory. This updates cached inventory but does not create or remove worktrees.", false, false],
  ] as const) {
    const variant = variantsOf(worktreeSchema).find((schema) => (schema.shape as any).action.value === action)!;
    registerTool(name, { title, description, inputSchema: variant.omit({ action: true } as never), outputSchema: action === "list" ? outputSchemas.worktreeList.extend({ nextCall: continuationSchema(name) }) : outputVariant(outputSchemas.hostWorktree, "action", action),
      annotations: { readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: false, idempotentHint: readOnly || action === "refresh" },
    }, async (input) => structuredResult(await host.worktree({ ...input, action } as any)));
  }
  registerTool("command.run", {
    title: "Run Shell Command",
    description: "Run one native shell command and return bounded foreground output. waitMs bounds observation after admission; timeoutMs independently limits the process. Follow command.read nextCall for running or undrained output. Cancellation stops observation, not execution. Never replay uncertain admission.",
    inputSchema: commandRunSchema, outputSchema: outputSchemas.commandRun,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
  }, async (input, context) => {
    const result = await host.run(input, context.mcpReq.signal);
    const failed = result.observation.reason === "observationError" || result.status === "timeout" || result.status === "killed" || result.status === "exited" && result.exitCode !== null && result.exitCode !== 0;
    return { ...structuredResult(result), ...(failed ? { isError: true } : {}) };
  });
  for (const [name, kind, description] of [
    ["terminal.start", "pty", "Start an ordinary PTY using an executable and separate args. Read replay with terminal.read; attachment ends at exit."],
    ["terminal.startPersistent", "persistentPty", "Start an experimental session-bound PTY. cwd must match the session; terminal.observePersistent may retire exited native handles."],
  ] as const) {
    const variant = variantsOf(commandStartSchema).find(schema => schema.shape.kind.value === kind)!;
    registerTool(name, { title: kind === "pty" ? "Start Terminal" : "Start Persistent Terminal", description,
      inputSchema: variant.omit({ kind: true }), outputSchema: outputSchemas.commandStart.extend({ kind: z.literal(kind), cursorUnit: z.literal(kind === "pty" ? "utf16CodeUnits" : "bytes") }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
    }, async input => structuredResult(await host.start({ ...input, kind } as any)));
  }
  const replayShape = { cwd: handleShape.cwd, id: handleShape.id, cursor: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(65536).optional() };
  registerTool("command.read", {
    title: "Read Shell Command", description: "Read bounded native shell status and output. Follow nextCall until output is drained; reading never starts or terminates execution.",
    inputSchema: z.object(replayShape).strict(),
    outputSchema: outputSchemas.commandRead.extend({ kind: z.literal("shell"), cursorUnit: z.literal("bytes"), nextCall: continuationSchema("command.read") }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async input => structuredResult(await host.read({ ...input, kind: "shell" })));
  const terminalReplayShape = { ...replayShape, waitMs: z.number().int().min(0).max(2000).optional().describe("Replay observation budget, 0..2,000 ms; defaults to 250.") };
  registerTool("terminal.read", {
    title: "Read Terminal", description: "Read bounded ordinary-PTY replay. Detach or unverified metadata does not prove exit or drain. Persistent PTYs use terminal.observePersistent.",
    inputSchema: z.object(terminalReplayShape).strict(),
    outputSchema: outputSchemas.commandRead.omit({ nextCall: true }).extend({ kind: z.literal("pty"), cursorUnit: z.literal("utf16CodeUnits") }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async input => structuredResult(await host.read({ ...input, kind: "pty" })));
  registerTool("terminal.observePersistent", {
    title: "Observe Persistent Terminal", description: "Read persistent-PTY replay. Native observer cleanup may remove an exited handle; this operation is destructive and non-idempotent. Detach is not exit.",
    inputSchema: z.object(terminalReplayShape).strict(),
    outputSchema: outputSchemas.commandRead.omit({ nextCall: true }).extend({ kind: z.literal("persistentPty"), cursorUnit: z.literal("bytes") }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false, idempotentHint: false },
  }, async input => structuredResult(await host.read({ ...input, kind: "persistentPty" })));
  registerTool("command.remove", {
    title: "Remove Shell Command", description: "Terminate and forget one native shell handle. Reconcile uncertain removal; never retry automatically.",
    inputSchema: z.object(handleShape).strict(),
    outputSchema: outputSchemas.removed.extend({ kind: z.literal("shell") }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
  }, async input => structuredResult(await host.control({ ...input, kind: "shell", action: "remove" })));
  registerTool("terminal.remove", {
    title: "Remove Terminal", description: "Terminate and forget a PTY. Check its state before retrying uncertain removal.",
    inputSchema: z.object(ptyHandleShape).strict(),
    outputSchema: outputSchemas.removed.extend({ kind: ptyHandleShape.kind }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
  }, async input => structuredResult(await host.control({ ...input, action: "remove" })));
  registerTool("terminal.resize", {
    title: "Resize Terminal", description: "Set PTY dimensions in rows and columns.",
    inputSchema: z.object({ ...ptyHandleShape, rows: z.number().int().min(1).max(1000), cols: z.number().int().min(1).max(1000) }).strict(),
    outputSchema: outputSchemas.resized,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async input => structuredResult(await host.control({ ...input, action: "resize" })));
  registerTool("terminal.input", {
    title: "Send Terminal Input",
    description: "Send literal text or one control key to a PTY. Ctrl+D sends a character. Delivery is unacknowledged, so never retry uncertain input automatically.",
    inputSchema: terminalInput, outputSchema: outputSchemas.terminalInput,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false },
  }, async ({ text, key, ...handle }) => structuredResult(await host.control(text !== undefined
    ? { ...handle, action: "input", text }
    : { ...handle, action: key === "Ctrl+C" ? "interrupt" : "ctrlD" })));

  const startAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: true, idempotentHint: false } as const;
  const taskShape = { task: z.string().min(1).max(65536).describe("Self-contained objective or next delta for the workstream.") };
  const modelShape = { model: z.string().min(1).optional().describe("Canonical model ID; for continuation/fork this must match persisted selection.") };
  const agentShape = { agent: z.string().min(1).optional().describe("Canonical executing agent ID; for continuation/fork this must match persisted selection.") };
  const modeShape = { mode: z.enum(CODEX_MODES).optional().describe("Codex native preset. Continuation inherits the locally known mode; recovered conversations require an explicit mode.") };
  const createSchema = z.object({
    runtime: runtimeSchema, ...modeShape, ...taskShape, cwd: z.string().min(1), ...modelShape, ...agentShape,
    title: z.string().min(1).optional().describe("Optional OpenCode-only title for the fresh session."), permissions: permissionsSchema.optional(), variant: z.string().min(1).optional(), ...attachmentShape,
  }).strict().superRefine((input, context) => {
    if (input.runtime === "codex") for (const field of codexUnsupportedStartFields) if ((input as Record<string, unknown>)[field] !== undefined) context.addIssue({ code: "custom", message: `${field} is OpenCode-only and is not supported by Codex create`, path: [field] });
    if (input.mode !== undefined && input.runtime !== "codex") context.addIssue({ code: "custom", message: "mode is only valid for Codex", path: ["mode"] });
    if (input.variant !== undefined && input.model === undefined) context.addIssue({ code: "custom", message: "variant requires an explicit model", path: ["model"] });
  }).meta({ dependentRequired: { variant: ["model"] }, if: { properties: { runtime: { const: "codex" } }, required: ["runtime"] }, then: { not: { anyOf: codexUnsupportedStartFields.map(field => ({ required: [field] })) } }, else: { not: { required: ["mode"] } } });
  const continueSchema = z.object({ runtime: runtimeSchema, ...modeShape, ...taskShape, sessionId: z.string().min(1), ...modelShape, ...agentShape }).strict()
    .superRefine((input, context) => {
      if (input.mode !== undefined && input.runtime !== "codex") context.addIssue({ code: "custom", message: "mode is only valid for Codex", path: ["mode"] });
      if (input.runtime === "codex") for (const field of ["model", "agent"] as const) if (input[field] !== undefined) context.addIssue({ code: "custom", message: `${field} is OpenCode-only and is not supported by Codex continuation`, path: [field] });
    })
    .meta({ if: { properties: { runtime: { const: "codex" } }, required: ["runtime"] }, then: { not: { anyOf: [{ required: ["model"] }, { required: ["agent"] }] } }, else: { not: { required: ["mode"] } } });
  const forkSchema = z.object({ runtime: z.literal("opencode").optional(), ...taskShape, forkFromSessionId: z.string().min(1), beforeMessageId: z.string().min(1).optional(), ...modelShape, ...agentShape, ...attachmentShape }).strict();
  for (const [name, title, description, inputSchema] of [
    ["opencode.create", "Start Worker", "Start a new OpenCode or Codex worker for a task. Keep runtime, sessionId and the OpenCode messageId. OpenCode accepts model and agent. Codex accepts mode. If the response is lost, check for the session before resubmitting.", createSchema],
    ["opencode.continue", "Continue Worker", "Submit a task to one idle native session. Cwd, permissions and variant are inherited; model/agent overrides must match persisted selection. Codex may require mode after restart.", continueSchema],
    ["opencode.fork", "Fork OpenCode Work", "Fork an OpenCode session at an optional canonical message boundary, then submit the task. Runtime is OpenCode only; cwd and configuration inherit from the source.", forkSchema],
  ] as const) registerTool(name, { title, description, inputSchema, outputSchema: outputSchemas.start, annotations: startAnnotations }, async (input: any) => structuredResult(await backend.start(input)));

  registerTool("opencode.wait", {
    title: "Wait for Worker",
    description: "Wait for one OpenCode prompt or the current Codex turn until it ends, needs input or times out. After a restart, Codex can verify the latest outcome from native turn history. Missing evidence returns unknown. Check the result before claiming success.",
    inputSchema: z.object({
      sessionId: z.string().min(1),
      runtime: runtimeSchema,
      messageId: z.string().min(1).optional().describe("Required canonical user message ID for OpenCode. Omit for Codex, whose wait observes the current session turn."),
    }).strict().refine(input => input.runtime === "codex" ? input.messageId === undefined : !!input.messageId, { message: "OpenCode wait requires messageId; Codex wait must omit it", path: ["messageId"] })
      .meta({ if: { properties: { runtime: { const: "codex" } }, required: ["runtime"] }, then: { not: { required: ["messageId"] } }, else: { required: ["messageId"] } }),
    outputSchema: outputSchemas.wait,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async ({ sessionId, messageId, runtime }, context) => structuredResult(await backend.wait(sessionId, messageId, context.mcpReq.signal, runtime)));

  const inspectResultSchema = z.object({
    runtime: runtimeSchema, sessionId: z.string().min(1), messageId: z.string().min(1).optional(),
    selectionCursor: z.string().min(1).optional().describe("Native continuation from an incomplete result scan; retain candidateAssistantMessageId too."),
    candidateAssistantMessageId: z.string().min(1).optional(), selectionFingerprint: z.string().min(1).optional(), ...textShape,
  }).strict()
    .refine(input => !input.selectionCursor || !!input.messageId, { message: "selectionCursor requires the original user messageId", path: ["messageId"] })
    .refine(input => !input.candidateAssistantMessageId || !!input.selectionCursor, { message: "candidate requires selectionCursor", path: ["candidateAssistantMessageId"] })
    .refine(input => input.runtime !== "codex" || (!input.messageId && !input.selectionCursor && !input.candidateAssistantMessageId && !input.selectionFingerprint), { message: "Codex exact-prompt result selection is unsupported", path: ["messageId"] })
    .meta({ dependentRequired: { selectionCursor: ["messageId"], candidateAssistantMessageId: ["selectionCursor"] }, if: { properties: { runtime: { const: "codex" } }, required: ["runtime"] }, then: { not: { anyOf: ["messageId", "selectionCursor", "candidateAssistantMessageId", "selectionFingerprint"].map(field => ({ required: [field] })) } } });
  const inspectActivitySchema = z.object({ runtime: runtimeSchema, sessionId: z.string().min(1), messageId: z.string().min(1).optional() }).strict()
    .refine(input => input.runtime !== "codex" || input.messageId === undefined, { message: "Codex exact-prompt inspection is unsupported", path: ["messageId"] })
    .meta({ if: { properties: { runtime: { const: "codex" } }, required: ["runtime"] }, then: { not: { required: ["messageId"] } } });
  registerTool("opencode.activity", {
    title: "Inspect Worker Activity", description: "Check what a worker is doing and whether it needs input. Pass messageId to inspect a specific OpenCode prompt. Codex shows the current turn only.",
    inputSchema: inspectActivitySchema, outputSchema: outputSchemas.inspectActivity,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async input => structuredResult(await backend.inspect({ ...input, detail: "semantic" })));
  registerTool("opencode.result", {
    title: "Read Worker Result", description: "Read the answer and outcome for an OpenCode prompt or the current Codex turn. Follow nextCall for incomplete selection and textNextCall for more text. A completed turn can have no answer.",
    inputSchema: inspectResultSchema, outputSchema: outputSchemas.inspectResult,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async input => structuredResult(await backend.inspect({ ...input, detail: "result" })));

  const queryTools = [
    ["opencode.sessionDiff", "sessionDiff", "Read Session Diff", "Read a session's native file diff, optionally paged or narrowed to one file patch."],
    ["opencode.inbox", "inbox", "List Session Inbox", "Read pending session inbox entries, or the bounded text of one exact inbox entry."],
    ["opencode.skill", "skill", "Read Skill", "Read one canonical skill and its bounded content; cwd selects project context."],
    ["opencode.toolCalls", "tools", "List Tool Calls", "List executed tool-call evidence from one canonical assistant message. This does not discover the tools available to a worker."],
    ["opencode.toolCall", "tool", "Read Tool Call", "Read one exact native tool call's input, error summary, or selected content part."],
    ["opencode.models", "models", "List Models", "List the native model catalog; compact view omits full specifications."],
    ["opencode.agents", "agents", "List Agents", "List available OpenCode agents. The default compact view excludes hidden agents."],
    ["opencode.agent", "agent", "Read Agent", "Read one canonical agent's description, system instructions, or raw permissions."],
    ["opencode.messages", "messages", "List Messages", "List native session messages with previews and native cursor or fingerprint pagination."],
    ["opencode.message", "message", "Read Message", "Read one exact native message or recover its full text/compaction field by fingerprinted pages."],
    ["opencode.permissions", "permissions", "Read Permissions", "Read ordered session permission rules or native pending requests. Codex supports pending only."],
    ["opencode.savedApprovals", "savedApprovals", "List Saved Approvals", "List project saved permission approvals for the target session."],
    ["opencode.runtime", "runtime", "Inspect Runtime", "Inspect connector API capabilities and runtime context for cwd. OpenCode includes paged plugin/MCP/command inventory; Codex reads plugin RPC capability and loaded identity evidence. This is not the effective agent-tool catalog or an OS-isolation attestation."],
    ["opencode.skills", "skills", "List Skills", "List canonical native skills, optionally in project context."],
    ["opencode.providers", "providers", "List Providers", "List native provider identities and activation state for optional cwd context."],
    ["opencode.usage", "usage", "Read Usage", "Read OpenCode cumulative session token activity. Codex quota windows and reset times are read separately with opencode.codexQuota."],
    ["opencode.sessions", "sessions", "List Sessions", "Find stored sessions, including Codex sessions after a restart. Codex accepts cwd and cursor. Search and custom page sizes are OpenCode only."],
    ["opencode.session", "session", "Read Session", "Read one session by runtime and sessionId, including its current state and settings."],
  ] as const;
  for (const [name, type, title, description] of queryTools) {
    const variant = variantsOf(querySchema).find((schema) => (schema.shape as any).type.value === type)!;
    const inputSchema = queryInputSchema(type, withoutFields(variant, "type"));
    registerTool(name, {
      title, description,
      inputSchema, outputSchema: queryOutputSchema(type),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
    }, async (input, context) => queryResult(backend, { ...input, type } as QueryInput, context.mcpReq.signal));
  }
  registerTool("opencode.codexQuota", {
    title: "Read Codex Quota",
    description: "Read Codex usage limits and reset times without starting a turn. OpenCode token counts are available from opencode.usage.",
    inputSchema: z.object({}).strict(), outputSchema: queryOutputSchema("codexQuota"),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false, idempotentHint: true },
  }, async (_input, context) => queryResult(backend, { runtime: "codex", type: "usage" }, context.mcpReq.signal));

  const actTools = [
    ["opencode.steer", "steer", "Steer Active Worker", "Steer an active native session with a prompt and optional attachments. The returned message ID is canonical; never retry uncertain submission.", true, true, false],
    ["opencode.cancelInbox", "cancelInbox", "Cancel Queued Message", "Cancel one exact pending inbox item in its owning session. Verify the returned pending status; do not retry uncertain cancellation.", true, false, false],
    ["opencode.updateInbox", "updateInbox", "Change Message Delivery", "Change delivery for one exact pending inbox item. Reconcile pending state before retrying an uncertain update.", false, false, true],
    ["opencode.compact", "compact", "Compact Session", "Admit native session compaction using steer or queue delivery. This is not completion; verify the exact returned inbox message.", true, true, false],
    ["opencode.invokeCommand", "command", "Run Session Command", "Admit one catalogued native session command with optional prompt attachments. Upstream supplies no message identity; do not retry uncertain submission.", true, true, false],
    ["opencode.invokeSkill", "invokeSkill", "Invoke Session Skill", "Invoke one canonical native session skill. Upstream supplies no message identity; do not retry uncertain submission.", true, true, false],
    ["opencode.interrupt", "interrupt", "Interrupt Worker", "Interrupt execution in one exact native session. This preserves the conversation; verify native state rather than retrying uncertainty.", true, true, false],
    ["opencode.respondPermission", "respondPermission", "Answer Permission Request", "Answer one exact pending permission request. Codex requires an offered optionId; OpenCode requires a decision. Approving may authorize external effects.", true, true, false],
    ["opencode.respondForm", "respondForm", "Submit Form Response", "Submit an answer to one exact native pending form. The answer may authorize follow-on work; do not retry uncertain submission.", true, true, false],
    ["opencode.cancelForm", "cancelForm", "Cancel Form", "Cancel one exact pending native form; this does not cancel the session worker.", true, false, false],
    ["opencode.delete", "delete", "Delete Idle Session", "Delete one exact idle native session. Runtime is mandatory; pending actions, active work, or unverifiable safety state block deletion.", true, false, false],
    ["opencode.revertStage", "revertStage", "Stage Revert", "Stage a native session revert for one canonical message. Files are not restored until the separate revert commit action.", false, false, false],
    ["opencode.revertClear", "revertClear", "Clear Staged Revert", "Clear staged native session revert state without restoring files.", false, false, true],
    ["opencode.revertCommit", "revertCommit", "Apply Staged Revert", "Commit the currently staged native session revert; this changes workspace files and must not be retried when uncertain.", true, true, false],
    ["opencode.switchModel", "switchModel", "Switch Session Model", "Change one session's model and optional variant, then verify the saved selection.", false, false, true],
    ["opencode.switchAgent", "switchAgent", "Switch Session Agent", "Select one canonical executing agent for a native session; persisted selection is read back. This does not create or edit an agent.", false, false, true],
    ["opencode.setPermissions", "setPermissions", "Set Session Permissions", "Replace ordered native session permission rules and verify persisted readback. Rules can broaden agent policy.", false, false, true],
    ["opencode.removeSavedApproval", "removeSavedApproval", "Remove Saved Approval", "Remove one exact project saved approval with absent-target readback; never retry uncertain removal.", true, false, false],
    ["opencode.synthetic", "synthetic", "Create Synthetic Message", "Create one native synthetic inbox item, optionally delivering or resuming work. Preserve its returned inbox identity; do not retry uncertain creation.", true, true, false],
  ] as const;
  for (const [name, action, title, description, destructiveHint, openWorldHint, idempotentHint] of actTools) {
    const variant = variantsOf(actSchema).find((schema) => (schema.shape as any).action.value === action)!;
    let inputSchema = withoutFields(variant, "action");
    if (!CODEX_ACTIONS.has(action)) inputSchema = inputSchema.safeExtend({ runtime: opencodeRuntimeSchema });
    if (action === "respondPermission") inputSchema = inputSchema.refine((input: any) => input.runtime === "codex" ? !!input.optionId && input.decision === undefined && input.message === undefined : !!input.decision && input.optionId === undefined, { message: "Codex requires optionId; OpenCode requires decision" }).meta({ if: { properties: { runtime: { const: "codex" } }, required: ["runtime"] }, then: { required: ["optionId"], not: { anyOf: [{ required: ["decision"] }, { required: ["message"] }] } }, else: { required: ["decision"], not: { required: ["optionId"] } } });
    registerTool(name, {
      title,
      description,
      inputSchema,
      outputSchema: outputVariant(outputSchemas.act, "action", action),
      annotations: { readOnlyHint: false, destructiveHint, openWorldHint, idempotentHint },
    }, async (input) => structuredResult(await backend.act({ ...input, action } as any)));
  }

  if (browser) registerBrowserTools(server, browser, events);
  return server;
}
