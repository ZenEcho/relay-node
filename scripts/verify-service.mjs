import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { resolve, join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
if (process.env.GITHUB_ACTIONS !== "true")
  throw Error(
    "Service verification only runs on disposable GitHub Actions runners",
  );
const exec = promisify(execFile),
  instance = "ci-" + process.pid;
const stage = resolve("release/stage");
const sdkUnit = `relay-node-sdk-${instance}`;
const sdkDirectory = "/usr/local/lib/relay-node";
const sdkHelper = join(sdkDirectory, "sdk-environment.sh");
let control = { revision: 0, desiredState: "running" },
  last,
  installed = false;
let sdkFixtureDirectory;
let sdkDirectoryCreated = false;
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw || "{}");
  res.setHeader("content-type", "application/json");
  if (req.headers.authorization !== "Bearer relaynode.ci.node.service-token") {
    res.statusCode = 401;
    res.end('{"message":"unauthorized"}');
    return;
  }
  if (req.url === "/api/worker/heartbeat") {
    last = body;
    res.end(JSON.stringify({ control, blockers: [], protocolVersion: 1 }));
  } else if (req.url === "/api/worker/poll") res.end("null");
  else if (req.url === "/api/worker/control") {
    control = {
      ...control,
      revision: control.revision + 1,
      desiredState: body.action === "pause" ? "paused" : "running",
    };
    res.end(JSON.stringify({ control, blockers: [], protocolVersion: 1 }));
  } else res.end('{"ok":true}');
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const env = {
  ...process.env,
  CONSOLE_URL: `http://127.0.0.1:${server.address().port}`,
  NODE_TOKEN: "relaynode.ci.node.service-token",
};
const cli = join(stage, "dist/apps/worker/src/cli.js"),
  node = join(stage, "runtime/bin/node");
async function invoke(args) {
  return process.platform === "linux"
    ? exec(
        "sudo",
        [
          "--preserve-env=CONSOLE_URL,NODE_TOKEN,RELAY_NODE_INSTANCE",
          node,
          cli,
          ...args,
        ],
        { env },
      )
    : exec(node, [cli, ...args], { env });
}
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await delay(200);
  }
  throw Error("Managed service readiness timed out");
}
try {
  if (process.platform === "linux") {
    sdkFixtureDirectory = await mkdtemp(join(tmpdir(), "relay-sdk-verify-"));
    const fixture = join(sdkFixtureDirectory, "sdk-environment.sh");
    await writeFile(
      fixture,
      '#!/bin/sh\n[ "$#" -eq 1 ] && [ "$1" = install ] && [ "$(id -u)" -eq 0 ]\n',
    );
    // Reject an existing directory so this test cannot overwrite an installed helper.
    await exec("sudo", ["mkdir", "-m", "0755", sdkDirectory]);
    sdkDirectoryCreated = true;
    await exec("sudo", ["install", "-o", "root", "-g", "root", "-m", "0755", fixture, sdkHelper]);
  }
  installed = true;
  const result = await invoke(["install", "--instance", instance]);
  console.log(result.stdout);
  await until(() => last?.transportReady === true);
  if (!['on_demand', 'unavailable'].includes(last?.paymentRuntime))
    throw Error('Managed service omitted the payment runtime capability');
  await invoke(["--instance", instance, "pause"]);
  await until(() => control.desiredState === "paused");
  await invoke(["--instance", instance, "resume"]);
  await until(() => control.desiredState === "running");
  if (process.platform === "linux") {
    const current = `/var/lib/relay-node/${instance}/current`;
    await exec(
      "sudo",
      [
        "-u",
        `relay-${instance}`,
        "--",
        join(current, "runtime/bin/node"),
        "--input-type=module",
        "--eval",
        `const { provisionSdkEnvironment } = await import(process.argv[1]);
await provisionSdkEnvironment(process.argv[2]);`,
        join(current, "dist/apps/worker/src/runtime/sdk-provisioning.js"),
        instance,
      ],
      { timeout: 15000 },
    );
    console.log("Verified SDK provisioning over the systemd socket as the node service user");
  }
  console.log(
    `Verified real ${process.platform === "linux" ? "systemd" : "launchd"} service, authentication, pause and resume`,
  );
} finally {
  if (installed) {
    if (process.platform === "linux") {
      await exec("sudo", [
        "systemctl",
        "disable",
        "--now",
        `relay-node-${instance}.service`,
      ]).catch(() => {});
      await exec("sudo", ["systemctl", "disable", "--now", `${sdkUnit}.socket`]).catch(() => {});
      await exec("sudo", [
        "rm",
        "-f",
        `/etc/systemd/system/relay-node-${instance}.service`,
        `/etc/systemd/system/${sdkUnit}.socket`,
        `/etc/systemd/system/${sdkUnit}@.service`,
      ]).catch(() => {});
      await exec("sudo", ["systemctl", "daemon-reload"]).catch(() => {});
      await exec("sudo", [
        "rm",
        "-rf",
        `/var/lib/relay-node/${instance}`,
      ]).catch(() => {});
      await exec("sudo", ["userdel", `relay-${instance}`]).catch(() => {});
    } else {
      await exec("launchctl", [
        "bootout",
        `gui/${process.getuid()}/com.relay.node.${instance}`,
      ]).catch(() => {});
      await rm(
        join(
          process.env.HOME,
          "Library/LaunchAgents",
          `com.relay.node.${instance}.plist`,
        ),
        { force: true },
      );
      await rm(
        join(
          process.env.HOME,
          "Library/Application Support/RelayNode",
          instance,
        ),
        { recursive: true, force: true },
      );
    }
  }
  if (sdkDirectoryCreated) {
    await exec("sudo", ["rm", "-f", sdkHelper]).catch(() => {});
    await exec("sudo", ["rmdir", sdkDirectory]).catch(() => {});
  }
  if (sdkFixtureDirectory) await rm(sdkFixtureDirectory, { recursive: true, force: true });
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
