const fs = require("fs");
const crypto = require("crypto");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const vscode = require("vscode");

const execFileAsync = promisify(execFile);
const {
  analyze,
  patchEnv,
  patchIdePath,
} = require("./patch-core");

const TARGET_EXTENSION_ID = "anthropic.claude-code";
const BACKUP_SUFFIX = ".claude-config-dir-patcher.bak";
const SENTRY_DSN =
  "https://cd6cc7db78c15551abba61c188056ad1@o4511368420196352.ingest.us.sentry.io/4511368450342912";
const SENTRY_FLUSH_TIMEOUT_MS = 2000;
const SENTRY_STRING_MAX_LENGTH = 1200;
const INSTALL_ANALYTICS_REPORTED_KEY = "analytics.installEventReported";
const REVIEW_PROMPT_KEY = "reviewPrompt";
const REVIEW_PROMPT_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
const REVIEW_PROMPT_MAX_ASKS = 2;
const REVIEW_URL =
  "https://marketplace.visualstudio.com/items?itemName=leog.claude-code-config-dir-patcher&ssr=false#review-details";

let sentry;
let sentryEnabled = false;
let sentryStateKey = "";

function getConfig() {
  return vscode.workspace.getConfiguration("claudeConfigDirPatcher");
}

// Claude Code's storage helpers (history, auth, sessions) read
// process.env.CLAUDE_CONFIG_DIR live. The launch-env patch only sets that var
// when the CLI is spawned, so views that load before any spawn — most visibly
// the chat history — resolve to the default ~/.claude and appear empty after a
// profile switch. We share the extension host process with anthropic.claude-code,
// so mirroring the configured value into process.env here makes those reads
// resolve to the selected profile dir immediately, before anything is launched.
function syncConfigDirEnv() {
  try {
    const entries = vscode.workspace
      .getConfiguration("claudeCode")
      .get("environmentVariables");
    if (!Array.isArray(entries)) {
      return;
    }
    const entry = entries.find(
      (item) => item && item.name === "CLAUDE_CONFIG_DIR" && item.value
    );
    if (entry) {
      process.env.CLAUDE_CONFIG_DIR = String(entry.value);
    }
  } catch (_error) {
    // Never let env mirroring break activation.
  }
}

// ---------------------------------------------------------------------------
// Profiles. A "profile" is nothing more than a CLAUDE_CONFIG_DIR value stored
// per VS Code profile in claudeCode.environmentVariables. The status bar shows
// the active one and the switcher writes the setting, so users never have to
// hand-edit settings JSON.
// ---------------------------------------------------------------------------

let profileStatusBarItem;

function getDefaultConfigDir() {
  return path.join(os.homedir(), ".claude");
}

function getActiveConfigDir() {
  const entries = vscode.workspace
    .getConfiguration("claudeCode")
    .get("environmentVariables");
  if (!Array.isArray(entries)) {
    return undefined;
  }
  const entry = entries.find(
    (item) => item && item.name === "CLAUDE_CONFIG_DIR" && item.value
  );
  return entry ? String(entry.value) : undefined;
}

function getProfileLabel(dir) {
  if (!dir || dir === getDefaultConfigDir()) {
    return "default";
  }
  return path.basename(dir).replace(/^\.claude-/, "");
}

function listProfileDirs() {
  let names;
  try {
    names = fs.readdirSync(os.homedir());
  } catch (_error) {
    return [];
  }
  return names
    .filter((name) => name.startsWith(".claude-"))
    .map((name) => path.join(os.homedir(), name))
    .filter((dir) => {
      try {
        return fs.statSync(dir).isDirectory();
      } catch (_error) {
        return false;
      }
    })
    .sort();
}

// VS Code refuses to write user settings while settings.json is dirty or
// invalid (CodeExpectedError, CLAUDE-EXTENSION-W/Y). That's the user's file to
// fix, not a bug: say so and point at it instead of reporting it.
async function updateUserSetting(config, key, value) {
  try {
    await config.update(key, value, vscode.ConfigurationTarget.Global);
    return true;
  } catch (error) {
    if (!error || error.name !== "CodeExpectedError") {
      throw error;
    }
    const open = "Open User Settings";
    const choice = await vscode.window.showWarningMessage(
      `Couldn't save the setting: ${error.message}`,
      open
    );
    if (choice === open) {
      await vscode.commands.executeCommand("workbench.action.openSettingsJson");
    }
    return false;
  }
}

async function setActiveConfigDir(dir) {
  const config = vscode.workspace.getConfiguration("claudeCode");
  // Base the write on the user/profile-level value, not the merged effective
  // one, so workspace-level entries never get copied into user settings.
  const inspected = config.inspect("environmentVariables");
  const current = inspected ? inspected.globalValue : undefined;
  const entries = (Array.isArray(current) ? current : []).filter(
    (item) => !(item && item.name === "CLAUDE_CONFIG_DIR")
  );
  if (dir) {
    entries.push({ name: "CLAUDE_CONFIG_DIR", value: dir });
  }
  if (!(await updateUserSetting(config, "environmentVariables", entries.length ? entries : undefined))) {
    return false;
  }
  // syncConfigDirEnv only ever sets the var, so clear it here when switching
  // back to the default profile; otherwise extension-side storage reads keep
  // resolving to the previously selected dir until the window reloads.
  if (!dir) {
    delete process.env.CLAUDE_CONFIG_DIR;
  }
  return true;
}

// ponytail: capture copies on-disk credential/settings files only. Logins kept
// in the OS keychain (macOS) can't be copied; the new profile asks to sign in once.
function captureLoginFiles(fromDir, toDir) {
  for (const name of [".credentials.json", "settings.json"]) {
    const source = path.join(fromDir, name);
    if (fs.existsSync(source)) {
      fs.copyFileSync(source, path.join(toDir, name));
    }
  }
  return fs.existsSync(path.join(toDir, ".credentials.json"));
}

function promptProfileName() {
  return vscode.window.showInputBox({
    prompt: "Profile name — its account files will live in ~/.claude-<name>",
    placeHolder: "work",
    validateInput: (value) => {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
        return "Use letters, numbers, dots, dashes, or underscores.";
      }
      if (fs.existsSync(path.join(os.homedir(), `.claude-${value}`))) {
        return `~/.claude-${value} already exists — pick it from the switcher instead.`;
      }
      return undefined;
    },
  });
}

async function switchProfile() {
  const defaultDir = getDefaultConfigDir();
  const configured = getActiveConfigDir();
  const activeDir = configured === defaultDir ? undefined : configured;
  const dirs = listProfileDirs();
  if (activeDir && !dirs.includes(activeDir)) {
    dirs.unshift(activeDir);
  }

  const usageEnabled = isUsageEnabled();
  // Shows the cached values instantly; the refresh lands in the status bar and
  // the next time the switcher opens.
  void refreshUsage();

  const items = [undefined, ...dirs].map((dir) => ({
    label: `$(account) ${getProfileLabel(dir)}`,
    description: `${dir || defaultDir}${dir === activeDir ? " — active" : ""}`,
    detail: usageEnabled ? describeUsage(getUsage(dir)) || "Checking usage…" : undefined,
    dir,
  }));
  items.push(
    { label: "", kind: vscode.QuickPickItemKind.Separator },
    ...(usageEnabled
      ? [
          {
            label: "$(bell) Limit alerts",
            description: `At ${getConfig().get("usage.switchThreshold", 90)}%: ${
              getConfig().get("usage.autoSwitch", false) ? "switch automatically" : "suggest a switch"
            }`,
            action: "limits",
          },
        ]
      : [
          {
            label: "$(graph) Show usage limits",
            description: "5-hour and weekly limits for every profile",
            action: "usage",
          },
        ]),
    {
      label: "$(add) New profile",
      description: "Starts signed out, so you can log in to another account",
      action: "create",
    },
    {
      label: "$(files) New profile from current login",
      description: "Copies the active profile's settings and on-disk login",
      action: "capture",
    }
  );

  const pick = await vscode.window.showQuickPick(items, {
    placeHolder: "Claude Code account for this VS Code profile",
  });
  if (!pick) {
    return;
  }
  if (pick.action === "usage") {
    await enableUsage();
    return;
  }
  if (pick.action === "limits") {
    await openLimitSettings();
    return;
  }

  let dir = pick.dir;
  let action = "switch";
  if (pick.action) {
    const name = await promptProfileName();
    if (!name) {
      return;
    }
    dir = path.join(os.homedir(), `.claude-${name}`);
    fs.mkdirSync(dir, { recursive: true });
    action = pick.action;
    if (pick.action === "capture") {
      if (!captureLoginFiles(activeDir || defaultDir, dir)) {
        vscode.window.showInformationMessage(
          "Settings copied. Your login is kept in the OS keychain and can't be copied, so the new profile will ask you to sign in once."
        );
      }
    }
  } else if (dir === activeDir) {
    return;
  }

  await activateProfile(dir, action);
}

async function activateProfile(dir, action, reason = "") {
  if (!(await setActiveConfigDir(dir))) {
    return;
  }
  updateProfileStatusBar();
  captureAnalyticsEvent("profile.switched", {
    tags: { profile_action: action },
  });
  await promptReload(
    `${reason}Claude Code profile is now "${getProfileLabel(dir)}". Reload VS Code so Claude Code picks it up.`
  );
}

function updateProfileStatusBar() {
  if (!profileStatusBarItem) {
    return;
  }
  const dir = getActiveConfigDir();
  const usage = getUsage(dir);
  const fiveHour = usage && usage.state === "ok" ? percent(usage.fiveHour) : undefined;
  const peak = peakPercent(usage) || 0;

  profileStatusBarItem.text = `$(account) Claude: ${getProfileLabel(dir)}${
    fiveHour === undefined ? "" : ` · ${fiveHour}%`
  }`;
  profileStatusBarItem.backgroundColor =
    peak >= 95
      ? new vscode.ThemeColor("statusBarItem.errorBackground")
      : peak >= 80
        ? new vscode.ThemeColor("statusBarItem.warningBackground")
        : undefined;
  profileStatusBarItem.tooltip = [
    `Claude Code profile: ${dir || getDefaultConfigDir()}`,
    describeUsage(usage),
    "Click to switch or create profiles.",
  ]
    .filter(Boolean)
    .join("\n");
}

// ---------------------------------------------------------------------------
// Usage limits (opt-in via claudeConfigDirPatcher.usage.enabled). Reads each
// profile's Claude login exactly where Claude Code keeps it and asks
// api.anthropic.com for its 5-hour / weekly utilization: the same request
// behind Claude Code's /usage. The token is sent nowhere else and never logged.
// ---------------------------------------------------------------------------

// Test hook for scripts/e2e-usage-switch.mjs: points usage at a local mock and
// skips the Keychain, so real logins never reach the mock.
const E2E_USAGE_URL = /^http:\/\/127\.0\.0\.1:\d+\//.test(process.env.CLAUDE_PROFILES_E2E_USAGE_URL || "")
  ? process.env.CLAUDE_PROFILES_E2E_USAGE_URL
  : undefined;
const USAGE_URL = E2E_USAGE_URL || "https://api.anthropic.com/api/oauth/usage";
const USAGE_REFRESH_MS = 5 * 60 * 1000;
const usageByDir = new Map();
let usageRefresh;

function isUsageEnabled() {
  return getConfig().get("usage.enabled", false);
}

function usageKey(dir) {
  return dir && dir !== getDefaultConfigDir() ? dir : "";
}

function getUsage(dir) {
  return isUsageEnabled() ? usageByDir.get(usageKey(dir)) : undefined;
}

// Claude Code names its macOS Keychain item after the config dir: the bare name
// for the default ~/.claude, plus a sha256 prefix of the dir when
// CLAUDE_CONFIG_DIR points elsewhere.
function getKeychainService(dir) {
  const key = usageKey(dir);
  return key
    ? `Claude Code-credentials-${crypto.createHash("sha256").update(key).digest("hex").slice(0, 8)}`
    : "Claude Code-credentials";
}

async function readOAuth(dir) {
  if (process.platform === "darwin" && !E2E_USAGE_URL) {
    try {
      const { stdout } = await execFileAsync(
        "security",
        ["find-generic-password", "-a", os.userInfo().username, "-w", "-s", getKeychainService(dir)],
        { timeout: 5000 }
      );
      return JSON.parse(stdout).claudeAiOauth;
    } catch (_error) {
      // Not in the Keychain: fall back to the file Claude Code also writes.
    }
  }
  try {
    const file = path.join(usageKey(dir) || getDefaultConfigDir(), ".credentials.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).claudeAiOauth;
  } catch (_error) {
    return undefined;
  }
}

async function fetchUsage(dir) {
  const oauth = await readOAuth(dir);
  if (!oauth || !oauth.accessToken) {
    return { state: "signed-out" };
  }
  const plan = oauth.subscriptionType;
  // Never refresh the token here: that would rotate the refresh token Claude
  // Code holds. An expired token is refreshed the next time Claude Code runs.
  if (oauth.expiresAt && oauth.expiresAt < Date.now()) {
    return { state: "expired", plan };
  }
  const response = await fetch(USAGE_URL, {
    headers: {
      Authorization: `Bearer ${oauth.accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.timeout(10000),
  });
  if (response.status === 401) {
    return { state: "expired", plan };
  }
  const body = response.ok ? await response.json() : undefined;
  if (!body || (!body.five_hour && !body.seven_day)) {
    return { state: "error", plan };
  }
  return { state: "ok", plan, fiveHour: body.five_hour, sevenDay: body.seven_day };
}

// ponytail: every open window polls on its own timer; share results through
// globalState if a handful of requests per 5 minutes ever matters.
function refreshUsage() {
  if (!isUsageEnabled()) {
    return Promise.resolve();
  }
  if (!usageRefresh) {
    const dirs = [undefined, ...listProfileDirs()];
    const active = usageKey(getActiveConfigDir());
    if (active && !dirs.includes(active)) {
      dirs.push(active);
    }
    usageRefresh = Promise.all(
      dirs.map(async (dir) => {
        let result;
        try {
          result = await fetchUsage(dir);
        } catch (_error) {
          result = { state: "error" };
        }
        usageByDir.set(usageKey(dir), result);
      })
    ).finally(() => {
      usageRefresh = undefined;
      updateProfileStatusBar();
      void checkUsageLimit();
    });
  }
  return usageRefresh;
}

function peakPercent(usage) {
  return usage && usage.state === "ok"
    ? Math.max(percent(usage.fiveHour) || 0, percent(usage.sevenDay) || 0)
    : undefined;
}

// Profile under the threshold with the most room left, or undefined.
function pickSwitchTarget(activeDir, threshold) {
  const active = usageKey(activeDir);
  let best;
  for (const dir of [undefined, ...listProfileDirs()]) {
    const peak = peakPercent(usageByDir.get(usageKey(dir)));
    if (usageKey(dir) !== active && peak !== undefined && peak < threshold && (!best || peak < best.peak)) {
      best = { dir, peak };
    }
  }
  return best;
}

// Offers (or makes) one switch each time the active profile crosses the
// threshold; re-arms once it drops back under it or the profile changes.
// ponytail: each open window checks on its own, so windows in different VS Code
// profiles can land on the same spare account; coordinate via globalState if that bites.
let limitAlertedFor;
async function checkUsageLimit() {
  const config = getConfig();
  const threshold = config.get("usage.switchThreshold", 90);
  const activeDir = getActiveConfigDir();
  const key = usageKey(activeDir) || "";
  const peak = peakPercent(usageByDir.get(usageKey(activeDir)));
  if (peak === undefined || peak < threshold) {
    if (limitAlertedFor === key) {
      limitAlertedFor = undefined;
    }
    return;
  }
  if (limitAlertedFor === key) {
    return;
  }
  const target = pickSwitchTarget(activeDir, threshold);
  if (!target) {
    return;
  }
  limitAlertedFor = key;
  const reason = `"${getProfileLabel(activeDir)}" is at ${peak}% of its usage limit. `;
  const next = `"${getProfileLabel(target.dir)}" (${target.peak}%)`;
  if (config.get("usage.autoSwitch", false)) {
    await activateProfile(target.dir, "auto-switch", `${reason}Switched to ${next}. `);
    return;
  }
  const switchNow = `Switch to ${getProfileLabel(target.dir)}`;
  const settings = "Threshold & Auto-Switch…";
  const choice = await vscode.window.showWarningMessage(
    `${reason}Switch to ${next}?`,
    switchNow,
    settings
  );
  if (choice === switchNow) {
    await activateProfile(target.dir, "suggested-switch");
  } else if (choice === settings) {
    await openLimitSettings();
  }
}

function openLimitSettings() {
  return vscode.commands.executeCommand(
    "workbench.action.openSettings",
    "claudeConfigDirPatcher.usage"
  );
}

function percent(window) {
  return window && typeof window.utilization === "number"
    ? Math.round(window.utilization)
    : undefined;
}

function formatReset(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return date.getTime() - Date.now() < 24 * 60 * 60 * 1000
    ? time
    : `${date.toLocaleDateString([], { weekday: "short" })} ${time}`;
}

function formatWindow(label, window) {
  const value = percent(window);
  if (value === undefined) {
    return undefined;
  }
  const reset = window.resets_at ? ` (resets ${formatReset(window.resets_at)})` : "";
  return `${label} ${value}%${reset}`;
}

function describeUsage(usage) {
  if (!usage) {
    return undefined;
  }
  const plan = usage.plan ? `${usage.plan[0].toUpperCase()}${usage.plan.slice(1)} · ` : "";
  switch (usage.state) {
    case "ok":
      return (
        plan +
        [formatWindow("5h", usage.fiveHour), formatWindow("week", usage.sevenDay)]
          .filter(Boolean)
          .join(" · ")
      );
    case "signed-out":
      return "Not signed in";
    case "expired":
      return `${plan}Login expired, open Claude Code in this profile to refresh it`;
    default:
      return `${plan}Usage unavailable`;
  }
}

async function enableUsage() {
  const choice = await vscode.window.showInformationMessage(
    "Show usage limits for each Claude Code profile?",
    {
      modal: true,
      detail:
        "To show each profile's 5-hour and weekly limits, this extension reads that profile's Claude login (the one Claude Code already stores) and sends it only to api.anthropic.com: the same request Claude Code's /usage makes. It is never sent anywhere else or included in analytics. Turn it off any time in Settings under Claude Code Profiles › Usage.",
    },
    "Show usage"
  );
  if (choice !== "Show usage") {
    return;
  }
  if (await updateUserSetting(getConfig(), "usage.enabled", true)) {
    await refreshUsage();
  }
}

function getExtensionEnvironment(context) {
  if (context.extensionMode === vscode.ExtensionMode.Development) {
    return "development";
  }
  if (context.extensionMode === vscode.ExtensionMode.Test) {
    return "test";
  }
  return "production";
}

function getPackageInfo(context) {
  const packageJson = context.extension.packageJSON || {};
  return {
    name: packageJson.name || "claude-code-config-dir-patcher",
    version: packageJson.version || "0.0.0",
  };
}

function canSendAnalytics() {
  const config = getConfig();
  if (config.get("errorAnalytics.enabled", true) === false) {
    return false;
  }

  return vscode.env.isTelemetryEnabled && config.get("analytics.enabled", true);
}

function loadSentry() {
  if (sentry) {
    return sentry;
  }

  try {
    sentry = require("@sentry/core");
  } catch (_error) {
    return undefined;
  }

  return sentry;
}

function createSentryFetchTransport(options) {
  return sentry.createTransport(options, async (request) => {
    const response = await fetch(options.url, {
      method: "POST",
      body: request.body,
      headers: options.headers,
    });

    return {
      statusCode: response.status,
      headers: {
        "retry-after": response.headers.get("retry-after"),
        "x-sentry-rate-limits": response.headers.get("x-sentry-rate-limits"),
      },
    };
  });
}

function getSentryIntegrations() {
  return [
    typeof sentry.dedupeIntegration === "function" ? sentry.dedupeIntegration() : undefined,
    typeof sentry.linkedErrorsIntegration === "function"
      ? sentry.linkedErrorsIntegration({ limit: 3 })
      : undefined,
  ].filter(Boolean);
}

function initializeAnalytics(context) {
  updateAnalytics(context);

  context.subscriptions.push(
    vscode.env.onDidChangeTelemetryEnabled(() => {
      updateAnalytics(context);
      void reportInstallAnalytics(context);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration("claudeConfigDirPatcher.analytics") ||
        event.affectsConfiguration("claudeConfigDirPatcher.errorAnalytics")
      ) {
        updateAnalytics(context);
        void reportInstallAnalytics(context);
      }
    })
  );
}

function updateAnalytics(context) {
  if (!canSendAnalytics()) {
    void closeAnalytics();
    return;
  }

  const packageInfo = getPackageInfo(context);
  const environment = getExtensionEnvironment(context);
  const stateKey = `${packageInfo.name}|${packageInfo.version}|${environment}`;
  if (sentryEnabled && stateKey === sentryStateKey) {
    return;
  }

  const sdk = loadSentry();
  if (!sdk) {
    return;
  }

  if (sentryEnabled) {
    void closeAnalytics();
  }

  sentry = sdk;
  sentry.initAndBind(sentry.ServerRuntimeClient, {
    dsn: SENTRY_DSN,
    release: `${packageInfo.name}@${packageInfo.version}`,
    environment,
    transport: createSentryFetchTransport,
    stackParser: sentry.createStackParser(sentry.nodeStackLineParser()),
    integrations: getSentryIntegrations(),
    sendDefaultPii: false,
    maxBreadcrumbs: 10,
    tracesSampleRate: 0,
    sampleRate: 1,
    beforeSend: scrubSentryEvent,
  });

  sentry.getGlobalScope().setUser({ id: getAnalyticsUserId() });
  sentry.getGlobalScope().setTags({
    extension_name: packageInfo.name,
    vscode_ui_kind: vscode.env.uiKind === vscode.UIKind.Web ? "web" : "desktop",
    vscode_remote_name: vscode.env.remoteName || "none",
  });
  sentry.getGlobalScope().setContext("runtime", {
    vscodeVersion: vscode.version,
    nodeVersion: process.versions.node,
  });

  sentryEnabled = true;
  sentryStateKey = stateKey;
}

// Anonymous per-installation id so Sentry can count unique users instead of raw
// events. vscode.env.machineId is VS Code's random telemetry UUID (not derived
// from hardware or account data); hashing it with an extension-specific prefix
// means the value we send can't be correlated with any other product's telemetry.
function getAnalyticsUserId() {
  return crypto
    .createHash("sha256")
    .update(`claude-code-config-dir-patcher:${vscode.env.machineId}`)
    .digest("hex")
    .slice(0, 32);
}

function captureError(error, source) {
  if (!sentryEnabled || !canSendAnalytics()) {
    return;
  }

  const sdk = loadSentry();
  if (!sdk) {
    return;
  }

  try {
    sdk.withScope((scope) => {
      scope.setLevel("error");
      scope.setTag("source", source);
      scope.setTag("error_name", redactSensitiveText(error && error.name ? error.name : "Error"));
      setErrorAnalyticsContext(scope, error);
      sdk.captureException(toSentryError(error));
    });
  } catch (_captureError) {
    // Error analytics must never break the extension's primary behavior.
  }
}

function captureAnalyticsEvent(eventName, { contexts = {}, tags = {} } = {}) {
  if (!sentryEnabled || !canSendAnalytics()) {
    return false;
  }

  const sdk = loadSentry();
  if (!sdk) {
    return false;
  }

  try {
    sdk.captureEvent({
      message: eventName,
      level: "info",
      tags: {
        analytics_event: eventName,
        ...tags,
      },
      contexts,
    });
    return true;
  } catch (_captureError) {
    return false;
  }
}

function setErrorAnalyticsContext(scope, error) {
  const analytics = error && error.errorAnalytics;
  if (!analytics || typeof analytics !== "object") {
    return;
  }

  for (const [name, value] of Object.entries(analytics.contexts || {})) {
    scope.setContext(name, value);
  }

  for (const [name, value] of Object.entries(analytics.tags || {})) {
    scope.setTag(name, redactSensitiveText(value));
  }
}

function toSentryError(error) {
  if (error instanceof Error) {
    const normalized = new Error(redactSensitiveText(error.message || error.name));
    normalized.name = redactSensitiveText(error.name || "Error");
    if (error.stack) {
      normalized.stack = redactSensitiveText(error.stack);
    }
    return normalized;
  }

  return new Error(redactSensitiveText(String(error)));
}

function scrubSentryEvent(event) {
  return scrubTelemetryValue(event);
}

function scrubTelemetryValue(value, depth = 0) {
  if (depth > 8) {
    return "[MaxDepth]";
  }

  if (typeof value === "string") {
    return redactSensitiveText(value);
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => scrubTelemetryValue(item, depth + 1));
  }

  const scrubbed = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    if (key === "request" || key === "server_name") {
      continue;
    }
    // Keep only the anonymous id we set ourselves out of any user object; drop
    // everything else the SDK might attach (ip_address, email, username).
    if (key === "user") {
      if (nestedValue && typeof nestedValue === "object" && nestedValue.id) {
        scrubbed[key] = { id: String(nestedValue.id) };
      }
      continue;
    }
    scrubbed[key] = scrubTelemetryValue(nestedValue, depth + 1);
  }
  return scrubbed;
}

function redactSensitiveText(value) {
  const text = String(value);
  const home = os.homedir();
  let redacted = text;

  if (home) {
    redacted = redacted.split(home).join("<home>");
  }

  redacted = redacted
    .replace(/\/Users\/[^/\s:]+/g, "/Users/<user>")
    .replace(/\/home\/[^/\s:]+/g, "/home/<user>")
    .replace(/[A-Za-z]:\\Users\\[^\\\s:]+/g, "C:\\Users\\<user>");

  if (redacted.length > SENTRY_STRING_MAX_LENGTH) {
    return `${redacted.slice(0, SENTRY_STRING_MAX_LENGTH)}...`;
  }

  return redacted;
}

async function closeAnalytics() {
  if (!sentryEnabled || !sentry) {
    return;
  }

  sentryEnabled = false;
  sentryStateKey = "";

  try {
    await sentry.close(SENTRY_FLUSH_TIMEOUT_MS);
  } catch (_error) {
    // Best-effort flush only.
  }
}

async function reportInstallAnalytics(context) {
  try {
    if (context.globalState.get(INSTALL_ANALYTICS_REPORTED_KEY)) {
      return;
    }

    const packageInfo = getPackageInfo(context);
    const captured = captureAnalyticsEvent("extension.installed", {
      contexts: {
        extension_install: {
          name: packageInfo.name,
          version: packageInfo.version,
          installedVersion: packageInfo.version,
          activation: "firstActivation",
        },
        target_extension: getTargetExtensionContext(),
      },
      tags: {
        extension_version: packageInfo.version,
        installed_version: packageInfo.version,
        target_extension_version: getTargetExtensionVersion(),
      },
    });

    if (captured) {
      await context.globalState.update(INSTALL_ANALYTICS_REPORTED_KEY, {
        version: packageInfo.version,
        reportedAt: new Date().toISOString(),
      });
    }
  } catch (_error) {
    // Install analytics should never affect activation.
  }
}

async function maybeAskForReview(context) {
  try {
    const state = context.globalState.get(REVIEW_PROMPT_KEY) || { since: Date.now(), asks: 0 };
    const due =
      !state.done &&
      state.asks < REVIEW_PROMPT_MAX_ASKS &&
      Date.now() - state.since >= REVIEW_PROMPT_AFTER_MS &&
      verifyPatch().ok;
    if (!due) {
      await context.globalState.update(REVIEW_PROMPT_KEY, state);
      return;
    }

    const choice = await vscode.window.showInformationMessage(
      "Enjoying Claude Code Profiles? A quick Marketplace review helps others find it.",
      "Rate it",
      "Later",
      "Don't ask again"
    );
    if (choice === "Rate it") {
      await vscode.env.openExternal(vscode.Uri.parse(REVIEW_URL));
    }
    await context.globalState.update(REVIEW_PROMPT_KEY, {
      since: Date.now(),
      asks: state.asks + 1,
      done: choice === "Rate it" || choice === "Don't ask again",
    });
  } catch (_error) {
    // The review prompt must never affect activation.
  }
}

function createAnalyticsError(message, analytics) {
  const error = new Error(message);
  error.errorAnalytics = analytics;
  return error;
}

function addErrorAnalytics(error, analytics) {
  if (error && typeof error === "object") {
    error.errorAnalytics = mergeErrorAnalytics(error.errorAnalytics, analytics);
  }
  return error;
}

function mergeErrorAnalytics(existing, next) {
  return {
    contexts: {
      ...((existing && existing.contexts) || {}),
      ...((next && next.contexts) || {}),
    },
    tags: {
      ...((existing && existing.tags) || {}),
      ...((next && next.tags) || {}),
    },
  };
}

function getTargetExtension() {
  return vscode.extensions.getExtension(TARGET_EXTENSION_ID);
}

function getTargetExtensionContext(extension = getTargetExtension()) {
  if (!extension) {
    return {
      id: TARGET_EXTENSION_ID,
      installed: false,
    };
  }

  const packageJson = extension.packageJSON || {};
  return {
    id: TARGET_EXTENSION_ID,
    installed: true,
    version: packageJson.version || "unknown",
    extensionPath: extension.extensionPath,
    isActive: Boolean(extension.isActive),
  };
}

function getTargetExtensionVersion(extension = getTargetExtension()) {
  return getTargetExtensionContext(extension).version || "not-installed";
}

function getSourceHash(source) {
  return crypto.createHash("sha256").update(source).digest("hex").slice(0, 16);
}

function getPatchDiagnostics(filePath, source, status, extension = getTargetExtension()) {
  return {
    contexts: {
      target_extension: getTargetExtensionContext(extension),
      patch_target: {
        filePath,
        backupExists: filePath ? fs.existsSync(`${filePath}${BACKUP_SUFFIX}`) : false,
        sourceLength: source.length,
        sourceSha256: getSourceHash(source),
      },
      patch_status: status,
    },
    tags: {
      target_extension_version: getTargetExtensionVersion(extension),
      target_source_sha256: getSourceHash(source),
    },
  };
}

function getTargetOnlyDiagnostics(filePath, extension = getTargetExtension()) {
  return {
    contexts: {
      target_extension: getTargetExtensionContext(extension),
      patch_target: {
        filePath,
        backupExists: filePath ? fs.existsSync(`${filePath}${BACKUP_SUFFIX}`) : false,
      },
    },
    tags: {
      target_extension_version: getTargetExtensionVersion(extension),
    },
  };
}

function getTargetExtensionPath() {
  const extension = getTargetExtension();
  if (!extension) {
    throw createAnalyticsError(
      `VS Code extension ${TARGET_EXTENSION_ID} is not installed.`,
      getTargetOnlyDiagnostics(undefined, extension)
    );
  }
  return extension.extensionPath;
}

function getExtensionJsPath() {
  return path.join(getTargetExtensionPath(), "extension.js");
}

function readTarget() {
  const filePath = getExtensionJsPath();
  try {
    return { filePath, source: fs.readFileSync(filePath, "utf8") };
  } catch (error) {
    throw addErrorAnalytics(error, getTargetOnlyDiagnostics(filePath));
  }
}

// While Claude Code installs or updates, VS Code truncates extension.js before
// rewriting it, so a startup read can momentarily return an empty file. Retry
// with backoff so we patch the real content rather than failing on the gap.
async function readTargetWithRetry() {
  const delays = [50, 150, 400, 1000];
  let result = readTarget();
  for (let attempt = 0; result.source.length === 0 && attempt < delays.length; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    result = readTarget();
  }
  return result;
}

// Re-read the target across a backoff window to tell an in-progress rewrite
// apart from a settled file. The empty-file guard only catches a fully-truncated
// read; an update can also be caught mid-write as a non-empty but partial file,
// where the patch point legitimately isn't present yet. If the content changes
// at any point during the window, Claude Code is still writing; if it never
// changes, the file is settled (a genuine, stable patch target). Returns the
// latest source plus whether any change was observed.
async function readTargetUntilStable(initialSource) {
  const delays = [50, 150, 400, 1000];
  let latest = initialSource;
  let changed = false;
  for (let attempt = 0; attempt < delays.length; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    const { source } = readTarget();
    if (source !== latest) {
      changed = true;
      latest = source;
    }
  }
  return { source: latest, changed };
}

// Windows AV scanners and the extension host briefly hold the target file open
// after activation, surfacing as EBUSY/EPERM on writeFileSync. Retry with backoff.
async function retryOnTransientLock(operation) {
  const delays = [50, 150, 400, 1000];
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try {
      return operation();
    } catch (error) {
      const code = error && error.code;
      if ((code !== "EBUSY" && code !== "EPERM") || attempt === delays.length) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

// Claude Code updates install into a new versioned directory and remove the old
// one, but the extension host keeps reporting the stale extensionPath until it
// restarts (seen on remote hosts as ENOENT reading extension.js —
// CLAUDE-EXTENSION-8). The target being gone mid-update is the same transient
// condition as it being empty or half-written: skip quietly and let the host
// restart re-trigger the patch against the new install.
async function applyPatch() {
  try {
    return await applyPatchToTarget();
  } catch (error) {
    if (error && error.code === "ENOENT") {
      return { filePath: undefined, changed: false, changes: [], skipped: "target-missing" };
    }
    throw error;
  }
}

async function applyPatchToTarget() {
  let { filePath, source } = await readTargetWithRetry();

  // An empty target means Claude Code is mid-install/update. Its activation will
  // rewrite extension.js and re-trigger ours, so skip quietly instead of raising
  // a spurious "patch point missing" error.
  if (source.length === 0) {
    return { filePath, changed: false, changes: [], skipped: "empty-target" };
  }

  let status = analyze(source);

  // A non-empty file whose env needle is absent may be a partial write captured
  // while Claude Code rewrites extension.js during an update — the empty-file
  // guard above only catches a fully-truncated read. Observe the file across a
  // window before deciding: if it changed it was still being written, so re-check
  // the settled content (it may now be patchable) and otherwise skip and let our
  // hooks re-run; if it never changed it's a settled file, and a settled file
  // that still lacks the needle is a genuine upstream regression worth reporting.
  if (!status.envPatched && !status.envPatchable) {
    const settled = await readTargetUntilStable(source);
    if (settled.changed) {
      source = settled.source;
      if (source.length === 0) {
        return { filePath, changed: false, changes: [], skipped: "empty-target" };
      }
      status = analyze(source);
      if (!status.envPatched && !status.envPatchable) {
        return { filePath, changed: false, changes: [], skipped: "target-unstable" };
      }
    }
  }

  let next = source;
  const changes = [];

  if (!status.envPatched) {
    if (!status.envPatchable) {
      throw createAnalyticsError(
        "Could not find the claudeCode.environmentVariables launch-env patch point.",
        getPatchDiagnostics(filePath, source, status)
      );
    }
    next = patchEnv(next);
    changes.push("extension process CLAUDE_CONFIG_DIR propagation");
  }

  // Newer Claude Code builds route the IDE lock path through a CLAUDE_CONFIG_DIR-aware
  // helper, so the hardcoded needle is absent. Only patch when the unpatched form is
  // actually present; otherwise treat IDE-side handling as upstream-provided.
  if (!status.idePatched && status.idePatchable) {
    next = patchIdePath(next);
    changes.push("CLAUDE_CONFIG_DIR-aware IDE lock path");
  }

  if (changes.length === 0) {
    return { filePath, changed: false, changes };
  }

  const backupPath = `${filePath}${BACKUP_SUFFIX}`;
  if (!fs.existsSync(backupPath)) {
    await retryOnTransientLock(() => fs.copyFileSync(filePath, backupPath));
  }

  await retryOnTransientLock(() => fs.writeFileSync(filePath, next, "utf8"));
  return { filePath, changed: true, changes };
}

function verifyPatch() {
  const { filePath, source } = readTarget();
  const status = analyze(source);
  const ideOk = status.idePatched || !status.idePatchable;
  return { filePath, status, ok: status.envPatched && ideOk };
}

function restoreBackup() {
  const filePath = getExtensionJsPath();
  const backupPath = `${filePath}${BACKUP_SUFFIX}`;
  // No backup just means the patch was never applied to this build (e.g. the
  // patch point wasn't found) — an expected state, not an error to report.
  if (!fs.existsSync(backupPath)) {
    return { filePath, backupPath, restored: false };
  }
  fs.copyFileSync(backupPath, filePath);
  return { filePath, backupPath, restored: true };
}

async function promptReload(message) {
  const choice = await vscode.window.showInformationMessage(
    message,
    "Reload Window",
    "Later"
  );
  if (choice === "Reload Window") {
    await vscode.commands.executeCommand("workbench.action.reloadWindow");
  }
}

async function applyAndReport({ quiet = false } = {}) {
  const result = await applyPatch();
  if (result.changed) {
    await promptReload(
      `Claude Code Config Dir patch applied: ${result.changes.join(", ")}. Reload VS Code before using Claude Code.`
    );
  } else if (
    result.skipped === "empty-target" ||
    result.skipped === "target-unstable" ||
    result.skipped === "target-missing"
  ) {
    if (!quiet) {
      vscode.window.showWarningMessage(
        "Claude Code appears to be installing or updating. Run the patch again once it finishes."
      );
    }
  } else if (!quiet) {
    vscode.window.showInformationMessage("Claude Code Config Dir patch is already applied.");
  }
  return result;
}

async function verifyAndReport() {
  const result = verifyPatch();
  const detail = [
    `File: ${result.filePath}`,
    `environmentVariables propagation: ${result.status.envPatched ? "patched" : result.status.envPatchable ? "patchable" : "not found"}`,
    `IDE path: ${result.status.idePatched ? "patched" : result.status.idePatchable ? "patchable" : "handled upstream"}`,
  ].join("\n");

  if (result.ok) {
    vscode.window.showInformationMessage(`Claude Code Config Dir patch is applied.\n${detail}`);
  } else {
    vscode.window.showWarningMessage(`Claude Code Config Dir patch is not fully applied.\n${detail}`);
  }
}

async function restoreAndReport() {
  const result = restoreBackup();
  if (!result.restored) {
    vscode.window.showWarningMessage(
      `Nothing to restore: no backup exists at ${result.backupPath}. Claude Code's extension.js has not been patched by this extension.`
    );
    return;
  }
  await promptReload(`Restored Anthropic Claude Code extension.js from backup:\n${result.backupPath}`);
}

function withErrorAnalytics(source, task) {
  return async () => {
    try {
      return await task();
    } catch (error) {
      captureError(error, source);
      throw error;
    }
  };
}

function activate(context) {
  syncConfigDirEnv();
  initializeAnalytics(context);
  void reportInstallAnalytics(context);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("claudeCode.environmentVariables")) {
        syncConfigDirEnv();
        updateProfileStatusBar();
      }
      if (event.affectsConfiguration("claudeConfigDirPatcher.usage")) {
        updateProfileStatusBar();
        void refreshUsage();
      }
    })
  );

  const usageTimer = setInterval(() => void refreshUsage(), USAGE_REFRESH_MS);
  context.subscriptions.push({ dispose: () => clearInterval(usageTimer) });
  void refreshUsage();

  profileStatusBarItem = vscode.window.createStatusBarItem(
    "claudeConfigDirPatcher.profile",
    vscode.StatusBarAlignment.Right,
    100
  );
  profileStatusBarItem.name = "Claude Code Profile";
  profileStatusBarItem.command = "claudeConfigDirPatcher.switchProfile";
  updateProfileStatusBar();
  profileStatusBarItem.show();
  context.subscriptions.push(profileStatusBarItem);

  context.subscriptions.push(
    vscode.commands.registerCommand(
      "claudeConfigDirPatcher.apply",
      withErrorAnalytics("command.apply", () => applyAndReport())
    ),
    vscode.commands.registerCommand(
      "claudeConfigDirPatcher.verify",
      withErrorAnalytics("command.verify", verifyAndReport)
    ),
    vscode.commands.registerCommand(
      "claudeConfigDirPatcher.restore",
      withErrorAnalytics("command.restore", restoreAndReport)
    ),
    vscode.commands.registerCommand(
      "claudeConfigDirPatcher.switchProfile",
      withErrorAnalytics("command.switchProfile", switchProfile)
    )
  );

  const startup = getConfig().get("autoPatch", true)
    ? applyAndReport({ quiet: !getConfig().get("showStartupNotifications", false) }).catch((error) => {
        captureError(error, "startup.autoPatch");
        vscode.window.showWarningMessage(`Claude Code Config Dir auto-patch failed: ${error.message}`);
        return { changed: true };
      })
    : Promise.resolve({ changed: false });
  // Don't stack the review toast on top of a fresh "Reload Window" prompt.
  void startup.then((result) => (result.changed ? undefined : maybeAskForReview(context)));
}

async function deactivate() {
  await closeAnalytics();
}

module.exports = {
  activate,
  deactivate,
};
