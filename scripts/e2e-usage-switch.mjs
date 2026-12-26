#!/usr/bin/env node
// End-to-end check for usage-limit switching in a real, isolated VS Code.
//
// Fakes three Claude profiles under a throwaway HOME, serves their usage from a
// local mock (the extension's CLAUDE_PROFILES_E2E_USAGE_URL hook), installs the
// packaged .vsix into a throwaway VS Code (own user-data and extensions dirs),
// and launches it. The active "default" profile is over the limit.
//
//   node scripts/e2e-usage-switch.mjs           auto-switch: asserts the profile
//                                               switched to "spare", exits 0/1
//   node scripts/e2e-usage-switch.mjs --suggest leaves VS Code open showing the
//                                               switch suggestion; Ctrl+C to stop
//
// Run `npm run package` first. Your real VS Code, settings and logins are untouched.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const suggest = process.argv.includes("--suggest");
const repo = path.dirname(path.dirname(new URL(import.meta.url).pathname));
const { version } = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
const vsix = path.join(repo, `claude-code-config-dir-patcher-${version}.vsix`);
const code =
  process.env.VSCODE_CLI ||
  (process.platform === "darwin"
    ? "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"
    : "code");
if (!fs.existsSync(vsix)) {
  console.error(`Missing ${vsix}: run npm run package first.`);
  process.exit(2);
}

// token -> 5-hour utilization. default is over the 90% threshold; spare has the most room.
const usage = { default: 95, work: 40, spare: 10 };
const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccp-e2e-"));
const home = path.join(root, "home");
const userData = path.join(root, "user-data");
const extensions = path.join(root, "extensions");
for (const [name, dir] of [["default", ".claude"], ["work", ".claude-work"], ["spare", ".claude-spare"]]) {
  fs.mkdirSync(path.join(home, dir), { recursive: true });
  fs.writeFileSync(
    path.join(home, dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: name, subscriptionType: "max" } })
  );
}
// Electron looks for the login keychain under HOME; without it macOS shows a
// modal "Keychain Not Found" prompt and stalls VS Code's network layer.
if (process.platform === "darwin") {
  fs.mkdirSync(path.join(home, "Library"), { recursive: true });
  fs.symlinkSync(path.join(os.homedir(), "Library", "Keychains"), path.join(home, "Library", "Keychains"));
}
fs.mkdirSync(path.join(userData, "User"), { recursive: true });
const settingsFile = path.join(userData, "User", "settings.json");
fs.writeFileSync(
  settingsFile,
  JSON.stringify(
    {
      "claudeConfigDirPatcher.usage.enabled": true,
      "claudeConfigDirPatcher.usage.autoSwitch": !suggest,
      "claudeConfigDirPatcher.autoPatch": false,
      "claudeConfigDirPatcher.analytics.enabled": false,
      "telemetry.telemetryLevel": "off",
      "workbench.startupEditor": "none",
      "security.workspace.trust.enabled": false,
    },
    null,
    2
  )
);

const resetsAt = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
const server = http.createServer((req, res) => {
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  if (process.env.E2E_VERBOSE) {
    console.log(`mock: usage request for "${token}"`);
  }
  if (!(token in usage)) {
    res.writeHead(401).end();
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      five_hour: { utilization: usage[token], resets_at: resetsAt },
      seven_day: { utilization: 5, resets_at: resetsAt },
    })
  );
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const usageUrl = `http://127.0.0.1:${server.address().port}/api/oauth/usage`;

const env = { ...process.env, HOME: home, CLAUDE_PROFILES_E2E_USAGE_URL: usageUrl };
delete env.CLAUDE_CONFIG_DIR;
const dirs = ["--user-data-dir", userData, "--extensions-dir", extensions];
execFileSync(code, [...dirs, "--install-extension", vsix, "--force"], { env, stdio: ["ignore", "ignore", "inherit"] });
const app = spawn(code, [...dirs, "--new-window", "--wait", home], { env, stdio: "ignore" });

const cleanup = () => {
  app.kill();
  // The CLI only launches the app: kill the isolated instance's processes,
  // found by their unique user-data dir.
  const pids = execFileSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .filter((line) => line.includes(userData) && line.includes("Visual Studio Code.app/Contents/"))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (_error) {
      // Already gone.
    }
  }
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
};
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});

if (suggest) {
  console.log(`VS Code is open with "default" at ${usage.default}%: expect a suggestion to switch to "spare". Ctrl+C to stop.`);
} else {
  const expected = path.join(home, ".claude-spare");
  const deadline = Date.now() + 90_000;
  let active;
  while (Date.now() < deadline) {
    try {
      const vars = JSON.parse(fs.readFileSync(settingsFile, "utf8"))["claudeCode.environmentVariables"] || [];
      active = (vars.find((v) => v.name === "CLAUDE_CONFIG_DIR") || {}).value;
    } catch (_error) {
      // VS Code may be mid-write.
    }
    if (active === expected) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  cleanup();
  if (active === expected) {
    console.log('OK: auto-switched from "default" to "spare".');
    process.exit(0);
  }
  console.error(`FAIL: expected CLAUDE_CONFIG_DIR=${expected}, got ${active || "(unset)"}.`);
  process.exit(1);
}
