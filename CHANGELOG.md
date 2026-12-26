# Changelog

All notable changes to this extension are documented here.

## 0.4.0

- New: usage-limit switching. When the active profile reaches a threshold
  (default 90%) of its 5-hour or weekly limit, the extension offers to switch
  to the profile with the most room left. Turn on
  `claudeConfigDirPatcher.usage.autoSwitch` to switch without asking. Set the
  threshold with `claudeConfigDirPatcher.usage.switchThreshold`, or from
  **Limit alerts** in the switcher. Requires usage limits to be on.

## 0.3.2

- Fix: when VS Code can't save a setting because the user `settings.json`
  has unsaved changes or errors, the profile switcher and the usage-limits
  toggle now show a warning with an **Open User Settings** button instead of
  failing with an error (CLAUDE-EXTENSION-W, CLAUDE-EXTENSION-Y).

## 0.3.1

- Fix: match the launch-env builder on Claude Code 2.1.332+. Upstream moved
  `Object.assign(env,helper())` into its own statement and added a Bun
  crash-reporting guard before the return, so the patch point was reported
  missing. Verified against 2.1.330, 2.1.331 and 2.1.332.

## 0.3.0

- New: usage limits per profile (opt-in). Pick **Show usage limits** in the
  profile switcher to see every profile's 5-hour and weekly utilization, plan,
  and reset times. The status bar shows the active profile's 5-hour usage and
  turns yellow at 80% and red at 95% of either limit. Refreshes every 5
  minutes.
- Usage is read the way Claude Code's `/usage` does it: each profile's
  existing Claude login (macOS Keychain or `.credentials.json`) is sent only to
  `api.anthropic.com`. Tokens are never refreshed, logged, or included in
  analytics; an expired login shows as such until Claude Code refreshes it.
- New setting `claudeConfigDirPatcher.usage.enabled` (default off).

## 0.2.1

- New extension icon: two Claude accounts, each inside its own usage gauge,
  with swap arrows between them, replacing the band-aided Claude logo from
  the patch-only days. Source is `assets/icon.svg`.
- README screenshots are served straight from `raw.githubusercontent.com`
  instead of redirecting through `github.com`.

## 0.2.0

- New: profile switcher. A status bar item shows the active Claude Code
  profile; clicking it (or running `Claude Code Profiles: Switch Profile`)
  lists profiles found under `~/.claude-*`, lets you switch, create a new
  profile, or create one from the current login (copies `settings.json` and,
  when stored on disk, `.credentials.json`; Keychain logins sign in once).
  The switcher writes `claudeCode.environmentVariables` into the current VS
  Code profile's settings — no more hand-editing JSON.
- README now leads with a quick start and screenshots.
- Switching back to the default profile now also clears
  `CLAUDE_CONFIG_DIR` from the extension host environment instead of leaving
  the previous profile's value until reload.
- New analytics event `profile.switched` records that a switch/create/capture
  happened (action kind only — never profile names or paths; documented in
  `telemetry.json`, same opt-outs as all other analytics).

## 0.1.16

- Fix "Could not find the claudeCode.environmentVariables launch-env patch
  point" on Claude Code 2.1.311 and newer
  ([#8](https://github.com/leog/claude-code-config-dir-patcher-vscode/issues/8)).
  Upstream now merges a telemetry helper into the launch env on the return
  statement (`return Object.assign(env,helper()),env.CLAUDE_CODE_ENTRYPOINT=`).
  The ENV needle and patched-form regexes now accept that prefix alongside the
  three older shapes.

## 0.1.15

- Fix "Could not find the claudeCode.environmentVariables launch-env patch
  point" on Claude Code 2.1.284 and newer
  ([#7](https://github.com/leog/claude-code-config-dir-patcher-vscode/issues/7)).
  Upstream reshaped the launch-env builder again: the loop now skips
  `CLAUDE_CONFIG_DIR` through a helper and assigns a resolved config dir after
  the loop, before the `CLAUDE_CODE_ENTRYPOINT` return. The ENV needle and
  patched-form regexes now accept that shape alongside the two older ones.
- "Restore Backup" with no backup on disk now shows a "nothing to restore"
  warning instead of failing with an error (CLAUDE-EXTENSION-J). A missing
  backup just means the patch was never applied to that Claude Code build.

## 0.1.14

- Fix "Could not find the claudeCode.environmentVariables launch-env patch
  point" on Claude Code 2.1.275 and newer
  ([#6](https://github.com/leog/claude-code-config-dir-patcher-vscode/issues/6)).
  Upstream reshaped the launch-env loop: its body is now wrapped in braces and
  skips a `CLAUDE_CONFIG_DIR` entry whose value is empty. The ENV needle and
  patched-form regexes now accept both the old and the new shape, so the patch
  applies and verifies again on 2.1.275+ while still matching older builds.

## 0.1.13

- Add a one-time, non-modal review prompt. After the extension has been
  installed for 14 days and the patch is verified as applied, a toast asks for a
  Marketplace review with "Rate it", "Later" and "Don't ask again". "Later" or
  dismissing re-asks once more after another 14 days; the prompt never shows
  more than twice, never while a "Reload Window" prompt is up, and never after
  "Rate it" or "Don't ask again". State lives in VS Code's per-profile global
  storage; nothing is sent anywhere.

## 0.1.12

- Fix a spurious ENOENT error when Claude Code auto-updates on a remote host
  (CLAUDE-EXTENSION-8). Updates install into a new versioned extension
  directory and remove the old one, but the extension host keeps reporting the
  stale path until it restarts, so the auto-patch tried to read an
  `extension.js` that no longer exists. A missing target is now treated like an
  empty or half-written one: skip quietly and let the host restart re-trigger
  the patch.
- Analytics now include an anonymous per-installation user id so Sentry can
  count unique users instead of raw events. The id is a SHA-256 hash of VS
  Code's random telemetry id (`vscode.env.machineId`) prefixed with this
  extension's name — no personal, account, or hardware information, and not
  correlatable with other products' telemetry. Documented in the README,
  `telemetry.json`, and the `analytics.enabled` setting description; both
  existing opt-outs (the setting and VS Code telemetry) still stop all sending.

## 0.1.11

- Fix a spurious "Could not find the claudeCode.environmentVariables launch-env
  patch point" error that could still fire during a Claude Code update
  (CLAUDE-EXTENSION-6). The 0.1.10 fix only handled a fully-truncated (0-byte)
  read, but VS Code can also be caught mid-rewrite with a **partial** file on
  disk — non-empty, so the empty-target guard missed it, yet missing the patch
  point. The patcher now re-reads across a short window when the needle is
  absent: if the file is still changing it's an in-progress update (re-check the
  settled content, otherwise skip and let our hooks re-run); only a settled file
  that still lacks the needle is reported as a genuine upstream regression.

## 0.1.10

- Fix a spurious "Could not find the claudeCode.environmentVariables launch-env
  patch point" error on startup (NODE-5). While Claude Code installs or updates,
  VS Code truncates its `extension.js` before rewriting it, so the auto-patch
  could momentarily read the file as empty (0 bytes) and fail. The patcher now
  retries the read with backoff and, if the target is still empty, skips quietly
  — Claude Code's own activation rewrites the file and re-triggers the patch.

## 0.1.9

- Fix empty Claude Code chat history after switching VS Code profiles
  ([#3](https://github.com/leog/claude-code-config-dir-patcher-vscode/issues/3)).
  Claude Code's storage helpers read `process.env.CLAUDE_CONFIG_DIR` live, but
  the launch-env patch only set that variable when the CLI was spawned — so
  views that load before any spawn (most visibly the chat history) resolved to
  the default `~/.claude` and appeared empty even though the per-profile dir
  held the data. The patcher now mirrors the configured `CLAUDE_CONFIG_DIR`
  into the shared extension host's `process.env` at activation and on
  configuration changes, so history and other storage reads resolve to the
  selected profile dir immediately.

## 0.1.8

- Rename the extension to "Claude Code Profiles" and refresh the Marketplace
  metadata (display name, description, keywords, and categories) for
  discoverability. The internal extension ID, command IDs, and configuration
  keys are unchanged, so existing settings keep working.

## 0.1.7

- Bundle the extension with esbuild. The VSIX drops from 447 KB / 222 files to
  ~177 KB / 9 files, and the extension host loads a single file instead of
  walking `@sentry/core`'s 200+ CJS modules at activation time.
- Add an automated upstream patchability check (`scripts/check-upstream-patchability.mjs`,
  scheduled via `.github/workflows/upstream-check.yml`) that downloads the
  latest `anthropic.claude-code` VSIX daily and opens a tracking issue if the
  patch regex no longer matches — so upstream minifier changes get caught
  before they break users.
- Extract the patch needle/already-patched regexes into a shared
  `patch-regexes.js` module so the runtime patcher and the upstream check
  can't drift out of sync.
- Drop redundant `onCommand:*` activation events that VS Code now derives
  automatically from `contributes.commands`.

## 0.1.6

- Declare `anthropic.claude-code` as an `extensionDependency`. VS Code now
  activates the target before this patcher, eliminating the EBUSY race on
  Windows where both extensions activated on `onStartupFinished` at the same
  time and the file handle was still held open while we tried to write.
- Silently no-op when the target extension isn't installed (previously a
  startup warning toast + a Sentry error event).
- Add an EBUSY/EPERM retry-with-backoff around the patch write to handle
  transient AV-scanner locks on Windows.

## 0.1.5

- Add opt-in Sentry telemetry for activation/command errors and a first-run
  install event. All payloads are scrubbed (home directory and Windows
  `C:\Users\<user>` paths replaced) before being sent, and the integration is
  gated on both `vscode.env.isTelemetryEnabled` and the new
  `claudeConfigDirPatcher.analytics.enabled` setting.

## 0.1.4

- Update the env-var patch regex to match a newer minified form emitted by
  recent Claude Code builds.

## 0.1.3

- Update the IDE-path patch regex to match a newer minified form emitted by
  recent Claude Code builds. The IDE-path patch is now treated as optional
  when upstream already routes the IDE lock through a `CLAUDE_CONFIG_DIR`-
  aware helper.

## 0.1.2

- Fix the extension icon.

## 0.1.1

- Add the extension logo.

## 0.1.0

- Initial release. Patches Anthropic Claude Code's bundled `extension.js` so
  that `claudeCode.environmentVariables.CLAUDE_CONFIG_DIR` is propagated to
  the spawned `claude` process and used for the IDE lock-file path, allowing
  per-workspace Claude config directories to work end-to-end.
