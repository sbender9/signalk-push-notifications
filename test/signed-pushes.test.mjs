import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setImmediate, setTimeout } from "node:timers";
import createPlugin from "../dist/index.js";

test("sends alerts, widgets and controls through a channel without exposing credentials", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "signed-push-"));
  const configDir = path.join(dir, "plugin-config-data");
  const devicesFile = path.join(configDir, "push-notifications-devices.json");
  fs.mkdirSync(configDir);
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      ["a".repeat(43)]: {
        deviceId: "a".repeat(43),
        deviceName: "iPhone",
        channelId: "b".repeat(43),
        channelSecret: "c".repeat(43),
        registeredPaths: {
          "electrical.switches.test.state": {
            controls: [{ token: "control-id" }],
            widgets: [{ id: "widget" }],
          },
        },
      },
    }),
  );

  const server = new EventEmitter();
  server.listen = () => server;
  server.close = () => {};
  t.mock.method(net, "createServer", () => server);
  const fetch = t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    text: async () => '{"body":{"failed":[]}}',
  }));
  const logs = [];
  let onDelta;
  const app = {
    config: { configPath: dir },
    debug: (...args) => logs.push(args),
    error: (...args) => logs.push(args),
    getSelfPath: () => undefined,
    subscriptionmanager: {
      subscribe: (_command, _unsubscribes, _onError, callback) => {
        onDelta = callback;
      },
    },
  };
  const plugin = createPlugin(app);
  plugin.start({ secureApiGatewayUrl: "https://example.com" });
  t.after(() => {
    plugin.stop();
    fs.unlinkSync(devicesFile);
    fs.rmdirSync(configDir);
    fs.rmdirSync(dir);
  });

  onDelta({
    updates: [
      {
        values: [
          {
            path: "notifications.test",
            value: { message: "Test", state: "warn", method: ["sound"] },
          },
        ],
      },
    ],
  });
  const switchDelta = (value) => ({
    updates: [{ values: [{ path: "electrical.switches.test.state", value }] }],
  });
  onDelta(switchDelta(false));
  onDelta(switchDelta(true));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fetch.mock.callCount(), 3);
  const requests = fetch.mock.calls.map(({ arguments: args }) => ({
    route: args[0].pathname,
    body: JSON.parse(args[1].body),
  }));
  assert.ok(requests.every(({ route }) => route === "/sendAlertPush"));
  const alert = requests.find(({ body }) => body.kind === "alert").body;
  assert.equal(alert.channelId, "b".repeat(43));
  assert.equal(alert.channelSecret, "c".repeat(43));
  assert.equal(alert.deviceToken, undefined);
  const background = requests.find(
    ({ body }) => body.kind === "background",
  ).body;
  assert.equal(background.channelId, "b".repeat(43));
  const control = requests.find(({ body }) => body.kind === "controls").body;
  assert.deepEqual(control.tokenIds, ["control-id"]);
  assert.equal(control.channelSecret, "c".repeat(43));
  for (const kind of ["alert", "background", "controls"]) {
    assert.ok(
      logs.some(
        ([message]) =>
          message === `Push ${kind} for iPhone: sending (channel gateway)`,
      ),
    );
    assert.ok(
      logs.some(
        ([message]) =>
          message ===
          `Push ${kind} for iPhone: gateway accepted (channel gateway)`,
      ),
    );
  }
  fetch.mock.mockImplementation(async () => ({
    ok: false,
    status: 429,
    text: async () => '{"error":"Channel rate limit exceeded"}',
  }));
  onDelta({
    updates: [
      {
        values: [
          {
            path: "notifications.rateLimit",
            value: { message: "Test", state: "warn", method: ["sound"] },
          },
        ],
      },
    ],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    logs.some(
      ([message]) =>
        message ===
        "Push rate limit reached for iPhone; the notification was not delivered.",
    ),
  );
  fetch.mock.mockImplementation(async () => ({
    ok: false,
    status: 410,
    text: async () => '{"error":"APNs rejected the device token"}',
  }));
  onDelta({
    updates: [
      {
        values: [
          {
            path: "notifications.invalidToken",
            value: { message: "Test", state: "warn", method: ["sound"] },
          },
        ],
      },
    ],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(
    logs.some(
      ([message]) =>
        message ===
        "APNs rejected the device token for iPhone; reopen WilhelmSK to refresh its registration.",
    ),
  );
  assert.doesNotMatch(JSON.stringify(logs), new RegExp("c".repeat(43)));
  assert.doesNotMatch(JSON.stringify(logs), /control-id|bbbbbbbbbbbbbbbbbbbb/);
});

test("removes control IDs the relay reports as invalid", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "channel-controls-"));
  const configDir = path.join(dir, "plugin-config-data");
  const devicesFile = path.join(configDir, "push-notifications-devices.json");
  const deviceId = "a".repeat(43);
  fs.mkdirSync(configDir);
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      [deviceId]: {
        deviceId,
        deviceName: "iPhone",
        channelId: "b".repeat(43),
        channelSecret: "c".repeat(43),
        registeredPaths: {
          "electrical.switches.test.state": {
            controls: [{ token: "bad-id" }, { token: "good-id" }],
          },
        },
      },
    }),
  );
  const server = new EventEmitter();
  server.listen = () => server;
  server.close = () => {};
  t.mock.method(net, "createServer", () => server);
  t.mock.method(globalThis, "fetch", async () => ({
    ok: false,
    status: 502,
    text: async () => JSON.stringify({ invalidTokenIds: ["bad-id"] }),
  }));
  let onDelta;
  const plugin = createPlugin({
    config: { configPath: dir },
    debug: () => {},
    error: () => {},
    subscriptionmanager: {
      subscribe: (_c, _u, _e, cb) => {
        onDelta = cb;
      },
    },
  });
  plugin.start({});
  t.after(() => {
    plugin.stop();
    fs.unlinkSync(devicesFile);
    fs.rmdirSync(configDir);
    fs.rmdirSync(dir);
  });
  let resolveSave;
  const saved = new Promise((resolve) => {
    resolveSave = resolve;
  });
  const open = fs.promises.open.bind(fs.promises);
  t.mock.method(fs.promises, "open", async (...args) => {
    const file = await open(...args);
    const close = file.close.bind(file);
    file.close = async () => {
      await close();
      resolveSave();
    };
    return file;
  });
  for (const value of [false, true]) {
    onDelta({
      updates: [
        { values: [{ path: "electrical.switches.test.state", value }] },
      ],
    });
  }
  await Promise.race([
    saved,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("Device save timed out")), 1000),
    ),
  ]);
  const devices = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
  assert.deepEqual(
    devices[deviceId].registeredPaths["electrical.switches.test.state"]
      .controls,
    [{ token: "good-id" }],
  );
});

test("sends unmigrated 2.7.1 registrations to the separate legacy gateway", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-push-"));
  const configDir = path.join(dir, "plugin-config-data");
  const devicesFile = path.join(configDir, "push-notifications-devices.json");
  const token = "ab".repeat(32);
  fs.mkdirSync(configDir);
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      [token]: {
        deviceToken: token,
        deviceName: "iPhone",
        production: true,
        registeredPaths: {
          "electrical.switches.test.state": {
            controls: [{ token: "legacy-control" }],
            widgets: [{ kind: "widget" }],
          },
        },
      },
    }),
  );
  const server = new EventEmitter();
  server.listen = () => server;
  server.close = () => {};
  t.mock.method(net, "createServer", () => server);
  const fetch = t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    text: async () => "{}",
  }));
  let onDelta;
  const logs = [];
  const plugin = createPlugin({
    config: { configPath: dir },
    debug: (...args) => logs.push(args),
    error: () => {},
    getSelfPath: () => undefined,
    subscriptionmanager: {
      subscribe: (_c, _u, _e, cb) => {
        onDelta = cb;
      },
    },
  });
  plugin.start({
    apiGatewayUrl: "https://legacy.example.com/prod",
    secureApiGatewayUrl: "https://channels.example.com/push",
  });
  t.after(() => {
    plugin.stop();
    fs.unlinkSync(devicesFile);
    fs.rmdirSync(configDir);
    fs.rmdirSync(dir);
  });
  onDelta({
    updates: [
      {
        values: [
          {
            path: "notifications.test",
            value: { message: "Test", state: "warn", method: ["sound"] },
          },
        ],
      },
    ],
  });
  for (const value of [false, true]) {
    onDelta({
      updates: [
        { values: [{ path: "electrical.switches.test.state", value }] },
      ],
    });
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fetch.mock.callCount(), 3);
  const requests = fetch.mock.calls.map(({ arguments: args }) => ({
    url: args[0],
    body: JSON.parse(args[1].body),
  }));
  assert.ok(
    requests.every(({ url }) => url.origin === "https://legacy.example.com"),
  );
  const alert = requests.find(({ body }) => body.type === "alert");
  assert.deepEqual(alert.body.tokens, [{ token, production: true }]);
  const control = requests.find(({ url }) =>
    url.pathname.endsWith("/sendControlUpdate"),
  );
  assert.deepEqual(control.body, {
    production: true,
    tokens: ["legacy-control"],
  });
  for (const kind of ["alert", "background", "controls"]) {
    assert.ok(
      logs.some(
        ([message]) =>
          message === `Push ${kind} for iPhone: sending (legacy gateway)`,
      ),
    );
    assert.ok(
      logs.some(
        ([message]) =>
          message ===
          `Push ${kind} for iPhone: gateway accepted (legacy gateway)`,
      ),
    );
  }
  assert.doesNotMatch(
    JSON.stringify(logs),
    new RegExp(`${token}|legacy-control`),
  );

  const deviceId = "a".repeat(43);
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      [deviceId]: {
        deviceId,
        deviceName: "iPhone",
        channelId: "b".repeat(43),
        channelSecret: "c".repeat(43),
        legacyControlTokens: true,
        legacyProduction: true,
        registeredPaths: {
          "electrical.switches.test.state": {
            controls: [{ token: "legacy-control" }],
            widgets: [{ kind: "widget" }],
          },
        },
      },
    }),
  );
  onDelta({
    updates: [
      { values: [{ path: "electrical.switches.test.state", value: false }] },
    ],
  });
  await new Promise((resolve) => setImmediate(resolve));
  const migrated = fetch.mock.calls.slice(3).map(({ arguments: args }) => ({
    url: args[0],
    body: JSON.parse(args[1].body),
  }));
  assert.equal(migrated.length, 2);
  assert.equal(
    migrated.find(({ body }) => body.kind === "background").url.origin,
    "https://channels.example.com",
  );
  assert.equal(
    migrated.find(({ url }) => url.pathname.endsWith("/sendControlUpdate")).url
      .origin,
    "https://legacy.example.com",
  );
});
