// Elevation plumbing for pi-admin-exec.
//
// Platform-independent part: buildDriver, runSudoWithPassword, sanitizeDisplayText,
// redactSecret, and audit formatting. A new platform backend replaces only the
// macOS section below and reuses the rest.

import { spawn } from "node:child_process";

const MAX_CAPTURE_BYTES = 1024 * 1024;
const DEFAULT_SAFE_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * Build the script that runs as root.
 *
 * It runs `<dir>/cmd.sh` — the user's command, written verbatim, so no shell or
 * AppleScript escaping can mangle it — and leaves files next to it: `out`
 * (merged stdout/stderr), `exit` (the raw status) and `stopped` (why the
 * command was cut short: `deadline`, `parent`, or absent when it finished).
 *
 * Driver internals pin a safe PATH and call absolute system paths so a caller's
 * PATH cannot hijack root watchdog operations, while `cmd.sh` still sees the
 * invoking PATH with stdin detached (`< /dev/null`).
 */
export function buildDriver(dir, { timeoutSeconds = 900 } = {}) {
	const quoted = dir.replace(/'/g, "'\\''");
	return [
		"#!/bin/sh",
		`__pi_dir='${quoted}'`,
		'__pi_user_path="$PATH"',
		`PATH='${DEFAULT_SAFE_PATH}'`,
		"export PATH",
		"",
		"# Stop a process and everything below it. Depth is bounded by the real tree.",
		"# shortcut: one pgrep pass per level; a process that forks during the walk",
		"# survives until the deadline backstop.",
		"kill_tree() {",
		'\tfor c in $(/usr/bin/pgrep -P "$1" 2>/dev/null); do kill_tree "$c" "$2"; done',
		'\t/bin/kill -"$2" "$1" 2>/dev/null',
		"}",
		"",
		"# Merged into one file so stdout and stderr keep their relative order.",
		"# Detach stdin so cmd.sh cannot inherit a piped credential or block reading.",
		'PATH="$__pi_user_path" /bin/sh "$__pi_dir/cmd.sh" < /dev/null > "$__pi_dir/out" 2>&1 &',
		"__pi_pid=$!",
		"__pi_parent=$PPID",
		`__pi_budget=${timeoutSeconds}`,
		"",
		"# Two reasons to stop the command: the deadline, or Pi going away (polled, so a",
		"# reused pid delays it to the deadline at worst; pid 1 means nobody is left).",
		"\t( __pi_why=deadline",
		'\t  while [ "$__pi_budget" -gt 0 ]; do',
		'\t\tif [ "$__pi_parent" -le 1 ] || ! /bin/kill -0 "$__pi_parent" 2>/dev/null; then',
		"\t\t\t__pi_why=parent",
		"\t\t\tbreak",
		"\t\tfi",
		"\t\t/bin/sleep 1",
		'\t\t__pi_budget=$((__pi_budget - 1))',
		"\t  done",
		'\t  printf \'%s\\n\' "$__pi_why" > "$__pi_dir/stopped"',
		'\t  kill_tree "$__pi_pid" TERM',
		"\t  __pi_n=0",
		'\t  while /bin/kill -0 "$__pi_pid" 2>/dev/null && [ "$__pi_n" -lt 5 ]; do',
		"\t\t/bin/sleep 1",
		'\t\t__pi_n=$((__pi_n + 1))',
		"\t  done",
		'\t  kill_tree "$__pi_pid" KILL',
		"\t) &",
		"__pi_wd=$!",
		"",
		'{ wait "$__pi_pid"; } 2>/dev/null',
		"__pi_rc=$?",
		'kill_tree "$__pi_wd" KILL',
		"",
		'printf \'%s\\n\' "$__pi_rc" > "$__pi_dir/exit"',
		"exit 0",
		"",
	].join("\n");
}

// --- macOS backend -----------------------------------------------------------

/**
 * AppleScript that runs `scriptPath` as root behind the native authorization
 * dialog. One `with timeout` block, because AppleScript events time out after
 * two minutes by default and privileged commands are allowed to be slow.
 */
export function macosElevationScript(scriptPath) {
	const shellCommand = `/bin/sh '${scriptPath.replace(/'/g, "'\\''")}'`;
	// AppleScript string literals only treat `\` and `"` as escapes.
	const literal = shellCommand.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	return [
		"with timeout of 86400 seconds",
		`do shell script "${literal}" with administrator privileges`,
		"end timeout",
	].join("\n");
}

/**
 * True when osascript failed because the user dismissed the password dialog.
 *
 * Matches the error number rather than the message, because the message is
 * localized ("User canceled." / "用户已取消。").
 */
export function isUserCancel(stderr) {
	return /\(-128\)/.test(stderr ?? "") || /User cancel/i.test(stderr ?? "");
}

/**
 * Run `scriptPath` via `/usr/bin/sudo -S -p "" -k -- /bin/sh <scriptPath>`.
 *
 * The password is written once to stdin followed by EOF, so it never touches
 * argv, environment variables, temporary files, or logs, and a wrong password
 * fails after a single attempt instead of retrying into account lockout.
 */
export function runSudoWithPassword(
	scriptPath,
	password,
	{ timeoutMs = 900_000, signal, sudoBin = "/usr/bin/sudo" } = {},
) {
	if (signal?.aborted) {
		return Promise.resolve({ stdout: "", stderr: "Aborted before start.", code: null, killed: true });
	}
	return new Promise((resolve, reject) => {
		const child = spawn(sudoBin, ["-S", "-p", "", "-k", "--", "/bin/sh", scriptPath], {
			stdio: ["pipe", "pipe", "pipe"],
		});

		let stdout = "";
		let stderr = "";
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let killed = false;
		let settled = false;
		let killTimer = null;

		const terminate = () => {
			if (settled || killed) return;
			killed = true;
			try {
				child.kill("SIGTERM");
			} catch {
				// Child may have already exited.
			}
			killTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// Already gone.
				}
			}, 5_000);
			killTimer.unref?.();
		};

		const timer = setTimeout(terminate, timeoutMs);
		timer.unref?.();

		const onAbort = () => terminate();
		signal?.addEventListener("abort", onAbort, { once: true });

		const cleanup = () => {
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			signal?.removeEventListener("abort", onAbort);
		};

		child.stdout.on("data", (chunk) => {
			if (stdoutBytes >= MAX_CAPTURE_BYTES) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			const slice = buf.subarray(0, MAX_CAPTURE_BYTES - stdoutBytes);
			stdoutBytes += slice.length;
			stdout += slice.toString("utf8");
		});
		child.stderr.on("data", (chunk) => {
			if (stderrBytes >= MAX_CAPTURE_BYTES) return;
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			const slice = buf.subarray(0, MAX_CAPTURE_BYTES - stderrBytes);
			stderrBytes += slice.length;
			stderr += slice.toString("utf8");
		});

		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		});

		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve({ stdout, stderr, code, killed });
		});

		// Ignore EPIPE when sudo exits before reading stdin (e.g. policy refusal).
		child.stdin.on("error", () => {});
		try {
			child.stdin.end(`${password}\n`);
		} catch {
			// Already closed.
		}
	});
}

/** True when sudo rejected authentication instead of failing inside the command. */
export function isSudoAuthFailure(stderr, exitCode) {
	if (exitCode === 0) return false;
	return /(sorry,\s*try again|incorrect password|a password is required|authentication failure|no password was provided|unable to read password|password is required)/i.test(
		stderr ?? "",
	);
}

/**
 * Defensive literal redaction for secrets >= 4 chars before text leaves the tool.
 * Not a complete leak barrier (cannot catch encoded/transformed copies).
 */
export function redactSecret(text, secret) {
	if (typeof text !== "string" || !text || typeof secret !== "string") return text ?? "";
	const needles = Array.from(new Set([secret, secret.trim()]))
		.filter((value) => value.length >= 4)
		.sort((a, b) => b.length - a.length);
	let out = text;
	for (const needle of needles) out = out.split(needle).join("[REDACTED]");
	return out;
}

/**
 * Replace ANSI escapes, Unicode BiDi controls, and non-printable ASCII control
 * characters (keeping `\n` and `\t`) with visible markers to prevent approval spoofing.
 */
export function sanitizeDisplayText(raw) {
	const input = typeof raw === "string" ? raw : String(raw ?? "");
	const text = input
		.replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, "[ANSI]")
		.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "[ANSI]")
		.replace(/\u001B[@-Z\\-_]/g, "[ANSI]")
		.replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, (ch) => {
			return `[BIDI:U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}]`;
		})
		.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, (ch) => {
			return `[CTRL:0x${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}]`;
		});
	return { text, modified: text !== input };
}

// --- audit trail -------------------------------------------------------------

/**
 * One line per attempt, so a root command is never invisible after the fact.
 * Written as JSON Lines and rendered by formatAuditEntry.
 *
 * `outcome` is one of: ran | declined | cancelled | auth_failed | error.
 * Extra properties (such as credentials) are intentionally dropped.
 */
export function auditRecord(
	command,
	reason,
	outcome,
	{ exitCode = null, durationMs = null, authMethod = null, ts = new Date().toISOString() } = {},
) {
	const record = { ts, command, reason, outcome, exitCode, durationMs };
	if (authMethod === "osascript" || authMethod === "sudo-stdin") record.authMethod = authMethod;
	return record;
}

/** Render one audit entry as the two-line block `/admin` prints. */
export function formatAuditEntry(entry) {
	const status = entry.outcome === "ran" ? `exit ${entry.exitCode ?? "?"}` : entry.outcome;
	const method = entry.authMethod ? ` [${entry.authMethod}]` : "";
	const seconds = typeof entry.durationMs === "number" ? ` ${(entry.durationMs / 1000).toFixed(1)}s` : "";
	const reason = entry.reason ? `\n    ${entry.reason}` : "";
	return `${entry.ts}  ${status}${method}${seconds}  ${entry.command}${reason}`;
}

/** Parse a JSON Lines audit log and return the newest `limit` entries. */
export function parseAuditLog(text, limit = 10) {
	const entries = [];
	for (const line of (text ?? "").split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const parsed = JSON.parse(trimmed);
			if (parsed && typeof parsed.command === "string") entries.push(parsed);
		} catch {
			// A half-written final line (killed mid-append) is not worth failing over.
		}
	}
	return entries.slice(-limit);
}
