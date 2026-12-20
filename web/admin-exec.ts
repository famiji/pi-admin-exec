// admin_exec's web card for Pi Web (ADR 0008).
// Runs in a sandboxed iframe with no network and no imports; erasable TypeScript
// only, compatible with Safari 16.2+. Renders plain text via textContent only.

type AdminExecArgs = {
	command?: string;
	reason?: string;
	timeoutMs?: number;
};

type AdminExecDetails = {
	command?: string;
	exitCode?: number;
	output?: string;
	truncated?: boolean;
	stopped?: string;
	stderr?: string;
	durationMs?: number;
	authMethod?: string;
	declined?: boolean;
	cancelled?: boolean;
	authFailed?: boolean;
	error?: string;
};

type Card = {
	el: HTMLElement;
	tool: {
		toolCallId: string;
		name: string;
		args: AdminExecArgs | undefined;
		status: "running" | "done" | "error";
		result?: { content?: unknown; details?: unknown };
	};
	waiting: boolean;
	done(value: unknown): boolean;
	cancel(): boolean;
};

const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

const CSS = `
:root { --card-mono: ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", var(--font-mono); }
.ae { display: flex; flex-direction: column; gap: 10px; color: var(--text); font-size: 13px; line-height: 1.45; }
.ae-warn { padding: 7px 10px; border-radius: 7px; border: 1px solid color-mix(in srgb, var(--warning, #d97706) 55%, var(--border)); background: color-mix(in srgb, var(--warning, #d97706) 10%, var(--bg-panel)); color: var(--text); font-size: 12px; }
.ae-section { display: flex; flex-direction: column; gap: 4px; }
.ae-label-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ae-label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: var(--text-dim); }
.ae-meta { margin-left: auto; font-family: var(--card-mono); font-size: 11px; color: var(--text-dim); }
.ae-reason { padding: 6px 9px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg-panel); white-space: pre-wrap; word-break: break-word; }
.ae-cmd { margin: 0; padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); font-family: var(--card-mono); font-size: 12px; line-height: 1.5; white-space: pre-wrap; word-break: break-all; color: var(--text); }
.ae-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.ae-btn { font: inherit; font-size: 12px; padding: 5px 12px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg-panel); color: var(--text); cursor: pointer; }
.ae-btn:hover:not(:disabled) { background: var(--bg-hover); }
.ae-btn:focus-visible, .ae-pw-input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
.ae-btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-contrast, #fff); }
.ae-btn.primary:hover:not(:disabled) { background: var(--accent-hover, var(--accent)); }
.ae-btn.decline { margin-left: auto; color: var(--text-muted); }
.ae-btn:disabled { opacity: 0.45; cursor: default; }
.ae-pw-box { display: flex; flex-direction: column; gap: 7px; padding: 9px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg-panel); }
.ae-pw-note { font-size: 11.5px; color: var(--text-muted); margin: 0; }
.ae-pw-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.ae-pw-input { flex: 1 1 180px; min-width: 0; font: inherit; font-family: var(--card-mono); font-size: 12.5px; padding: 6px 9px; border-radius: 6px; border: 1px solid var(--border); background: var(--bg); color: var(--text); }
.ae-status-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ae-badge { font-family: var(--card-mono); font-size: 11px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg-panel); color: var(--text-muted); }
.ae-badge.ok { color: var(--success, #16a34a); border-color: color-mix(in srgb, var(--success, #16a34a) 45%, var(--border)); }
.ae-badge.err { color: var(--danger, #dc2626); border-color: color-mix(in srgb, var(--danger, #dc2626) 45%, var(--border)); }
.ae-badge.warn { color: var(--warning, #d97706); border-color: color-mix(in srgb, var(--warning, #d97706) 45%, var(--border)); }
.ae-details summary { cursor: pointer; font-size: 12px; color: var(--text-muted); user-select: none; }
.ae-out { margin: 6px 0 0; padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); font-family: var(--card-mono); font-size: 12px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; max-height: 360px; overflow: auto; }
.ae-muted { color: var(--text-muted); font-size: 12px; }
@media (max-width: 480px) { .ae-btn.decline { margin-left: 0; } .ae-bar .ae-btn { flex: 1 1 auto; } }
`;

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className?: string,
	text?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function sanitizeDisplayText(raw: unknown): { text: string; modified: boolean } {
	const input = typeof raw === "string" ? raw : String(raw ?? "");
	const text = input
		.replace(/\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, "[ANSI]")
		.replace(/\u001B\[[0-?]*[ -/]*[@-~]/g, "[ANSI]")
		.replace(/\u001B[@-Z\\-_]/g, "[ANSI]")
		.replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, (ch) => {
			const code = ch.codePointAt(0) ?? 0;
			return `[BIDI:U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
		})
		.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, (ch) => {
			return `[CTRL:0x${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}]`;
		});
	return { text, modified: text !== input };
}

function utf8Bytes(text: string): number {
	if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
	return text.length;
}

function formatTimeout(ms: unknown): string {
	const value = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_TIMEOUT_MS;
	if (value % 60_000 === 0) return `${value / 60_000}m`;
	if (value % 1000 === 0) return `${value / 1000}s`;
	return `${value}ms`;
}

function extractFallbackText(result: Card["tool"]["result"]): string {
	const content = result?.content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
			const text = (item as { text?: unknown }).text;
			if (typeof text === "string" && text) parts.push(text);
		}
	}
	return parts.join("\n");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export default function adminExecCard(initialCard: Card) {
	let card = initialCard;
	let showPasswordDrawer = false;
	let submitted = false;
	let pwInput: HTMLInputElement | null = null;
	let lastWaitingKey = "";

	const style = el("style");
	style.textContent = CSS;
	document.head.appendChild(style);

	const root = el("div", "ae");
	card.el.replaceChildren(root);

	function submitOsascript() {
		if (submitted || !card.waiting) return;
		submitted = true;
		clearPasswordField();
		card.done({ approved: true, method: "osascript" });
	}

	function submitPassword() {
		if (submitted || !card.waiting || !pwInput) return;
		const password = pwInput.value;
		if (!password) return;
		submitted = true;
		pwInput.value = "";
		card.done({ approved: true, method: "sudo-stdin", password });
	}

	function decline() {
		if (submitted || !card.waiting) return;
		submitted = true;
		clearPasswordField();
		card.cancel();
	}

	function clearPasswordField() {
		if (pwInput) pwInput.value = "";
	}

	function commandSection(commandRaw: string, timeoutMs: unknown) {
		const safe = sanitizeDisplayText(commandRaw);
		const section = el("div", "ae-section");
		const labelRow = el("div", "ae-label-row");
		labelRow.appendChild(el("span", "ae-label", "Command (runs as root under /bin/sh)"));
		const lineCount = commandRaw.length === 0 ? 0 : commandRaw.split("\n").length;
		const meta = `${lineCount} line${lineCount === 1 ? "" : "s"} · ${utf8Bytes(commandRaw)} B · timeout ${formatTimeout(timeoutMs)}`;
		labelRow.appendChild(el("span", "ae-meta", meta));
		section.appendChild(labelRow);
		section.appendChild(el("pre", "ae-cmd", safe.text || "(empty command)"));
		return { section, modified: safe.modified };
	}

	function reasonSection(reasonRaw: string) {
		const safe = sanitizeDisplayText(reasonRaw);
		const section = el("div", "ae-section");
		section.appendChild(el("span", "ae-label", "Reason"));
		section.appendChild(el("div", "ae-reason", safe.text || "(no reason provided)"));
		return { section, modified: safe.modified };
	}

	function renderWaiting(focusPassword: boolean) {
		const args = isPlainObject(card.tool.args) ? (card.tool.args as AdminExecArgs) : {};
		const commandRaw = typeof args.command === "string" ? args.command : "";
		const reasonRaw = typeof args.reason === "string" ? args.reason : "";

		const reason = reasonSection(reasonRaw);
		const cmd = commandSection(commandRaw, args.timeoutMs);

		const frag = document.createDocumentFragment();
		if (reason.modified || cmd.modified) {
			frag.appendChild(
				el(
					"div",
					"ae-warn",
					"Hidden control, ANSI, or BiDi characters were detected and escaped below.",
				),
			);
		}
		frag.appendChild(reason.section);
		frag.appendChild(cmd.section);

		const bar = el("div", "ae-bar");
		const macBtn = el("button", "ae-btn primary", "Authorize on Mac");
		macBtn.type = "button";
		macBtn.addEventListener("click", submitOsascript);

		const pwToggle = el("button", "ae-btn", showPasswordDrawer ? "Hide Password" : "Use Password");
		pwToggle.type = "button";
		pwToggle.addEventListener("click", () => {
			showPasswordDrawer = !showPasswordDrawer;
			render(showPasswordDrawer);
		});

		const declineBtn = el("button", "ae-btn decline", "Decline");
		declineBtn.type = "button";
		declineBtn.addEventListener("click", decline);

		bar.appendChild(macBtn);
		bar.appendChild(pwToggle);
		bar.appendChild(declineBtn);
		frag.appendChild(bar);

		pwInput = null;
		if (showPasswordDrawer) {
			const box = el("div", "ae-pw-box");
			box.appendChild(
				el(
					"p",
					"ae-pw-note",
					"Sent once to /usr/bin/sudo -S (not cached or logged). Avoid TLS-terminating proxies; prefer LAN, Tailscale, or SSH forwarding.",
				),
			);
			const row = el("div", "ae-pw-row");
			const input = el("input", "ae-pw-input");
			input.type = "password";
			input.placeholder = "Administrator password";
			input.autocomplete = "off";
			input.setAttribute("autocapitalize", "off");
			input.setAttribute("spellcheck", "false");
			input.setAttribute("aria-label", "Administrator password");

			const runBtn = el("button", "ae-btn primary", "Run with Password");
			runBtn.type = "button";
			runBtn.disabled = true;

			input.addEventListener("input", () => {
				runBtn.disabled = input.value.length === 0;
			});
			runBtn.addEventListener("click", submitPassword);

			row.appendChild(input);
			row.appendChild(runBtn);
			box.appendChild(row);
			frag.appendChild(box);
			pwInput = input;
		}

		root.replaceChildren(frag);
		if (focusPassword && pwInput) pwInput.focus();
	}

	function renderRunning() {
		pwInput = null;
		const args = isPlainObject(card.tool.args) ? (card.tool.args as AdminExecArgs) : {};
		const commandRaw = typeof args.command === "string" ? args.command : "";
		const reasonRaw = typeof args.reason === "string" ? args.reason : "";

		const frag = document.createDocumentFragment();
		const statusRow = el("div", "ae-status-row");
		statusRow.appendChild(el("span", "ae-badge", submitted ? "elevating / running…" : "running…"));
		frag.appendChild(statusRow);
		if (reasonRaw) frag.appendChild(reasonSection(reasonRaw).section);
		if (commandRaw) frag.appendChild(commandSection(commandRaw, args.timeoutMs).section);
		root.replaceChildren(frag);
	}

	function renderResult() {
		pwInput = null;
		const args = isPlainObject(card.tool.args) ? (card.tool.args as AdminExecArgs) : {};
		const details = isPlainObject(card.tool.result?.details)
			? (card.tool.result?.details as AdminExecDetails)
			: {};
		const commandRaw = typeof details.command === "string" ? details.command : (typeof args.command === "string" ? args.command : "");
		const reasonRaw = typeof args.reason === "string" ? args.reason : "";

		const frag = document.createDocumentFragment();
		const statusRow = el("div", "ae-status-row");

		if (details.declined) {
			statusRow.appendChild(el("span", "ae-badge warn", "declined"));
		} else if (details.cancelled) {
			statusRow.appendChild(el("span", "ae-badge warn", "cancelled"));
		} else if (details.authFailed) {
			statusRow.appendChild(el("span", "ae-badge err", "auth failed"));
		} else if (typeof details.exitCode === "number") {
			const ok = details.exitCode === 0;
			statusRow.appendChild(el("span", ok ? "ae-badge ok" : "ae-badge err", `exit ${details.exitCode}`));
		} else if (details.error || card.tool.status === "error") {
			statusRow.appendChild(el("span", "ae-badge err", "error"));
		} else {
			statusRow.appendChild(el("span", "ae-badge", card.tool.status));
		}

		if (details.authMethod === "osascript" || details.authMethod === "sudo-stdin") {
			statusRow.appendChild(el("span", "ae-badge", details.authMethod));
		}
		if (typeof details.durationMs === "number" && Number.isFinite(details.durationMs)) {
			statusRow.appendChild(el("span", "ae-badge", `${(details.durationMs / 1000).toFixed(1)}s`));
		}
		if (details.stopped) {
			statusRow.appendChild(el("span", "ae-badge warn", `stopped: ${details.stopped}`));
		}
		if (details.truncated) {
			statusRow.appendChild(el("span", "ae-badge warn", "truncated"));
		}
		frag.appendChild(statusRow);

		if (reasonRaw) frag.appendChild(reasonSection(reasonRaw).section);
		if (commandRaw) frag.appendChild(commandSection(commandRaw, args.timeoutMs).section);

		const rawOutput = typeof details.output === "string"
			? details.output
			: typeof details.error === "string"
				? details.error
				: extractFallbackText(card.tool.result);

		if (rawOutput) {
			const wrap = el("details", "ae-details");
			const failed = details.authFailed || Boolean(details.error) || (typeof details.exitCode === "number" && details.exitCode !== 0);
			if (failed || rawOutput.length <= 600) wrap.open = true;
			wrap.appendChild(el("summary", undefined, "Output"));
			wrap.appendChild(el("pre", "ae-out", sanitizeDisplayText(rawOutput).text));
			frag.appendChild(wrap);
		} else if (!details.declined && !details.cancelled) {
			frag.appendChild(el("div", "ae-muted", "(no output)"));
		}

		root.replaceChildren(frag);
	}

	function render(focusPassword = false) {
		if (card.tool.result) {
			showPasswordDrawer = false;
			renderResult();
			return;
		}
		if (card.waiting && !submitted) {
			renderWaiting(focusPassword);
			return;
		}
		renderRunning();
	}

	function onKey(event: KeyboardEvent) {
		if (!card.waiting || submitted || card.tool.result) return;
		if (event.isComposing || event.keyCode === 229) return;
		const inPassword = event.target === pwInput && pwInput !== null;
		if (event.key === "Escape") {
			event.preventDefault();
			if (inPassword) {
				clearPasswordField();
				showPasswordDrawer = false;
				render(false);
			} else {
				decline();
			}
			return;
		}
		if (event.key === "Enter" && inPassword) {
			event.preventDefault();
			submitPassword();
		}
	}

	document.addEventListener("keydown", onKey);
	lastWaitingKey = card.waiting ? `${card.tool.toolCallId}:waiting` : "";
	render(false);

	return {
		update(next: Card) {
			const prevWaiting = card.waiting;
			const prevResult = Boolean(card.tool.result);
			const nextWaiting = next.waiting;
			const nextResult = Boolean(next.tool.result);
			card = next;

			// Theme-only update while the user may be typing a password: do not rebuild DOM.
			if (prevWaiting && nextWaiting && !prevResult && !nextResult && pwInput !== null) {
				return;
			}
			const key = nextWaiting ? `${next.tool.toolCallId}:waiting` : "";
			if (!prevWaiting && nextWaiting) submitted = false;
			if (key !== lastWaitingKey || prevResult !== nextResult || !nextWaiting) {
				lastWaitingKey = key;
				render(false);
			}
		},
		dispose() {
			clearPasswordField();
			document.removeEventListener("keydown", onKey);
			style.remove();
		},
	};
}
