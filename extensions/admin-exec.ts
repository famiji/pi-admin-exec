/**
 * pi-admin-exec — run privileged commands from any Pi session, including the
 * non-interactive ones (RPC / pi-web / headless) that TTY-based sudo extensions
 * refuse.
 *
 * Local approval delegates to the operating system's own authorization dialog
 * (`osascript`). For remote Pi Web or headless-display sessions, an explicit
 * one-shot `sudo -S` password option is also available via the Web Card or TUI
 * fallback — passwords are never cached, logged, placed in argv/env/temp files,
 * or passed into model context.
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

import {
	auditRecord,
	buildDriver,
	formatAuditEntry,
	isSudoAuthFailure,
	isUserCancel,
	macosElevationScript,
	parseAuditLog,
	redactSecret,
	runSudoWithPassword,
	sanitizeDisplayText,
} from "../src/elevate.mjs";

const OSASCRIPT = "/usr/bin/osascript";
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
/** Extra time the parent allows the driver over its own deadline. */
const PARENT_GRACE_MS = 10_000;
const MAX_OUTPUT_BYTES = 200_000;
const MAX_PASSWORD_CHARS = 4096;
const AUDIT_LOG = join(homedir(), ".pi", "agent", "admin-exec.log");
const AUDIT_TAIL = 10;
const TOOL_NAME = "admin_exec";

type ApprovalDecision =
	| { approved: true; method: "osascript" }
	| { approved: true; method: "sudo-stdin"; password: string }
	| { approved: false; reason?: string };

function isRemotePasswordDisabled(): boolean {
	const value = (process.env.PI_ADMIN_EXEC_DISABLE_REMOTE_PASSWORD ?? "").trim().toLowerCase();
	return value === "1" || value === "true" || value === "yes";
}

function parseApproval(raw: unknown, allowRemotePassword: boolean): ApprovalDecision {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { approved: false };
	}
	const obj = raw as { approved?: unknown; method?: unknown; password?: unknown };
	if (obj.approved !== true) return { approved: false };
	if (obj.method === "osascript" || obj.method === undefined) {
		return { approved: true, method: "osascript" };
	}
	if (obj.method === "sudo-stdin") {
		if (!allowRemotePassword) {
			return {
				approved: false,
				reason: "Remote password authentication is disabled (PI_ADMIN_EXEC_DISABLE_REMOTE_PASSWORD).",
			};
		}
		if (typeof obj.password !== "string" || obj.password.length === 0 || obj.password.length > MAX_PASSWORD_CHARS) {
			return { approved: false, reason: "Invalid password payload." };
		}
		return { approved: true, method: "sudo-stdin", password: obj.password };
	}
	return { approved: false };
}

/**
 * Self-contained TUI fallback for CLI sessions and Pi Web when the web card
 * cannot load. No runtime import from @earendil-works/pi-tui is needed.
 */
class ApprovalComponent {
	private mode: "choice" | "password" = "choice";
	private password = "";
	private settled = false;

	constructor(
		private readonly requestRender: () => void,
		private readonly command: string,
		private readonly reason: string,
		private readonly timeoutMs: number,
		private readonly allowRemotePassword: boolean,
		private readonly done: (decision: unknown) => void,
	) {}

	render(width: number): string[] {
		const maxW = Math.max(40, width);
		const rule = "-".repeat(Math.min(maxW, 72));
		const cmdSafe = sanitizeDisplayText(this.command);
		const reasonSafe = sanitizeDisplayText(this.reason);
		const lines = [rule, "Run command as root?"];
		if (cmdSafe.modified || reasonSafe.modified) {
			lines.push("WARNING: hidden control, ANSI, or BiDi characters detected and escaped.");
		}
		lines.push("", `Reason: ${reasonSafe.text}`, `Timeout: ${Math.ceil(this.timeoutMs / 1000)}s`, "", "Command:");
		lines.push(...cmdSafe.text.split("\n").map((line) => `  ${line}`));
		lines.push("");
		if (this.mode === "choice") {
			const opts = this.allowRemotePassword
				? "[y/Enter] Authorize on Mac   [p] Enter password (sudo -S)   [n/Esc] Decline"
				: "[y/Enter] Authorize on Mac   [n/Esc] Decline";
			lines.push(opts);
		} else {
			lines.push("Enter administrator password (sent once to /usr/bin/sudo -S, not cached):");
			lines.push(`Password: ${"*".repeat(this.password.length)}`);
			lines.push("[Enter] Run   [Esc] Back");
		}
		lines.push(rule);
		return lines;
	}

	handleInput(data: string): void {
		if (this.settled || !data) return;
		if (this.mode === "choice") {
			if (data === "y" || data === "Y" || data === "\r" || data === "\n") {
				this.finish({ approved: true, method: "osascript" });
			} else if (this.allowRemotePassword && (data === "p" || data === "P")) {
				this.mode = "password";
				this.password = "";
				this.requestRender();
			} else if (data === "n" || data === "N" || data === "\x1b" || data === "\x03") {
				this.finish(undefined);
			}
			return;
		}

		// Password entry mode.
		if (data === "\x1b" || data === "\x03") {
			this.password = "";
			this.mode = "choice";
			this.requestRender();
			return;
		}
		if (data === "\r" || data === "\n") {
			if (!this.password) return;
			const password = this.password;
			this.password = "";
			this.finish({ approved: true, method: "sudo-stdin", password });
			return;
		}
		if (data === "\x7f" || data === "\b") {
			this.password = this.password.slice(0, -1);
			this.requestRender();
			return;
		}
		// Ignore escape sequences and control characters; keep printable chars (including paste).
		const clean = data.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u001F\u007F]/g, "");
		if (clean.length > 0 && this.password.length + clean.length <= MAX_PASSWORD_CHARS) {
			this.password += clean;
			this.requestRender();
		}
	}

	invalidate(): void {}

	dispose(): void {
		this.password = "";
	}

	private finish(value: unknown): void {
		if (this.settled) return;
		this.settled = true;
		this.password = "";
		this.done(value);
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerTool(
		defineTool({
			name: TOOL_NAME,
			label: "Admin Exec",
			description:
				"Run one shell command as root. The user approves the command in a confirmation " +
				"dialog or Pi Web card, then authenticates via the operating system's dialog " +
				"(or an optional one-shot sudo -S password prompt for remote sessions) — never " +
				"ask for a password in chat. Put every privileged step in a single command " +
				"(`&&`, `;`, or a here-doc) so the user authenticates once. Returns the command's " +
				"merged stdout/stderr and its exit code. macOS only.",

			parameters: Type.Object({
				command: Type.String({
					description:
						"Shell command to run as root. Runs under /bin/sh together with every other " +
						"privileged step you need.",
				}),
				reason: Type.String({
					description:
						"One sentence, shown to the user, explaining why root is needed and what the " +
						"command changes.",
				}),
				timeoutMs: Type.Optional(
					Type.Number({
						description: `Abort after this many milliseconds. Default ${DEFAULT_TIMEOUT_MS}.`,
					}),
				),
			}),

			async execute(toolCallId, params, signal, _onUpdate, ctx) {
				const { command, reason } = params;
				const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
				const allowRemotePassword = !isRemotePasswordDisabled();

				const approval = await requestApproval(
					pi,
					toolCallId,
					ctx,
					command,
					reason,
					timeoutMs,
					allowRemotePassword,
				);

				if (!approval.approved) {
					if (approval.reason) {
						record(command, reason, "error");
						return toolError(approval.reason, command);
					}
					record(command, reason, "declined");
					return {
						content: [{ type: "text", text: "User declined; nothing ran." }],
						details: { declined: true, command },
					};
				}

				const authMethod = approval.method;
				let password = approval.method === "sudo-stdin" ? approval.password : "";
				const startedAt = Date.now();
				const dir = mkdtempSync(join(tmpdir(), "pi-admin-"));
				const driverPath = join(dir, "driver.sh");
				const exitPath = join(dir, "exit");
				const outPath = join(dir, "out");
				const stoppedPath = join(dir, "stopped");

				try {
					// The command is written verbatim: shell-level syntax it rejects is
					// reported as its own failure, not as the dialog refusing to open.
					writeFileSync(join(dir, "cmd.sh"), `${command}\n`, { mode: 0o600 });
					writeFileSync(
						driverPath,
						buildDriver(dir, { timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)) }),
						{ mode: 0o700 },
					);

					let result: { stdout: string; stderr: string; code: number | null; killed: boolean };
					try {
						if (authMethod === "sudo-stdin") {
							result = await runSudoWithPassword(driverPath, password, {
								timeoutMs: timeoutMs + PARENT_GRACE_MS,
								signal,
							});
						} else {
							result = await pi.exec(OSASCRIPT, ["-e", macosElevationScript(driverPath)], {
								timeout: timeoutMs + PARENT_GRACE_MS,
								signal,
							});
						}
					} catch (error) {
						record(command, reason, "error", { durationMs: Date.now() - startedAt, authMethod });
						const bin = authMethod === "sudo-stdin" ? "/usr/bin/sudo" : OSASCRIPT;
						return toolError(`Could not start ${bin}: ${redactSecret(describe(error), password)}`, command, undefined, authMethod);
					}

					const durationMs = Date.now() - startedAt;
					const safeStderr = redactSecret(result.stderr, password);

					if (authMethod === "osascript" && isUserCancel(result.stderr)) {
						record(command, reason, "cancelled", { durationMs, authMethod });
						return {
							content: [{ type: "text", text: "Authentication was cancelled." }],
							details: { cancelled: true, command, authMethod },
						};
					}

					if (authMethod === "sudo-stdin" && !existsSync(exitPath) && isSudoAuthFailure(result.stderr, result.code)) {
						record(command, reason, "auth_failed", { durationMs, authMethod });
						return {
							content: [{ type: "text", text: "Authentication failed (incorrect password or sudo policy rejected)." }],
							details: { authFailed: true, command, authMethod, durationMs },
							isError: true,
						};
					}

					if (!existsSync(exitPath)) {
						record(command, reason, "error", { durationMs, authMethod });
						return toolError(
							[
								result.killed
									? "The command was interrupted before it finished, so its exit status is unknown."
									: "The command finished without recording an exit status.",
								safeStderr.trim(),
							]
								.filter(Boolean)
								.join("\n"),
							command,
							safeStderr,
							authMethod,
						);
					}

					const exitCode = Number.parseInt(readFileSync(exitPath, "utf8").trim(), 10);
					const full = redactSecret(readFileSync(outPath, "utf8"), password);
					const truncated = Buffer.byteLength(full) > MAX_OUTPUT_BYTES;
					// Capped here rather than in the driver: a child `head` closing the pipe
					// makes sh report "Terminated" into the output it was truncating.
					const output = (truncated ? full.slice(0, MAX_OUTPUT_BYTES) : full).replace(/\n+$/, "");
					const stopped = existsSync(stoppedPath) ? readFileSync(stoppedPath, "utf8").trim() : "";

					// The command leads the result so the transcript says what ran, not just what it printed.
					const text = [
						`$ ${command}`,
						output || "(no output)",
						truncated ? `(output truncated at ${MAX_OUTPUT_BYTES} bytes)` : "",
						`exit code: ${Number.isNaN(exitCode) ? "unknown" : exitCode}`,
						stopped === "deadline" ? `stopped after ${timeoutMs}ms by the deadline` : "",
						stopped === "parent" ? "stopped: the session that started it went away" : "",
						!stopped && result.killed ? "interrupted before the command finished" : "",
					]
						.filter(Boolean)
						.join("\n");

					record(command, reason, "ran", { exitCode, durationMs, authMethod });

					return {
						content: [{ type: "text", text }],
						details: {
							command,
							exitCode,
							output,
							truncated,
							stopped,
							stderr: safeStderr,
							durationMs,
							authMethod,
						},
						...(exitCode !== 0 ? { isError: true } : {}),
					};
				} finally {
					password = "";
					rmSync(dir, { recursive: true, force: true });
				}
			},
		}),
	);

	pi.registerCommand("admin", {
		description: "Show the privileged commands admin_exec was asked to run",
		handler: async (args, ctx) => {
			const requested = Number.parseInt((args ?? "").trim(), 10);
			const limit = Number.isInteger(requested) && requested > 0 ? requested : AUDIT_TAIL;
			const text = readAuditLog(limit);
			if (typeof ctx?.ui?.notify === "function") ctx.ui.notify(text, "info");
			else process.stderr.write(`${text}\n`);
			return {};
		},
	});

	// Pi Web (ADR 0008): render admin_exec calls with the self-contained web card.
	pi.events.emit("pi-web/v1/tool-card", { tool: TOOL_NAME, entry: "./web/admin-exec.ts" });
}

/**
 * Ask before elevating.
 * - `tui` sessions (CLI and Pi Web): open `ctx.ui.custom` and emit the Pi Web
 *   claim synchronously; Pi Web draws `web/admin-exec.ts`, CLI uses the TUI panel.
 * - Other UI sessions (e.g. generic RPC hosts): use `ctx.ui.confirm` + osascript.
 * - Piped/headless runs (`!ctx.hasUI`): log to stderr and let OS dialog gate.
 */
async function requestApproval(
	pi: ExtensionAPI,
	toolCallId: string,
	ctx: any,
	command: string,
	reason: string,
	timeoutMs: number,
	allowRemotePassword: boolean,
): Promise<ApprovalDecision> {
	if (ctx?.hasUI && ctx.mode === "tui" && typeof ctx.ui?.custom === "function") {
		const raw = await ctx.ui.custom(
			(tui: any, _theme: any, _keybindings: any, done: (value: unknown) => void) => {
				// Must run synchronously before any await so Pi Web binds the claim.
				pi.events.emit("pi-web/v1/claim-ui", { toolCallId });
				return new ApprovalComponent(
					() => tui.requestRender(),
					command,
					reason,
					timeoutMs,
					allowRemotePassword,
					done,
				);
			},
			{ blocked: { kind: "confirm", message: "Approve privileged command" } },
		);
		return parseApproval(raw, allowRemotePassword);
	}
	if (typeof ctx?.ui?.confirm === "function") {
		const ok = await ctx.ui.confirm(`Run as root?\n\n${sanitizeDisplayText(command).text}`, sanitizeDisplayText(reason).text);
		return ok ? { approved: true, method: "osascript" } : { approved: false };
	}
	process.stderr.write(`[pi-admin-exec] running as root: ${command}\n`);
	return { approved: true, method: "osascript" };
}

/** Append one audit line with mode 0600. A logging failure must never fail the command. */
function record(command: string, reason: string, outcome: string, extra?: Record<string, unknown>) {
	try {
		mkdirSync(dirname(AUDIT_LOG), { recursive: true, mode: 0o700 });
		appendFileSync(AUDIT_LOG, `${JSON.stringify(auditRecord(command, reason, outcome, extra))}\n`, {
			mode: 0o600,
		});
		chmodSync(AUDIT_LOG, 0o600);
	} catch (error) {
		process.stderr.write(`[pi-admin-exec] could not write ${AUDIT_LOG}: ${describe(error)}\n`);
	}
}

function readAuditLog(limit: number) {
	if (!existsSync(AUDIT_LOG)) return `No privileged commands recorded yet (${AUDIT_LOG}).`;
	const entries = parseAuditLog(readFileSync(AUDIT_LOG, "utf8"), limit);
	if (entries.length === 0) return `No privileged commands recorded yet (${AUDIT_LOG}).`;
	return [
		`Last ${entries.length} privileged command${entries.length === 1 ? "" : "s"} (${AUDIT_LOG}):`,
		"",
		...entries.map(formatAuditEntry),
	].join("\n");
}

function describe(error: unknown) {
	return error instanceof Error ? error.message : String(error);
}

function toolError(text: string, command: string, stderr?: string, authMethod?: string) {
	return {
		content: [{ type: "text", text }],
		details: { error: text, command, stderr, ...(authMethod ? { authMethod } : {}) },
		isError: true,
	};
}
