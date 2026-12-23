import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import createPlugin from "../dist/index.js";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function setup(t, securityStrategy) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "push-admin-"));
  fs.mkdirSync(path.join(dir, "plugin-config-data"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = {
    config: { configPath: dir },
    debug: () => {},
    error: () => {},
    securityStrategy,
    subscriptionmanager: { subscribe: () => {} },
  };
  const plugin = createPlugin(app);
  plugin.id = "push-notifications";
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
  return { call };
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
