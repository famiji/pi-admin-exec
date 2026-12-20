# pi-admin-exec

[![test](https://github.com/famiji/pi-admin-exec/actions/workflows/test.yml/badge.svg)](https://github.com/famiji/pi-admin-exec/actions/workflows/test.yml)

**Run privileged commands from any Pi session, including the non-interactive ones.**

Pi's existing sudo extensions need an interactive terminal, because that is where
their masked password prompt is drawn. Under `pi --mode json` or `pi --mode rpc`
— which is how pi-web and other front-ends drive Pi — there is no terminal.
`ctx.ui.custom()` returns `undefined` in RPC mode, and the RPC `input` dialog has
no mask field, so an extension cannot draw a masked prompt there either. Those
extensions refuse the session by design.

`pi-admin-exec` gives every Pi session — CLI, RPC, and [Pi Web](https://www.npmjs.com/package/@agegr/pi-web) — a safe way to run privileged commands on macOS:

- **On a local Mac (default):** delegates authentication to macOS's own SecurityAgent dialog (`osascript`), so no password ever enters Pi.
- **In a remote Pi Web or SSH session:** offers an explicit one-shot `/usr/bin/sudo -S -p "" -k` password option via the Pi Web card (ADR 0008) or TUI fallback. Passwords are never cached, logged, stored in `argv`/environment/temp files, or sent to the model.

## How it works

1. `admin_exec` displays the full verbatim command, byte/line counts, timeout, and stated reason before anything runs:
   - **Pi Web:** renders a self-contained web card (`web/admin-exec.ts`, ADR 0008) with **Authorize on Mac**, **Use Password**, and **Decline**.
   - **Pi CLI / fallback:** draws a TUI confirmation panel (`y`/`Enter` for OS dialog, `p` for masked password entry, `n`/`Esc` to decline).
   - **Generic RPC hosts:** falls back to `ctx.ui.confirm` with the OS dialog.
2. Declining runs nothing, and no credential prompt appears.
3. On approval the command is written **verbatim** to a file in a private temporary directory (`mkdtemp`, mode `0700`), together with a small `/bin/sh` driver. Driver internals pin `PATH=/usr/bin:/bin:/usr/sbin:/sbin` and use absolute binary paths (`/usr/bin/pgrep`, `/bin/kill`, `/bin/sleep`), while `cmd.sh` keeps the caller's `PATH` with stdin detached (`< /dev/null`).
4. Authentication runs once:
   - **OS dialog (`osascript`):** macOS prompts in its own SecurityAgent window.
   - **One-shot password (`sudo-stdin`):** writes `${password}\n` once to `/usr/bin/sudo -S -p "" -k -- /bin/sh driver.sh` stdin, immediately closes stdin (`EOF`) so a wrong password fails after one attempt instead of tripping account lockout, and drops the reference.
5. The driver runs the command as root and leaves three files behind: the merged output, the exit status, and a marker if it had to stop the command. Output and stderr are defensively scrubbed for literal password matches (`>= 4` chars) before returning to the model.
6. The attempt (never the password) is appended to the audit log.

### Disable remote password mode

Set `PI_ADMIN_EXEC_DISABLE_REMOTE_PASSWORD=1` in the Pi server environment to reject `sudo-stdin` approvals server-side and allow only the macOS SecurityAgent dialog.

## Install

This package is not on npm. Install it straight from GitHub:

```bash
pi install git:github.com/famiji/pi-admin-exec
```

Pin a release instead of following the default branch:

```bash
pi install git:github.com/famiji/pi-admin-exec@v0.2.1
```

A full URL or a local clone works as well — `pi install
https://github.com/famiji/pi-admin-exec`, or `pi install ./pi-admin-exec` if you
want to edit it. To try it once without installing anything:

```bash
pi -e git:github.com/famiji/pi-admin-exec
```

Requires Pi and Node.js ≥ 22.19.0. macOS only, for now.

`/reload` picks the extension up in a running session. `pi list` shows what is
installed, `pi update --extensions` pulls newer commits, and `pi remove
git:github.com/famiji/pi-admin-exec` drops it again. Add `-l` to any of these to
write to the project's `.pi/settings.json` instead of your user settings.

## Usage

```jsonc
{
  "command": "launchctl bootout system /Library/LaunchDaemons/com.example.agent.plist", // runs as root
  "reason": "unload a stale privileged agent",                                           // shown before anything runs
  "timeoutMs": 900000                                                                    // optional
}
```

- The command runs under `/bin/sh`. **Put every privileged step in this one
  command** (`&&`, `;`, a here-doc, a small inline script). The user
  authenticates once per call, and every call is a separate prompt.
- `reason` is required. It is the point of the confirmation step: the model has
  to state why root is needed, in front of the user, before anything happens.
- `timeoutMs` defaults to 15 minutes. When it expires the whole process tree is
  stopped, not just the elevation helper — a root process the command started
  does not outlive the call. The same holds when the session is aborted or Pi
  exits: the driver notices its caller is gone and stops itself. The temporary
  directory is removed when the call finishes.

### Audit trail

Every call appends one JSON line to `~/.pi/agent/admin-exec.log` (mode `0600`) —
what ran, why, and how it ended:

```json
{"ts":"2026-10-16T09:12:04.881Z","command":"id -u","reason":"check the uid","outcome":"ran","exitCode":0,"durationMs":1180,"authMethod":"osascript"}
```

`outcome` is `ran`, `declined`, `cancelled`, `auth_failed`, or `error`; `authMethod`
is `osascript` or `sudo-stdin` when elevation was attempted. Passwords (and their
lengths or hashes) are never recorded. **Declined, cancelled, and failed-auth
attempts are recorded too** — knowing what was *tried* is the point of a log
like this, not only what succeeded.

```
/admin       last 10 entries
/admin 50    last 50 entries
```

A logging failure never fails the command; it goes to stderr and the command
still runs.

## Security model

### What it does guarantee

- **The command is shown before it runs, hardened against spoofing.** The Pi Web
  card and TUI fallback render strictly plain text (no HTML/Markdown), wrap the
  entire command without truncation, display line/byte counts, and visibly escape
  ANSI escapes, Unicode BiDi direction overrides, and non-printable control
  characters with a warning banner.
- **No password caching, no `argv`/env/file/log exposure.** The default `osascript`
  path never touches a password in userspace. The optional `sudo-stdin` path writes
  the password once to `/usr/bin/sudo -S -p "" -k --` stdin, immediately sends EOF,
  never caches it in memory, defensively scrubs literal matches (`>= 4` chars) from
  returned output/stderr, and omits it from audit logs and `details`.
- **Driver internals cannot be PATH-hijacked.** The watchdog pins a system `PATH`
  and invokes `/usr/bin/pgrep`, `/bin/kill`, and `/bin/sleep` directly; `cmd.sh`
  runs with `< /dev/null` so it cannot inherit stdin.
- **Privileged work happens in a private temporary directory**, created with
  `mkdtemp` and mode `0700`, and is deleted in a `finally` block. The audit log
  directory is ensured `0700` and the file `0600` on every write.
- **The exit code is data, not an error condition.** The driver writes the status
  to a file instead of printing it, so a failing command is a normal tool result
  and a command cannot forge its own status by printing something.
- **A timeout is a real timeout.** The driver kills the process tree it started,
  counts down on its own clock, and leaves a marker so the result says the
  command was stopped rather than failed.

### What it does not guarantee

- **TLS-terminating proxies see `sudo-stdin` payloads.** Pi Web forwards web card
  answers via `POST /api/agent/[id]` without persisting or logging them, but a
  reverse proxy or tunnel that terminates TLS (such as Cloudflare Tunnel) can
  observe the plaintext request body. Prefer LAN, Tailscale, or SSH forwarding
  when entering a password remotely. For higher assurance without sending a
  password through userspace at all, prefer a scoped `sudoers` `NOPASSWD` rule or
  hardware-backed SSH/WebAuthn PAM authentication (`pam_rssh` /
  `pam-ssh-agent-webauthn`).
- **The macOS dialog does not display the command text.** The system window only
  says that an application wants to make changes. The Pi confirmation dialog/card
  is the only place the command appears, so **in a non-interactive run (`pi -p`)
  there is no confirmation dialog at all** — the command is written to stderr
  instead, and the password prompt is the only gate. Prefer running this tool
  from an interactive session.
- **Defensive scrubbing is not a DLP boundary.** Literal password replacement
  cannot catch encoded/transformed copies (e.g. base64), and anything else a
  privileged command prints lands in the model's context.
- **This is not a sandbox and not a privilege boundary.** The user authorizes, at
  the operating-system level, a shell as root. A command that is wrong is wrong
  with root.
- **The wrapped command inherits the invoking user's `PATH`.** Root `PATH` quirks
  inside `cmd.sh` are the command's problem, not the tool's.

## Comparison with other Pi sudo packages

| | works in pi-web / RPC | credential prompt | refuses headless |
|---|---|---|---|
| **pi-admin-exec** | yes | OS dialog | no |
| `@pi-archimedes/sudo` | no | masked prompt in the TUI | yes |
| `pi-private-input` | no | masked prompt in the TUI | yes |
| `@xynogen/pix-sudo` | no | PAM prompt | yes |
| `@tinoy/pi-sudo-approve` | no | desktop prompt window or TUI | — |

*(Summarised from those packages' documentation; check their source before relying on it.)*

If you work in the TUI and want a credential cache with a TTL and output
scrubbing, `@pi-archimedes/sudo` is a good fit. If you need privileged commands
from pi-web or from a headless run, that design cannot work — which is the gap
this package fills.

## Platform support

| Platform | Mechanism | Status |
|---|---|---|
| macOS | `osascript … with administrator privileges` | implemented |
| Linux | `pkexec` (polkit agent) | not implemented |
| Windows | UAC, via `Start-Process -Verb RunAs` or `sudo.exe` | not implemented |

Two things worth knowing before porting:

- The platform-independent half — `buildDriver` in `src/elevate.mjs` — is reused
  as-is. A backend only supplies the elevation command and the cancel detection.
- **Do not pretend the platforms are equivalent.** On macOS, and on Linux with
  polkit, the user types a password. **Windows UAC is a consent dialog**: an
  administrator clicks *Yes* without typing anything. Microsoft's own `sudo.exe`
  documents this — *"sudo can only be elevated via the User Account Control
  (UAC) … verification prompt"* — so a Windows port would have a strictly weaker
  gate. Windows elevation also does not return the child's stdout or exit code,
  which needs a temp-file handshake on top of `-Wait`.

## Development

```bash
npm test   # node --test — no root, no dialogs
```

The suite runs the driver under plain `/bin/sh`, so it covers the exit status,
stderr merging, verbatim quoting, the deadline and its kill of the whole tree,
and AppleScript path escaping — no root, no dialogs.

```
extensions/admin-exec.ts   the tool: approval, elevation, scrubbing, /admin command
src/elevate.mjs            driver + macOS osascript/sudo-stdin backends + sanitization + audit formatting
web/admin-exec.ts          self-contained Pi Web ADR 0008 card
test/admin-exec.test.mjs
```

## License

MIT
