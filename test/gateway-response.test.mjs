import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers";
import {
  GatewayHttpError,
  invokeGateway,
  parseResponseBody,
} from "../dist/gateway.js";
import createPlugin from "../dist/index.js";

const deviceId = "a".repeat(43);
const channelId = "b".repeat(43);
const channelSecret = "c".repeat(43);

test("parses JSON response bodies and includes HTTP error status and body", async (t) => {
  assert.deepEqual(parseResponseBody('{"failed":[]}'), { failed: [] });
  assert.equal(parseResponseBody("not json"), undefined);
  t.mock.method(globalThis, "fetch", async () => ({
    ok: false,
    status: 403,
    text: async () => '{"error":"invalid channel"}',
  }));
  await assert.rejects(
    invokeGateway("https://example.com", "sendAlertPush", {}),
    (error) =>
      error instanceof GatewayHttpError &&
      error.status === 403 &&
      error.body === '{"error":"invalid channel"}',
  );
});

function startPlugin(t, respond) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "channel-response-"));
  const configDir = path.join(dir, "plugin-config-data");
  const devicesFile = path.join(configDir, "push-notifications-devices.json");
  const device = {
    deviceId,
    deviceName: "Test iPhone",
    channelId,
    channelSecret,
  };
  fs.mkdirSync(configDir);
  fs.writeFileSync(devicesFile, JSON.stringify({ [deviceId]: device }));
  const server = new EventEmitter();
  server.listen = () => server;
  server.close = () => {};
  t.mock.method(net, "createServer", () => server);
  t.mock.method(globalThis, "fetch", async () => respond());
  const errors = [];
  const routes = {};
  let onDelta;
  const plugin = createPlugin({
    config: { configPath: dir },
    debug: () => {},
    error: (...args) => errors.push(args.join(" ")),
    getSelfPath: () => undefined,
    subscriptionmanager: {
      subscribe: (_c, _u, _e, cb) => {
        onDelta = cb;
      },
    },
  });
  plugin.start({});
  plugin.signalKApiRoutes({
    post: (route, handler) => {
      routes[route] = handler;
    },
  });
  t.after(() => {
    plugin.stop();
    fs.unlinkSync(devicesFile);
    fs.rmdirSync(configDir);
    fs.rmdirSync(dir);
  });
  return {
    errors,
    async notify(state) {
      onDelta({
        updates: [
          {
            values: [
              {
                path: "notifications.test",
                value: { message: "Test", state, method: ["sound"] },
              },
            ],
          },
        ],
      });
      await new Promise((resolve) => setImmediate(resolve));
    },
    async register() {
      await new Promise((resolve) =>
        routes["/wsk/push/registerDevice"](
          { body: device },
          { status: () => {}, send: resolve },
        ),
      );
    },
    status(body) {
      const result = { status: 200 };
      routes["/wsk/push/deviceEnabled"](
        { body },
        {
          status: (code) => {
            result.status = code;
          },
          send: (text) => {
            result.text = text;
          },
          json: (json) => {
            result.json = json;
          },
        },
      );
      return result;
    },
  };
}

test("reports revoked channels once until registration and never logs the secret", async (t) => {
  const plugin = startPlugin(t, () => ({
    ok: false,
    status: 403,
    text: async () => '{"error":"Invalid credentials"}',
  }));
  await plugin.notify("warn");
  await plugin.notify("alarm");
  assert.equal(plugin.errors.length, 1);
  assert.match(plugin.errors[0], /Test iPhone.*rejected/);
  assert.doesNotMatch(plugin.errors[0], new RegExp(channelSecret));
  await plugin.register();
  await plugin.notify("warn");
  assert.equal(plugin.errors.length, 2);
});

test("reports relay failures and returns channel status without the secret", async (t) => {
  const plugin = startPlugin(t, () => ({
    ok: false,
    status: 502,
    text: async () => '{"error":"APNs failed"}',
  }));
  await plugin.notify("warn");
  assert.ok(plugin.errors.some((error) => /sendAlertPush.*502/.test(error)));
  assert.deepEqual(plugin.status({ deviceId }), {
    status: 200,
    json: {
      registered: true,
      supportsChannels: true,
      legacy: false,
      channelId,
      channelSecretSha256: createHash("sha256")
        .update(channelSecret)
        .digest("hex"),
    },
  });
  assert.deepEqual(plugin.status({ deviceId: "unknown" }), {
    status: 404,
    text: "Not registered",
  });
  assert.equal(plugin.status({}).status, 400);
});
