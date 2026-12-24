import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import createPlugin from "../dist/index.js";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function setup(t, securityStrategy, options) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "push-admin-"));
  fs.mkdirSync(path.join(dir, "plugin-config-data"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = {
    config: { configPath: dir },
    debug: () => {},
    error: () => {},
    setPluginError: () => {},
    securityStrategy,
    subscriptionmanager: { subscribe: () => {} },
  };
  const plugin = createPlugin(app);
  plugin.id = "push-notifications";
  if (options) {
    const server = new EventEmitter();
    server.listen = () => server;
    server.close = () => {};
    t.mock.method(net, "createServer", () => server);
    plugin.start(options);
    t.after(() => plugin.stop());
  }
  const routes = new Map();
  plugin.signalKApiRoutes({
    post: (route, handler) => routes.set(route, handler),
  });

  const call = (route, body, principal) =>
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
        json(message) {
          resolve({ status: this.statusCode, message });
        },
      };
      routes.get(route)({ body, skPrincipal: principal }, response);
    });
  return { call, stop: () => plugin.stop(), dir };
}

const admin = { identifier: "admin", permissions: "admin" };
const user = { identifier: "user", permissions: "readwrite" };
const device = {
  deviceId: "a".repeat(43),
  channelId: "b".repeat(43),
  channelSecret: "c".repeat(43),
  deviceName: "iPhone",
};
const legacyToken = "d".repeat(64);

test("updates names only for existing registrations with matching credentials", async (t) => {
  const { call, dir } = setup(t, { isDummy: () => false });
  assert.equal((await call("/wsk/push/registerDevice", device)).status, 200);
  const legacy = {
    deviceToken: legacyToken,
    deviceName: "Old",
    production: true,
  };
  assert.equal((await call("/wsk/push/registerDevice", legacy)).status, 200);
  const request = { ...device, deviceName: "Cabin iPad" };
  assert.equal(
    (
      await call("/wsk/push/updateDeviceName", {
        ...request,
        channelSecret: "z".repeat(43),
      })
    ).status,
    403,
  );
  assert.equal(
    (await call("/wsk/push/updateDeviceName", { ...request, deviceName: "  " }))
      .status,
    400,
  );
  assert.equal(
    (
      await call("/wsk/push/updateDeviceName", {
        ...request,
        deviceName: "x".repeat(201),
      })
    ).status,
    400,
  );
  assert.equal((await call("/wsk/push/updateDeviceName", request)).status, 200);
  assert.equal(
    (
      await call("/wsk/push/updateDeviceName", {
        deviceToken: legacyToken,
        deviceName: "Legacy cabin",
      })
    ).status,
    200,
  );
  const records = JSON.parse(
    fs.readFileSync(
      path.join(dir, "plugin-config-data", "push-notifications-devices.json"),
    ),
  );
  assert.equal(records[device.deviceId].deviceName, "Cabin iPad");
  assert.equal(records[device.deviceId].channelSecret, device.channelSecret);
  assert.equal(records[legacyToken].deviceName, "Legacy cabin");
  assert.equal(
    (
      await call(
        "/wsk/push/removeDevice",
        { id: sha256(device.deviceId) },
        admin,
      )
    ).status,
    200,
  );
  assert.equal((await call("/wsk/push/updateDeviceName", request)).status, 404);
  assert.equal(
    (await call("/wsk/push/listDevices", {}, admin)).message.length,
    1,
  );
});

test("overlapping renames preserve path changes and cannot restore a removed device", async (t) => {
  const { call, dir } = setup(t, { isDummy: () => false });
  await call("/wsk/push/registerDevice", device);
  const paths = { "notifications.test": { policy: "instant" } };
  const [rename, registerPaths] = await Promise.all([
    call("/wsk/push/updateDeviceName", { ...device, deviceName: "Cabin" }),
    call("/wsk/push/registerNotificationPaths", {
      deviceId: device.deviceId,
      paths,
    }),
  ]);
  assert.equal(rename.status, 200);
  assert.equal(registerPaths.status, 200);
  const records = JSON.parse(
    fs.readFileSync(
      path.join(dir, "plugin-config-data", "push-notifications-devices.json"),
    ),
  );
  assert.equal(records[device.deviceId].deviceName, "Cabin");
  assert.deepEqual(records[device.deviceId].registeredPaths, paths);
  const [removal, lateRename] = await Promise.all([
    call("/wsk/push/removeDevice", { id: sha256(device.deviceId) }, admin),
    call("/wsk/push/updateDeviceName", { ...device, deviceName: "Bridge" }),
  ]);
  assert.equal(removal.status, 200);
  assert.equal(lateRename.status, 404);
  assert.deepEqual(
    (await call("/wsk/push/listDevices", {}, admin)).message,
    [],
  );
});

test("broadcasts are administrator-only and validate payloads before sending", async (t) => {
  const { call } = setup(t, { isDummy: () => false }, {});
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("unexpected push");
  });
  assert.equal(
    (await call("/wsk/push/broadcast", { title: "x", message: "y" }, user))
      .status,
    403,
  );
  assert.equal(
    (await call("/wsk/push/broadcastStatus", { id: "x" }, user)).status,
    403,
  );
  for (const body of [
    { title: "", message: "y" },
    { title: "x", message: " ".repeat(2) },
    { title: "x".repeat(101), message: "y" },
    { title: "x", message: "🚤".repeat(1000) },
    { title: "x", message: "\u0001".repeat(1000) },
  ]) {
    assert.equal((await call("/wsk/push/broadcast", body, admin)).status, 400);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("broadcasts each registered device and reports accepted, rejected and uncertain results", async (t) => {
  const { call } = setup(t, { isDummy: () => false }, {});
  const other = {
    ...device,
    deviceId: "e".repeat(43),
    channelId: "f".repeat(43),
  };
  const uncertain = {
    ...device,
    deviceId: "g".repeat(43),
    channelId: "h".repeat(43),
  };
  for (const entry of [
    device,
    other,
    uncertain,
    { deviceToken: legacyToken, deviceName: "Legacy", production: true },
  ]) {
    assert.equal((await call("/wsk/push/registerDevice", entry)).status, 200);
  }
  const fetch = t.mock.method(globalThis, "fetch", async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.channelId === other.channelId)
      return { ok: false, status: 403, text: async () => "{}" };
    if (body.channelId === uncertain.channelId)
      throw new Error("connection lost");
    if (body.tokens)
      return {
        ok: true,
        text: async () =>
          JSON.stringify({ production: { sent: [{}], failed: [] } }),
      };
    return { ok: true, text: async () => '{"sent":true}' };
  });
  const start = await call(
    "/wsk/push/broadcast",
    { title: "Notice", message: "Hello" },
    admin,
  );
  assert.equal(start.status, 202);
  let result;
  for (let i = 0; i < 10; i++) {
    result = await call(
      "/wsk/push/broadcastStatus",
      { id: start.message.id },
      admin,
    );
    if (result.message.status === "completed") break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(result.message.status, "completed");
  assert.deepEqual(
    [
      result.message.total,
      result.message.attempted,
      result.message.accepted,
      result.message.rejected,
      result.message.unknown,
    ],
    [4, 4, 2, 1, 1],
  );
  assert.equal(fetch.mock.callCount(), 4);
  for (const { arguments: args } of fetch.mock.calls) {
    const body = JSON.parse(args[1].body);
    assert.deepEqual(body.aps, {
      aps: { alert: { title: "Notice", body: "Hello" }, sound: "default" },
    });
  }
  assert.doesNotMatch(JSON.stringify(result.message), /Notice|Hello|cccccccc/);
});

test("only one broadcast runs at a time", async (t) => {
  const { call } = setup(t, { isDummy: () => false }, {});
  assert.equal((await call("/wsk/push/registerDevice", device)).status, 200);
  let release;
  t.mock.method(
    globalThis,
    "fetch",
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const first = await call(
    "/wsk/push/broadcast",
    { title: "Test", message: "Hello" },
    admin,
  );
  assert.equal(first.status, 202);
  assert.equal(
    (
      await call(
        "/wsk/push/broadcast",
        { title: "Again", message: "Hello" },
        admin,
      )
    ).status,
    409,
  );
  release({ ok: true, text: async () => '{"sent":true}' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(
    (await call("/wsk/push/broadcastStatus", { id: first.message.id }, admin))
      .message.status,
    "completed",
  );
});

test("stopping the plugin interrupts a broadcast without starting remaining deliveries", async (t) => {
  const { call, stop } = setup(t, { isDummy: () => false }, {});
  for (let i = 0; i < 12; i++) {
    const id = Buffer.alloc(32, i).toString("base64url");
    assert.equal(
      (await call("/wsk/push/registerDevice", { ...device, deviceId: id }))
        .status,
      200,
    );
  }
  const pending = [];
  t.mock.method(
    globalThis,
    "fetch",
    () => new Promise((resolve) => pending.push(resolve)),
  );
  const first = await call(
    "/wsk/push/broadcast",
    { title: "Test", message: "Hello" },
    admin,
  );
  assert.equal(pending.length, 10);
  stop();
  for (const resolve of pending)
    resolve({ ok: true, text: async () => '{"sent":true}' });
  await new Promise((resolve) => setImmediate(resolve));
  const status = (
    await call("/wsk/push/broadcastStatus", { id: first.message.id }, admin)
  ).message;
  assert.equal(status.status, "interrupted");
  assert.equal(status.total, 12);
  assert.equal(status.attempted, 10);
  assert.equal(status.accepted, 10);
  assert.equal(pending.length, 10);
});

test("a corrupt registration file fails instead of reporting an empty broadcast", async (t) => {
  const { call, dir } = setup(t, { isDummy: () => false }, {});
  fs.writeFileSync(
    path.join(dir, "plugin-config-data", "push-notifications-devices.json"),
    "{",
  );
  await assert.rejects(
    call("/wsk/push/broadcast", { title: "Test", message: "Hello" }, admin),
    SyntaxError,
  );
});

test("broadcast refuses to send when remote push is disabled", async (t) => {
  const { call } = setup(
    t,
    { isDummy: () => false },
    { enableRemotePush: false },
  );
  assert.equal(
    (
      await call(
        "/wsk/push/broadcast",
        { title: "Test", message: "Hello" },
        admin,
      )
    ).status,
    409,
  );
});

test("only administrators can list and remove devices", async (t) => {
  const { call } = setup(t, { isDummy: () => false });
  assert.equal((await call("/wsk/push/listDevices", {}, user)).status, 403);
  assert.equal((await call("/wsk/push/listDevices", {})).status, 403);
  assert.equal(
    (await call("/wsk/push/removeDevice", { id: sha256("x") }, user)).status,
    403,
  );
});

test("allows access when security is disabled", async (t) => {
  const { call } = setup(t, { isDummy: () => true });
  const result = await call("/wsk/push/listDevices", {});
  assert.equal(result.status, 200);
  assert.deepEqual(result.message, []);
});

test("lists devices without secrets and removes them", async (t) => {
  const { call } = setup(t, { isDummy: () => false });
  assert.equal((await call("/wsk/push/registerDevice", device)).status, 200);
  assert.equal(
    (
      await call("/wsk/push/registerDevice", {
        deviceToken: legacyToken,
        deviceName: "Old iPad",
        production: true,
      })
    ).status,
    200,
  );

  const listed = await call(
    "/wsk/push/listDevices",
    { deviceId: device.deviceId },
    admin,
  );
  assert.equal(listed.status, 200);
  assert.deepEqual(
    listed.message.sort((a, b) => a.deviceName.localeCompare(b.deviceName)),
    [
      {
        id: sha256(device.deviceId),
        deviceId: device.deviceId,
        deviceName: "iPhone",
        secure: true,
        pathCount: 0,
        current: true,
      },
      {
        id: sha256(legacyToken),
        deviceName: "Old iPad",
        secure: false,
        pathCount: 0,
        current: false,
      },
    ],
  );
  assert.ok(!JSON.stringify(listed.message).includes(legacyToken));
  assert.ok(!JSON.stringify(listed.message).includes(device.channelSecret));

  assert.equal(
    (await call("/wsk/push/removeDevice", { id: "nope" }, admin)).status,
    400,
  );
  assert.equal(
    (await call("/wsk/push/removeDevice", { id: sha256("x") }, admin)).status,
    404,
  );
  assert.equal(
    (
      await call(
        "/wsk/push/removeDevice",
        { id: sha256(device.deviceId) },
        admin,
      )
    ).status,
    200,
  );
  assert.equal(
    (await call("/wsk/push/removeDevice", { id: sha256(legacyToken) }, admin))
      .status,
    200,
  );
  assert.deepEqual(
    (await call("/wsk/push/listDevices", {}, admin)).message,
    [],
  );

  // The removed channel is reported as removed and can't silently re-register.
  const status = await call("/wsk/push/deviceEnabled", {
    deviceId: device.deviceId,
  });
  assert.equal(status.status, 410);
  assert.equal((await call("/wsk/push/registerDevice", device)).status, 410);

  // Enabling push again creates a new channel, which is accepted.
  const renewed = { ...device, channelId: "e".repeat(43) };
  assert.equal((await call("/wsk/push/registerDevice", renewed)).status, 200);
  assert.equal(
    (await call("/wsk/push/deviceEnabled", { deviceId: device.deviceId }))
      .status,
    200,
  );
});
