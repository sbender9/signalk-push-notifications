import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import createPlugin from "../dist/index.js";

test("registers channels securely and preserves existing path registrations", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "push-registration-"));
  const configDir = path.join(dir, "plugin-config-data");
  const devicesFile = path.join(configDir, "push-notifications-devices.json");
  fs.mkdirSync(configDir);
  const directoryMode = fs.statSync(configDir).mode;
  t.after(() => {
    if (fs.existsSync(devicesFile)) fs.unlinkSync(devicesFile);
    fs.rmdirSync(configDir);
    fs.rmdirSync(dir);
  });

  const logs = [];
  const app = {
    config: { configPath: dir },
    debug: (...args) => logs.push(args),
    error: (...args) => logs.push(args),
  };
  const routes = new Map();
  createPlugin(app).signalKApiRoutes({
    post: (route, handler) => routes.set(route, handler),
  });
  const register = routes.get("/wsk/push/registerDevice");
  const send = (body) =>
    new Promise((resolve) => {
      const response = {
        statusCode: 200,
        status(code) {
          this.statusCode = code;
          return this;
        },
        send(message) {
          resolve({ status: this.statusCode, message });
        },
      };
      register({ body }, response);
    });
  const device = {
    deviceId: "a".repeat(43),
    channelId: "b".repeat(43),
    channelSecret: "c".repeat(43),
    deviceName: "iPhone",
  };

  assert.equal((await send(device)).status, 200);
  assert.equal(fs.statSync(devicesFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(configDir).mode, directoryMode);
  assert.deepEqual(JSON.parse(fs.readFileSync(devicesFile)), {
    [device.deviceId]: device,
  });

  const withPaths = {
    ...device,
    registeredPaths: { "test.path": { widgets: [] } },
  };
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({ [device.deviceId]: withPaths }),
  );
  fs.chmodSync(devicesFile, 0o644);
  const updatedDevice = { ...device, channelId: "d".repeat(43) };
  assert.equal((await send(updatedDevice)).status, 200);
  assert.equal(fs.statSync(devicesFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(devicesFile)), {
    [device.deviceId]: {
      ...updatedDevice,
      registeredPaths: withPaths.registeredPaths,
    },
  });

  for (const channelSecret of ["", null, 123]) {
    assert.equal((await send({ ...device, channelSecret })).status, 400);
  }
  assert.equal(
    (await send({ channelSecret: "secret-invalid-request" })).status,
    400,
  );
  assert.doesNotMatch(JSON.stringify(logs), /secret-invalid-request/);
  assert.deepEqual(JSON.parse(fs.readFileSync(devicesFile)), {
    [device.deviceId]: {
      ...updatedDevice,
      registeredPaths: withPaths.registeredPaths,
    },
  });

  const replacement = { ...device, deviceId: "e".repeat(43) };
  const previousPaths = {
    "test.path": {
      controls: [{ token: "old-control-id" }],
      widgets: [{ kind: "widget" }],
    },
  };
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      [device.deviceId]: { ...updatedDevice, registeredPaths: previousPaths },
    }),
  );
  assert.equal(
    (await send({ ...updatedDevice, channelId: "f".repeat(43) })).status,
    200,
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(devicesFile))[device.deviceId].registeredPaths,
    { "test.path": { controls: [], widgets: [{ kind: "widget" }] } },
  );
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      [device.deviceId]: { ...updatedDevice, registeredPaths: previousPaths },
    }),
  );
  assert.equal(
    (await send({ ...replacement, previousDeviceId: "invalid" })).status,
    400,
  );
  const recovery = { ...replacement, previousDeviceId: device.deviceId };
  const recoveryResult = await send(recovery);
  assert.equal(recoveryResult.status, 200);
  assert.deepEqual(recoveryResult.message, { previousDeviceIdHandled: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(devicesFile)), {
    [replacement.deviceId]: {
      ...replacement,
      registeredPaths: {
        "test.path": { controls: [], widgets: [{ kind: "widget" }] },
      },
    },
  });
  assert.equal((await send(recovery)).status, 200);
  assert.equal(
    JSON.parse(fs.readFileSync(devicesFile))[replacement.deviceId]
      .registeredPaths["test.path"].widgets[0].kind,
    "widget",
  );
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      [device.deviceId]: {
        ...updatedDevice,
        registeredPaths: previousPaths,
        legacyControlTokens: true,
        legacyProduction: true,
      },
    }),
  );
  assert.equal((await send(recovery)).status, 200);
  const recoveredLegacy = JSON.parse(fs.readFileSync(devicesFile))[
    replacement.deviceId
  ];
  assert.deepEqual(recoveredLegacy.registeredPaths, previousPaths);
  assert.equal(recoveredLegacy.legacyControlTokens, true);
  assert.equal(recoveredLegacy.legacyProduction, true);

  fs.writeFileSync(devicesFile, '{"signedToken":"secret-from-broken-file"');
  assert.equal((await send(device)).status, 200);
  assert.doesNotMatch(JSON.stringify(logs), /secret-from-broken-file/);

  const contents = fs.readFileSync(devicesFile, "utf8");
  const chmod = t.mock.method(fs, "fchmodSync", () => {
    throw new Error("permission denied");
  });
  assert.throws(() => register({ body: device }, {}), /permission denied/);
  chmod.mock.restore();
  assert.equal(fs.readFileSync(devicesFile, "utf8"), contents);
  assert.match(JSON.stringify(logs), /Could not restrict permissions/);

  const originalChmod = fs.fchmodSync;
  let chmodCalls = 0;
  const open = t.mock.method(fs, "fchmodSync", (fd, mode) => {
    if (++chmodCalls === 2) throw new Error("cannot secure file");
    originalChmod(fd, mode);
  });
  const result = await send(device);
  open.mock.restore();
  assert.equal(result.status, 500);
  assert.equal(fs.readFileSync(devicesFile, "utf8"), contents);
  assert.match(JSON.stringify(logs), /cannot secure file/);
});

test("restricts an existing device file on startup", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "push-startup-"));
  const configDir = path.join(dir, "plugin-config-data");
  const devicesFile = path.join(configDir, "push-notifications-devices.json");
  fs.mkdirSync(configDir);
  fs.writeFileSync(devicesFile, "{}");
  fs.chmodSync(devicesFile, 0o644);
  const directoryMode = fs.statSync(configDir).mode;
  const server = new EventEmitter();
  server.listen = () => server;
  server.close = () => {};
  t.mock.method(net, "createServer", () => server);
  const plugin = createPlugin({
    config: { configPath: dir },
    debug: () => {},
    error: () => {},
    subscriptionmanager: { subscribe: () => {} },
  });
  t.after(() => {
    plugin.stop();
    fs.unlinkSync(devicesFile);
    fs.rmdirSync(configDir);
    fs.rmdirSync(dir);
  });

  plugin.start({});
  assert.equal(fs.statSync(devicesFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(configDir).mode, directoryMode);
});

test("migrates a 2.7.1 device and replaces old controls when the widget registers", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "push-migration-"));
  const configDir = path.join(dir, "plugin-config-data");
  const devicesFile = path.join(configDir, "push-notifications-devices.json");
  const token = "ab".repeat(32);
  const deviceId = "a".repeat(43);
  fs.mkdirSync(configDir);
  fs.writeFileSync(
    devicesFile,
    JSON.stringify({
      [token]: {
        deviceToken: token,
        deviceName: "iPhone",
        production: true,
        registeredPaths: {
          "electrical.switch.state": {
            controls: [{ token: "raw-control-token" }],
            widgets: [{ kind: "widget" }],
          },
        },
      },
    }),
  );
  t.after(() => {
    fs.unlinkSync(devicesFile);
    fs.rmdirSync(configDir);
    fs.rmdirSync(dir);
  });
  const routes = new Map();
  createPlugin({
    config: { configPath: dir },
    debug: () => {},
    error: () => {},
    subscriptionmanager: { subscribe: () => {} },
  }).signalKApiRoutes({ post: (route, handler) => routes.set(route, handler) });
  const invoke = (route, body) =>
    new Promise((resolve) => {
      const response = {
        statusCode: 200,
        status(code) {
          this.statusCode = code;
          return this;
        },
        send(message) {
          resolve({ status: this.statusCode, message });
        },
        json(value) {
          resolve({ status: this.statusCode, json: value });
        },
      };
      routes.get(route)({ body }, response);
    });
  const status = await invoke("/wsk/push/deviceEnabled", {
    deviceToken: token,
  });
  assert.equal(status.json.legacy, true);
  assert.equal(status.json.supportsChannels, true);
  assert.equal(
    (
      await invoke("/wsk/push/registerDevice", {
        deviceToken: token,
        deviceName: "iPhone",
        production: true,
      })
    ).status,
    200,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(devicesFile, "utf8"))[token].registeredPaths[
      "electrical.switch.state"
    ].controls[0].token,
    "raw-control-token",
  );
  const result = await invoke("/wsk/push/registerDevice", {
    deviceId,
    deviceName: "iPhone",
    channelId: "b".repeat(43),
    channelSecret: "c".repeat(43),
    legacyDeviceToken: token,
  });
  assert.equal(result.status, 200);
  const devices = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
  assert.equal(devices[token], undefined);
  assert.deepEqual(
    devices[deviceId].registeredPaths["electrical.switch.state"],
    {
      controls: [{ token: "raw-control-token" }],
      widgets: [{ kind: "widget" }],
    },
  );
  assert.equal(devices[deviceId].legacyControlTokens, true);
  const fingerprint = (value) =>
    createHash("sha256").update(value).digest("hex");
  const channelStatus = await invoke("/wsk/push/deviceEnabled", {
    deviceId,
    legacyTokenSha256: fingerprint(token),
  });
  assert.equal(channelStatus.json.legacyTokenRegistered, false);
  assert.doesNotMatch(JSON.stringify(channelStatus), new RegExp(token));
  assert.equal(
    (
      await invoke("/wsk/push/deviceEnabled", {
        deviceId,
        legacyTokenSha256: "invalid",
      })
    ).status,
    400,
  );
  const paths = {
    "electrical.switch.state": {
      controls: [{ token: "new-control-id" }],
      widgets: [{ kind: "widget" }],
    },
  };
  assert.equal(
    (await invoke("/wsk/push/registerNotificationPaths", { deviceId, paths }))
      .status,
    200,
  );
  const updated = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
  assert.deepEqual(updated[deviceId].registeredPaths, paths);
  assert.equal(updated[deviceId].legacyControlTokens, undefined);
  assert.doesNotMatch(JSON.stringify(updated), /raw-control-token/);

  const secondLegacyToken = "cd".repeat(32);
  updated[secondLegacyToken] = {
    deviceToken: secondLegacyToken,
    deviceName: "iPhone",
    production: true,
    registeredPaths: {
      "old.path": { controls: [{ token: "old-control-token" }] },
    },
  };
  fs.writeFileSync(devicesFile, JSON.stringify(updated));
  const coexistStatus = await invoke("/wsk/push/deviceEnabled", {
    deviceId,
    legacyTokenSha256: fingerprint(secondLegacyToken),
  });
  assert.equal(coexistStatus.json.legacyTokenRegistered, true);
  assert.equal(
    (
      await invoke("/wsk/push/registerDevice", {
        deviceId,
        deviceName: "iPhone",
        channelId: "b".repeat(43),
        channelSecret: "c".repeat(43),
        legacyDeviceToken: secondLegacyToken,
      })
    ).status,
    200,
  );
  const migratedExisting = JSON.parse(fs.readFileSync(devicesFile, "utf8"));
  assert.equal(migratedExisting[secondLegacyToken], undefined);
  assert.deepEqual(migratedExisting[deviceId].registeredPaths, paths);
  assert.equal(migratedExisting[deviceId].legacyControlTokens, undefined);
  assert.equal(migratedExisting[deviceId].legacyProduction, undefined);
});
