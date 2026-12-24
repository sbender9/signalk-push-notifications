/*
 * Copyright 2016 Scott Bender <scott@scottbender.net>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/// <reference types="node" />

import { ServerAPI, Plugin, Delta } from "@signalk/server-api";
import { Router, Request, Response } from "express";
import { Socket, Server, createServer } from "net";
import path from "path";
import { createHash, randomUUID, timingSafeEqual } from "crypto";
import fs from "fs";
import * as _ from "lodash";
import split = require("split");
import request = require("request");
import { invokeGateway, GatewayHttpError, parseResponseBody } from "./gateway";

interface Device {
  deviceId?: string;
  channelId?: string;
  channelSecret?: string;
  deviceToken?: string;
  signedToken?: string;
  legacyControlTokens?: boolean;
  legacyProduction?: boolean;
  deviceName?: string;
  production?: boolean;
  targetArn?: string;
  accessKey?: string;
  secretAccessKey?: string;
  registeredPaths?: {
    [path: string]: {
      controls?: Control[];
      widgets?: Widget[];
    };
  };
}

interface RemovedDevice {
  channelId: string;
  removedAt: number;
}

const REMOVED_BY_ADMIN = "Removed by the server administrator";

// Opaque identifier for a device record, so admin listings never reveal raw
// APNs tokens used as keys by legacy registrations.
function opaqueDeviceId(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

interface Control {
  token?: string;
}

interface Widget {
  [key: string]: any;
}

interface PushSocket extends Socket {
  id?: number;
  device?: Device;
  name?: string;
}

interface PluginConfig {
  enableRemotePush?: boolean;
  secureApiGatewayUrl?: string;
  apiGatewayUrl?: string;
  localPushSSIDs?: string;
  localPushPort?: number;
  emergencyCritical?: boolean;
  alarmCritical?: boolean;
  criticalVolume?: number;
  criticalRepeat?: number;
  criticalRepeatDurationSeconds?: number;
  criticalNotifications?: string[];
}

interface NotificationValue {
  message: string;
  state: string;
  method?: string[];
  id?: string;
}

interface ValuePair {
  path: string;
  value: any;
}

interface APSAlert {
  body: string;
  title?: string;
}

interface APSContent {
  aps: {
    alert?: APSAlert;
    "content-available"?: number;
    category?: string;
    sound?: any;
  };
  path?: string;
  self?: string;
  value?: boolean;
  controls?: Control[];
  widgets?: Widget[];
  id?: string;
  notificationId?: string;
  "interruption-level"?: string;
}

interface BroadcastJob {
  id: string;
  status: "running" | "completed" | "interrupted";
  total: number;
  attempted: number;
  accepted: number;
  rejected: number;
  unknown: number;
  completedAt?: number;
}

const start = (app: ServerAPI): Plugin => {
  const unsubscribes: (() => void)[] = [];
  const plugin: Plugin = {} as Plugin;
  const last_states: { [path: string]: string } = {};
  let config: PluginConfig;
  let server: Server | null = null;
  let idSequence = 0;
  const pushSockets: PushSocket[] = [];
  const reportedChannels = new Set<string>();
  const switchStates: { [path: string]: any } = {};
  const repeatingNotifications: { [path: string]: NodeJS.Timeout } = {};
  const broadcasts = new Map<string, BroadcastJob>();
  const interruptedBroadcasts = new Set<string>();

  plugin.start = function (props: PluginConfig) {
    config = props;
    setupSubscriptions();
    start_local_server();
  };

  function setupSubscriptions(): void {
    unsubscribes.forEach(function (func) {
      func();
    });
    unsubscribes.length = 0;

    const command: any = {
      context: "vessels.self",
      subscribe: [
        {
          path: "notifications.*",
          period: 1000,
        },
      ],
    };

    const devices = readJson(app, "devices", plugin.id);
    Object.values(devices).forEach((device: Device) => {
      if (device.registeredPaths) {
        Object.keys(device.registeredPaths).forEach((path) => {
          command.subscribe.push({
            path: path,
            period: 1000,
          });
        });
      }
    });

    app.debug("subscription: " + JSON.stringify(command));

    app.subscriptionmanager.subscribe(
      command,
      unsubscribes,
      subscription_error,
      got_delta,
    );
  }

  function subscription_error(err: any): void {
    app.error("error: " + err);
  }

  function got_delta(notification: Delta): void {
    handleNotificationDelta(app, plugin.id, notification, last_states);
  }

  plugin.signalKApiRoutes = (router: Router): Router => {
    router.post("/wsk/push/registerDevice", (req: Request, res: Response) => {
      const device: Device = req.body;
      if (
        device.deviceId === undefined &&
        typeof device.deviceToken === "string" &&
        /^[0-9a-fA-F]{64,200}$/.test(device.deviceToken) &&
        typeof device.deviceName === "string" &&
        device.deviceName &&
        typeof device.production === "boolean"
      ) {
        const devices = readJson(app, "devices", plugin.id);
        const previous = devices[device.deviceToken];
        devices[device.deviceToken] = {
          deviceToken: device.deviceToken,
          deviceName: device.deviceName,
          production: device.production,
          registeredPaths: previous?.registeredPaths,
        };
        saveJson(app, "devices", plugin.id, devices, res);
        return;
      }
      if (
        typeof device.deviceId !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(device.deviceId) ||
        typeof device.channelId !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(device.channelId) ||
        typeof device.channelSecret !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(device.channelSecret) ||
        typeof device.deviceName !== "string" ||
        !device.deviceName
      ) {
        app.debug("invalid device registration request");
        res.status(400);
        res.send("Invalid Request");
        return;
      }

      const removed = readRemovedDevices();
      const tombstone = removed[device.deviceId];
      if (tombstone && tombstone.channelId === device.channelId) {
        res.status(410).send(REMOVED_BY_ADMIN);
        return;
      }

      const devices = readJson(app, "devices", plugin.id);
      const legacyToken = req.body.legacyDeviceToken;
      if (
        legacyToken !== undefined &&
        (typeof legacyToken !== "string" ||
          !/^[0-9a-fA-F]{64,200}$/.test(legacyToken))
      ) {
        res.status(400).send("Invalid Request");
        return;
      }
      const previousDeviceId = req.body.previousDeviceId;
      if (
        previousDeviceId !== undefined &&
        (typeof previousDeviceId !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(previousDeviceId) ||
          previousDeviceId === device.deviceId)
      ) {
        res.status(400).send("Invalid Request");
        return;
      }
      const legacy = legacyToken ? devices[legacyToken] : undefined;
      const previous = devices[device.deviceId];
      const replaced = previousDeviceId ? devices[previousDeviceId] : undefined;
      const inherited = previous?.registeredPaths
        ? previous
        : legacy?.registeredPaths
          ? legacy
          : replaced;
      const inheritedPaths =
        inherited?.registeredPaths &&
        !inherited.legacyControlTokens &&
        ((inherited === replaced && replaced !== undefined) ||
          (inherited === previous &&
            previous?.channelId !== undefined &&
            previous.channelId !== device.channelId))
          ? Object.fromEntries(
              Object.entries(inherited.registeredPaths).map(([path, info]) => [
                path,
                info.controls ? { ...info, controls: [] } : info,
              ]),
            )
          : inherited?.registeredPaths;
      devices[device.deviceId] = {
        deviceId: device.deviceId,
        channelId: device.channelId,
        channelSecret: device.channelSecret,
        deviceName: device.deviceName,
        registeredPaths: inheritedPaths,
        legacyControlTokens:
          inherited === legacy && legacy
            ? true
            : inherited?.legacyControlTokens,
        legacyProduction:
          inherited === legacy && legacy
            ? legacy.production
            : inherited?.legacyProduction,
      };
      if (legacy) delete devices[legacyToken];
      if (replaced) delete devices[previousDeviceId];
      reportedChannels.delete(device.channelId);
      if (tombstone) {
        // The device chose to enable push again with a new channel.
        delete removed[device.deviceId];
        saveJson(app, "removedDevices", plugin.id, removed);
      }
      saveJson(
        app,
        "devices",
        plugin.id,
        devices,
        res,
        undefined,
        previousDeviceId ? { previousDeviceIdHandled: true } : undefined,
      );
    });

    router.post("/wsk/push/deviceEnabled", (req: Request, res: Response) => {
      const device: Device = req.body;
      if (
        typeof device.deviceId !== "string" &&
        typeof device.deviceToken !== "string"
      ) {
        app.debug("invalid device status request");
        res.status(400);
        res.send("Invalid Request");
        return;
      }

      const key = device.deviceId ?? device.deviceToken!;
      const legacyTokenSha256 = req.body.legacyTokenSha256;
      if (
        legacyTokenSha256 !== undefined &&
        (typeof device.deviceId !== "string" ||
          typeof legacyTokenSha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(legacyTokenSha256))
      ) {
        res.status(400).send("Invalid Request");
        return;
      }

      app.debug("checking push registration");

      const devices = readJson(app, "devices", plugin.id);
      const registered: Device | undefined = devices[key];
      if (
        registered == null &&
        device.deviceId !== undefined &&
        readRemovedDevices()[device.deviceId] !== undefined
      ) {
        res.status(410).send(REMOVED_BY_ADMIN);
      } else if (registered == null) {
        res.status(404);
        res.send("Not registered");
      } else {
        res.json({
          registered: true,
          supportsChannels: true,
          legacy: !registered.channelId,
          channelId: registered.channelId,
          ...(legacyTokenSha256 === undefined
            ? {}
            : {
                legacyTokenRegistered: Object.entries(devices).some(
                  ([token, candidate]) =>
                    /^[0-9a-fA-F]{64,200}$/.test(token) &&
                    !candidate.channelId &&
                    createHash("sha256").update(token).digest("hex") ===
                      legacyTokenSha256,
                ),
              }),
          ...(registered.channelSecret
            ? {
                channelSecretSha256: createHash("sha256")
                  .update(registered.channelSecret)
                  .digest("hex"),
              }
            : {}),
        });
      }
    });

    router.post("/wsk/push/updateDeviceName", (req: Request, res: Response) => {
      const { deviceId, channelId, channelSecret, deviceToken, deviceName } =
        req.body ?? {};
      if (
        typeof deviceName !== "string" ||
        !deviceName.trim() ||
        deviceName.length > 200 ||
        (deviceId !== undefined
          ? typeof deviceId !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(deviceId) ||
            typeof channelId !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(channelId) ||
            typeof channelSecret !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(channelSecret)
          : typeof deviceToken !== "string" ||
            !/^[0-9a-fA-F]{64,200}$/.test(deviceToken))
      ) {
        res.status(400).send("Invalid Request");
        return;
      }
      const devices = readJson(app, "devices", plugin.id, true);
      const device = devices[deviceId ?? deviceToken];
      if (!device) {
        res.status(404).send("Not registered");
        return;
      }
      if (
        deviceId !== undefined &&
        (device.channelId !== channelId ||
          typeof device.channelSecret !== "string" ||
          !/^[A-Za-z0-9_-]{43}$/.test(device.channelSecret) ||
          !timingSafeEqual(
            Buffer.from(device.channelSecret),
            Buffer.from(channelSecret),
          ))
      ) {
        res.status(403).send("Invalid credentials");
        return;
      }
      if (deviceId === undefined && device.channelId) {
        res.status(403).send("Invalid credentials");
        return;
      }
      if (device.deviceName === deviceName) {
        res.send("Success\n");
        return;
      }
      device.deviceName = deviceName;
      saveJson(app, "devices", plugin.id, devices, res);
    });

    router.post("/wsk/push/unregisterDevice", (req: Request, res: Response) => {
      const device: Device = req.body;
      if (
        typeof device.deviceId !== "string" &&
        typeof device.deviceToken !== "string"
      ) {
        app.debug("invalid device unregistration request");
        res.status(400);
        res.send("Invalid Request");
        return;
      }

      const key = device.deviceId ?? device.deviceToken!;

      app.debug("unregister push device");

      const devices = readJson(app, "devices", plugin.id);
      if (devices[key] == null) {
        res.status(404);
        res.send("Not registered");
      } else {
        delete devices[key];
        saveJson(app, "devices", plugin.id, devices, res);
      }
    });

    // Admin-only: lists every registered device without exposing APNs tokens
    // or channel credentials. Each entry's `id` is an opaque SHA-256 of its key.
    router.post("/wsk/push/listDevices", (req: Request, res: Response) => {
      if (!isAdminRequest(req)) {
        res.status(403).send("Administrator access required");
        return;
      }
      const requester = req.body?.deviceId;
      const devices = readJson(app, "devices", plugin.id);
      res.json(
        Object.entries(devices).map(([key, device]) => ({
          id: opaqueDeviceId(key),
          // The relay device ID isn't a secret; legacy records have none.
          ...(device.deviceId ? { deviceId: device.deviceId } : {}),
          deviceName: device.deviceName ?? "Unknown Device",
          secure: device.channelId !== undefined,
          pathCount: Object.keys(device.registeredPaths ?? {}).length,
          current:
            typeof requester === "string" && device.deviceId === requester,
        })),
      );
    });

    router.post("/wsk/push/broadcast", (req: Request, res: Response) => {
      if (!isAdminRequest(req)) {
        res.status(403).send("Administrator access required");
        return;
      }
      const { title, message } = req.body ?? {};
      if (
        typeof title !== "string" ||
        typeof message !== "string" ||
        !title.trim() ||
        !message.trim() ||
        title.length > 100 ||
        message.length > 1000
      ) {
        res.status(400).send("Invalid title or message");
        return;
      }
      const aps: APSContent = {
        aps: { alert: { title, body: message }, sound: "default" },
      };
      if (Buffer.byteLength(JSON.stringify(aps)) > 4000) {
        res.status(400).send("Notification is too large");
        return;
      }
      if (config?.enableRemotePush === false) {
        res.status(409).send("Remote push is disabled");
        return;
      }
      for (const [id, job] of broadcasts) {
        if (job.completedAt && Date.now() - job.completedAt > 60 * 60 * 1000) {
          broadcasts.delete(id);
        }
      }
      if ([...broadcasts.values()].some((job) => job.status === "running")) {
        res.status(409).send("A broadcast is already in progress");
        return;
      }
      if (broadcasts.size >= 20) {
        res.status(429).send("Too many recent broadcasts; try again later");
        return;
      }
      const devices = Object.values(readJson(app, "devices", plugin.id, true));
      const job: BroadcastJob = {
        id: randomUUID(),
        status: "running",
        total: devices.length,
        attempted: 0,
        accepted: 0,
        rejected: 0,
        unknown: 0,
      };
      broadcasts.set(job.id, job);
      res.status(202).json({ id: job.id });
      void runBroadcast(job, devices, aps);
    });

    router.post("/wsk/push/broadcastStatus", (req: Request, res: Response) => {
      if (!isAdminRequest(req)) {
        res.status(403).send("Administrator access required");
        return;
      }
      const job = broadcasts.get(req.body?.id);
      if (!job) {
        res.status(404).send("Broadcast not found; delivery may have occurred");
        return;
      }
      res.json(job);
    });

    // Admin-only: removes a device registration. Channel registrations are
    // remembered so the device doesn't silently re-register the same channel
    // on its next connection; enabling push on the device again creates a new
    // channel and is allowed.
    router.post("/wsk/push/removeDevice", (req: Request, res: Response) => {
      if (!isAdminRequest(req)) {
        res.status(403).send("Administrator access required");
        return;
      }
      const id = req.body?.id;
      if (typeof id !== "string" || !/^[0-9a-f]{64}$/.test(id)) {
        res.status(400).send("Invalid Request");
        return;
      }
      const devices = readJson(app, "devices", plugin.id);
      const key = Object.keys(devices).find((k) => opaqueDeviceId(k) === id);
      if (key === undefined) {
        res.status(404).send("Not registered");
        return;
      }
      const device = devices[key];
      app.debug(`admin removed push device ${device.deviceName}`);
      const finish = (): void => {
        delete devices[key];
        if (device.channelId) reportedChannels.delete(device.channelId);
        saveJson(app, "devices", plugin.id, devices, res, () => {
          setupSubscriptions();
        });
      };
      if (device.deviceId && device.channelId) {
        const removed = readRemovedDevices();
        removed[device.deviceId] = {
          channelId: device.channelId,
          removedAt: Date.now(),
        };
        saveJson(app, "removedDevices", plugin.id, removed, undefined, finish);
      } else {
        finish();
      }
    });

    router.post(
      "/wsk/push/registerNotificationPaths",
      (req: Request, res: Response) => {
        const deviceToken = req.body.deviceId ?? req.body.deviceToken;
        const paths = req.body.paths;
        if (deviceToken === undefined || paths === undefined) {
          app.debug("invalid notification paths registration request");
          res.status(400);
          res.send("Invalid Request");
          return;
        }

        app.debug("register push paths");

        const devices = readJson(app, "devices", plugin.id);
        const device = devices[deviceToken];

        if (!device) {
          app.debug("unknown push device");
          res.status(404);
          res.send("Invalid Request");
        } else {
          app.debug(`register paths for ${device.deviceName}`);
          device.registeredPaths = device.deviceId
            ? paths
            : { ...device.registeredPaths, ...paths };
          if (device.deviceId) {
            delete device.legacyControlTokens;
            delete device.legacyProduction;
          }

          saveJson(app, "devices", plugin.id, devices, res, () => {
            setupSubscriptions();
          });
        }
      },
    );

    return router;
  };

  plugin.registerWithRouter = function (router: Router): void {
    router.post("/registerDevice", (req: Request, res: Response) => {
      const device: Device = req.body;
      if (
        typeof device.targetArn === "undefined" ||
        typeof device.deviceName === "undefined" ||
        typeof device.accessKey === "undefined" ||
        typeof device.secretAccessKey === "undefined"
      ) {
        app.debug("invalid request: %O", device);
        res.status(400);
        res.send("Invalid Request");
        return;
      }

      const devices = readJson(app, "devices", plugin.id);
      devices[req.body.targetArn] = device;
      saveJson(app, "devices", plugin.id, devices, res);
    });

    router.post("/deviceEnabled", (req: Request, res: Response) => {
      const device: Device = req.body;
      if (typeof device.targetArn === "undefined") {
        app.debug("invalid request: %O", device);
        res.status(400);
        res.send("Invalid Request");
        return;
      }

      const devices = readJson(app, "devices", plugin.id);
      if (devices[req.body.targetArn] == null) {
        res.status(404);
        res.send("Not registered");
      } else {
        res.send("Device is registered");
      }
    });

    router.post("/unregisterDevice", (req: Request, res: Response) => {
      const device: Device = req.body;
      if (typeof device.targetArn === "undefined") {
        app.debug("invalid request:%O ", device);
        res.status(400);
        res.send("Invalid Request");
        return;
      }

      const arn = req.body.targetArn;
      const devices = readJson(app, "devices", plugin.id);
      if (devices[arn] == null) {
        res.status(404);
        res.send("Not registered");
      } else {
        delete devices[arn];
        saveJson(app, "devices", plugin.id, devices, res);
      }
    });
  };

  plugin.stop = function (): void {
    for (const job of broadcasts.values()) {
      if (job.status === "running") interruptedBroadcasts.add(job.id);
    }
    unsubscribes.forEach(function (func) {
      func();
    });
    unsubscribes.length = 0;

    Object.values(repeatingNotifications).forEach((timer) => {
      clearInterval(timer);
    });

    if (server) {
      server.close();
      server = null;
    }
  };

  plugin.id = "push-notifications";
  plugin.name = "Push Notifications";
  plugin.description = "Plugin that pushes SignalK notifications to WilhelmSK";

  plugin.schema = {
    title: "Push Notifications",
    properties: {
      enableRemotePush: {
        title: "Enable Remote Push",
        description: "Send push notifications via the internet when available",
        type: "boolean",
        default: true,
      },
      apiGatewayUrl: {
        title: "Legacy API Gateway URL",
        description: "HTTPS base URL for unmigrated device registrations",
        type: "string",
      },
      secureApiGatewayUrl: {
        title: "Channel API Gateway URL",
        description:
          "HTTPS base URL of the channel push notification API Gateway stage",
        type: "string",
      },
      localPushSSIDs: {
        title: "Local Push SSIDs",
        description:
          "Comma separated list if Wi-Fi SSIDs where local push should be used",
        type: "string",
      },
      localPushPort: {
        title: "Local Push Port",
        description: "Port on the server used for local push notifications",
        type: "number",
        default: 3001,
      },
      emergencyCritical: {
        title: "Make Emergency Critical",
        description:
          "Send notifications with the emergency state as Critical iOS Notifications",
        type: "boolean",
        default: true,
      },
      alarmCritical: {
        title: "Make Alarm Critical",
        description:
          "Send notifications with the alarm state as Critical iOS Notifications",
        type: "boolean",
        default: false,
      },
      criticalVolume: {
        title: "Critical Notification Volume",
        description: "Volume for critical notifications (0 to 100)",
        type: "number",
        default: 100,
      },
      criticalRepeat: {
        title: "Critical Notification Repeat",
        description:
          "Repeat critical notifications every X seconds, 0 to disable repeat",
        type: "number",
        default: 0,
      },
      criticalRepeatDurationSeconds: {
        title: "Critical Notification Repeat Duration",
        description:
          "Repeat critical notifications duration (seconds), 0 to repeat until cleared, max 3 minutes",
        type: "number",
        default: 0,
      },
      criticalNotifications: {
        title: "Critical Notifications",
        description:
          "These notifications will be sent as Critical iOS Notifications",
        type: "array",
        items: {
          type: "string",
          default: "notifications.navigation.anchor",
        },
      },
    },
  };

  function findAnyToken(device: Device): Control | undefined {
    const paths = device.registeredPaths;
    let token: Control | undefined;
    if (paths) {
      Object.keys(paths).forEach((path) => {
        if (paths[path].controls) {
          const t = paths[path].controls!.find((c) => {
            return c.token !== "unknown";
          });
          if (t !== undefined) {
            token = t;
          }
        }
      });
    }
    return token;
  }

  function findRegistrations(path: string): {
    [deviceToken: string]: {
      device: Device;
      controls: Control[];
      widgets: Widget[];
    };
  } {
    const res: {
      [deviceToken: string]: {
        device: Device;
        controls: Control[];
        widgets: Widget[];
      };
    } = {};
    const devices = readJson(app, "devices", plugin.id);
    Object.values(devices).forEach((device: Device) => {
      const controls: Control[] = [];
      const widgets: Widget[] = [];

      const paths = device.registeredPaths;
      if (paths) {
        const pathInfo = paths[path];
        if (pathInfo && pathInfo.widgets) {
          Object.values(pathInfo.widgets).forEach((widget) => {
            widgets.push(widget);
          });
        }

        if (pathInfo && pathInfo.controls) {
          Object.values(pathInfo.controls).forEach((control) => {
            if (control.token !== "unknown") {
              controls.push(control);
            }
          });
          if (pathInfo.controls.length > 0 && controls.length === 0) {
            const any = findAnyToken(device);
            if (any) {
              controls.push(any);
            }
          }
        }
        if (controls.length > 0 || widgets.length > 0) {
          const key = device.deviceId ?? device.deviceToken;
          if (key) res[key] = { device, controls, widgets };
        }
      }
    });
    return res;
  }

  function deviceHasAnyControls(device: Device): boolean {
    let res = false;
    if (device.registeredPaths) {
      Object.values(device.registeredPaths).forEach((info) => {
        if (info.controls && info.controls.length > 0) {
          res = true;
        }
      });
    }

    return res;
  }

  function handleControlChange(vp: ValuePair): void {
    const registrations = findRegistrations(vp.path);

    app.debug(`control changed ${vp.path} = ${vp.value}`);

    Object.keys(registrations).forEach((deviceToken) => {
      const info = registrations[deviceToken];

      app.debug(
        `sending ${info.controls.length} controls and ${info.widgets.length} widgets`,
      );

      if (info.widgets && info.widgets.length > 0) {
        send_background_push(
          app,
          [info.device],
          vp.path,
          vp.value,
          info.widgets,
        );
      }
      if (info.controls && info.controls.length > 0) {
        send_control_push(info.device, info.controls, vp.path);
      }
    });
  }

  function send_control_push(
    device: Device,
    controls: Control[],
    path: string,
  ): void {
    const tokenIds = [
      ...new Set(
        controls
          .map((control) => control.token)
          .filter((token): token is string => token !== undefined),
      ),
    ];
    if (tokenIds.length > 0) {
      const legacyProduction = device.legacyProduction ?? device.production;
      if (
        ((!device.channelId && device.deviceToken) ||
          device.legacyControlTokens) &&
        typeof legacyProduction === "boolean"
      ) {
        logPush(device, "controls", "legacy", "sending");
        invokeGateway(
          config.apiGatewayUrl ??
            "https://hgrql9alak.execute-api.us-east-1.amazonaws.com/prod",
          "sendControlUpdate",
          {
            production: legacyProduction,
            tokens: tokenIds,
          },
        )
          .then((text) => {
            logPush(device, "controls", "legacy", "gateway accepted");
            const response = parseResponseBody(text);
            const body =
              typeof response?.body === "string"
                ? parseResponseBody(response.body)
                : (response?.body ?? response);
            if (Array.isArray(body?.failed)) {
              const invalid = body.failed
                .filter(
                  (failure: {
                    device?: unknown;
                    response?: { reason?: unknown };
                  }) =>
                    typeof failure.device === "string" &&
                    failure.response?.reason === "BadDeviceToken",
                )
                .map((failure: { device: string }) => failure.device);
              removeInvalidControls(device, path, invalid);
            }
          })
          .catch((error) => reportGatewayError(error, device));
        return;
      }
      sendChannelPush(device, { kind: "controls", tokenIds }, (error) => {
        if (!(error instanceof GatewayHttpError) || !device.deviceId) return;
        const ids = parseResponseBody(error.body)?.invalidTokenIds;
        if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
          return;
        removeInvalidControls(device, path, ids);
      });
    }
  }

  function removeInvalidControls(
    device: Device,
    path: string,
    ids: string[],
  ): void {
    const key = device.deviceId ?? device.deviceToken;
    if (!key || ids.length === 0) return;
    try {
      const devices = readJson(app, "devices", plugin.id);
      const pathInfo = devices[key]?.registeredPaths?.[path];
      if (pathInfo?.controls) {
        pathInfo.controls = pathInfo.controls.filter(
          (control) =>
            control.token === undefined || !ids.includes(control.token),
        );
        saveJson(app, "devices", plugin.id, devices);
      }
    } catch (failure) {
      app.error(`Could not remove invalid push controls: ${String(failure)}`);
    }
  }

  function reportGatewayError(err: unknown, device: Device): void {
    if (err instanceof GatewayHttpError) {
      if (err.status === 429 && device.channelId) {
        const msg = `Push rate limit reached for ${device.deviceName ?? "device"}; the notification was not delivered.`;
        app.error(msg);
        app.setPluginError(msg);
        return;
      }
      if (err.status === 410 && device.channelId) {
        const msg = `APNs rejected the device token for ${device.deviceName ?? "device"}; reopen WilhelmSK to refresh its registration.`;
        app.error(msg);
        app.setPluginError(msg);
        return;
      }
      if (err.status === 403 && device.channelId) {
        if (!reportedChannels.has(device.channelId)) {
          reportedChannels.add(device.channelId);
          const msg = `Push channel for ${device.deviceName ?? "device"} was rejected. Re-register it in WilhelmSK.`;
          app.error(msg);
          app.setPluginError(msg);
        }
        return;
      }
      app.error(err.message);
    } else {
      app.error(err instanceof Error ? err.message : String(err));
      app.setPluginError(err instanceof Error ? err.message : String(err));
    }
  }

  function logPush(
    device: Device,
    kind: string,
    gateway: "legacy" | "channel",
    status: "sending" | "gateway accepted",
  ): void {
    app.debug(
      `Push ${kind} for ${device.deviceName ?? "device"}: ${status} (${gateway} gateway)`,
    );
  }

  async function runBroadcast(
    job: BroadcastJob,
    devices: Device[],
    aps: APSContent,
  ): Promise<void> {
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < devices.length && !interruptedBroadcasts.has(job.id)) {
        const device = devices[next++];
        job.attempted++;
        try {
          let text: string;
          if (device.channelId && device.channelSecret) {
            text = await invokeGateway(
              config.secureApiGatewayUrl,
              "sendAlertPush",
              {
                kind: "alert",
                aps,
                channelId: device.channelId,
                channelSecret: device.channelSecret,
              },
            );
            const body = parseResponseBody(text);
            if (body?.sent === true) job.accepted++;
            else job.unknown++;
          } else if (
            device.deviceToken &&
            typeof device.production === "boolean"
          ) {
            text = await invokeGateway(
              config.apiGatewayUrl ??
                "https://hgrql9alak.execute-api.us-east-1.amazonaws.com/prod",
              "sendAlertPush",
              {
                type: "alert",
                tokens: [
                  { token: device.deviceToken, production: device.production },
                ],
                aps,
              },
            );
            const response = parseResponseBody(text);
            const body =
              typeof response?.body === "string"
                ? parseResponseBody(response.body)
                : (response?.body ?? response);
            const result = device.production ? body?.production : body?.dev;
            if (
              Array.isArray(result?.sent) &&
              result.sent.length === 1 &&
              Array.isArray(result?.failed) &&
              result.failed.length === 0
            ) {
              job.accepted++;
            } else if (
              Array.isArray(result?.failed) &&
              result.failed.length > 0
            ) {
              job.rejected++;
            } else {
              job.unknown++;
            }
          } else {
            job.rejected++;
            app.error(
              "Cannot broadcast to a registration without push credentials",
            );
          }
        } catch (error) {
          if (
            error instanceof GatewayHttpError &&
            error.status >= 400 &&
            error.status < 500
          ) {
            job.rejected++;
          } else {
            job.unknown++;
          }
          reportGatewayError(error, device);
        }
      }
    };
    try {
      const results = await Promise.allSettled(
        Array.from({ length: Math.min(10, devices.length) }, worker),
      );
      if (results.some((result) => result.status === "rejected")) {
        interruptedBroadcasts.add(job.id);
        app.error("Broadcast worker failed; delivery results are incomplete");
      }
    } finally {
      job.status = interruptedBroadcasts.delete(job.id)
        ? "interrupted"
        : "completed";
      job.completedAt = Date.now();
    }
  }

  function sendChannelPush(
    device: Device,
    payload: {
      kind: string;
      aps?: APSContent;
      id?: string;
      tokenIds?: string[];
    },
    onError?: (error: unknown) => void,
  ): void {
    if (!device.channelId || !device.channelSecret) {
      if (
        device.deviceToken &&
        typeof device.production === "boolean" &&
        (payload.kind === "alert" || payload.kind === "background")
      ) {
        logPush(device, payload.kind, "legacy", "sending");
        invokeGateway(
          config.apiGatewayUrl ??
            "https://hgrql9alak.execute-api.us-east-1.amazonaws.com/prod",
          "sendAlertPush",
          {
            type: payload.kind,
            tokens: [
              { token: device.deviceToken, production: device.production },
            ],
            aps: payload.aps,
            id: payload.id,
          },
        )
          .then(() =>
            logPush(device, payload.kind, "legacy", "gateway accepted"),
          )
          .catch((error) => reportGatewayError(error, device));
        return;
      }
      app.error(`Push channel missing for ${device.deviceName ?? "device"}`);
      return;
    }
    logPush(device, payload.kind, "channel", "sending");
    invokeGateway(config.secureApiGatewayUrl, "sendAlertPush", {
      ...payload,
      channelId: device.channelId,
      channelSecret: device.channelSecret,
    })
      .then(() => logPush(device, payload.kind, "channel", "gateway accepted"))
      .catch((error) => {
        onError?.(error);
        reportGatewayError(error, device);
      });
  }

  function handleNotificationDelta(
    app: ServerAPI,
    id: string,
    notification: Delta,
    last_states: { [path: string]: string },
  ): void {
    let devices: { [key: string]: Device };
    try {
      devices = readJson(app, "devices", id);
    } catch (err: any) {
      if (err.code && err.code === "ENOENT") {
        devices = {};
      } else {
        throw err;
      }
    }

    notification.updates.forEach(function (update: any) {
      if (update.values === undefined) return;

      update.values.forEach(function (value: ValuePair) {
        if (value.path != null && value.path.startsWith("notifications.")) {
          const notificationValue = value.value as NotificationValue;
          if (
            notificationValue != null &&
            typeof notificationValue.message !== "undefined" &&
            notificationValue.message != null &&
            notificationValue.method != undefined &&
            notificationValue.method.length > 0
          ) {
            if (
              (last_states[value.path] == null &&
                notificationValue.state !== "normal" &&
                notificationValue.state !== "nominal") ||
              (last_states[value.path] != null &&
                last_states[value.path] !== notificationValue.state)
            ) {
              const lastState = last_states[value.path];
              last_states[value.path] = notificationValue.state;
              app.debug("message: %s", notificationValue.message);
              const push_devices: Device[] = [];
              if (
                typeof config.enableRemotePush === "undefined" ||
                config.enableRemotePush
              ) {
                _.forIn(devices, function (device: Device) {
                  if (!deviceIsLocal(device)) {
                    push_devices.push(device);
                  } else {
                    app.debug(
                      "Skipping device %s because it is local",
                      device.deviceName,
                    );
                  }
                });
                send_push(
                  app,
                  push_devices,
                  notificationValue.message,
                  value.path,
                  notificationValue.state,
                  notificationValue,
                  lastState,
                );
              }
              send_local_push(
                notificationValue.message,
                value.path,
                notificationValue.state,
                notificationValue,
                lastState,
              );
              if (
                config.criticalRepeat !== undefined &&
                config.criticalRepeat > 0 &&
                isCriticalNotification(value.path, notificationValue.state)
              ) {
                start_critical_repeat_notification(push_devices, value);
              } else if (repeatingNotifications[value.path]) {
                clearInterval(repeatingNotifications[value.path]);
                delete repeatingNotifications[value.path];
              }
            } else if (
              last_states[value.path] &&
              repeatingNotifications[value.path] &&
              notificationValue.method &&
              notificationValue.method.indexOf("sound") === -1
            ) {
              clearInterval(repeatingNotifications[value.path]);
              delete repeatingNotifications[value.path];
            }
          } else if (last_states[value.path]) {
            delete last_states[value.path];
          }
        } else {
          const last = switchStates[value.path];
          if (last === undefined || last !== value.value) {
            switchStates[value.path] = value.value;
            if (last !== undefined) {
              handleControlChange(value);
            }
          }
        }
      });
    });
  }

  function start_critical_repeat_notification(
    devices: Device[],
    value: ValuePair,
  ): void {
    const repeatKey = value.path;
    if (repeatingNotifications[repeatKey] === undefined) {
      const duration = config.criticalRepeatDurationSeconds || 0;
      const startTime = Date.now();

      const limitedDuration = duration > 180 ? 180 : duration;

      const interval = setInterval(() => {
        const now = Date.now();
        if (limitedDuration > 0 && now - startTime > limitedDuration * 1000) {
          clearInterval(repeatingNotifications[repeatKey]);
          delete repeatingNotifications[repeatKey];
        } else {
          const notificationValue = value.value as NotificationValue;
          app.debug("repeating critical notification %s", repeatKey);
          send_push(
            app,
            devices,
            notificationValue.message,
            value.path,
            notificationValue.state,
            notificationValue,
            undefined,
          );
          send_local_push(
            notificationValue.message,
            value.path,
            notificationValue.state,
            notificationValue,
            undefined,
          );
        }
      }, config.criticalRepeat! * 1000);

      repeatingNotifications[repeatKey] = interval;
    }
  }

  function readRemovedDevices(): { [deviceId: string]: RemovedDevice } {
    return readJson(app, "removedDevices", plugin.id) as unknown as {
      [deviceId: string]: RemovedDevice;
    };
  }

  // Requests from Signal K admin users are allowed. With security disabled
  // there is no principal and every client is effectively an administrator.
  function isAdminRequest(req: Request): boolean {
    const principal = (req as any).skPrincipal;
    if (principal) return principal.permissions === "admin";
    const strategy = (app as any).securityStrategy;
    return typeof strategy?.isDummy === "function" && strategy.isDummy();
  }

  function pathForPluginId(app: ServerAPI, id: string, name: string): string {
    const dir = (app as any).config.configPath || (app as any).config.appPath;
    return path.join(dir, "/plugin-config-data", id + "-" + name + ".json");
  }

  function readJson(
    app: ServerAPI,
    name: string,
    id: string,
    strict = false,
  ): { [key: string]: Device } {
    let securingFile = false;
    try {
      const filePath = pathForPluginId(app, id, name);
      const fd = fs.openSync(filePath, "r");
      let optionsAsString: string;
      try {
        securingFile = true;
        fs.fchmodSync(fd, 0o600);
        securingFile = false;
        optionsAsString = fs.readFileSync(fd, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      try {
        return JSON.parse(optionsAsString);
      } catch (error) {
        if (strict) throw error;
        app.error("Could not parse JSON options");
        return {};
      }
    } catch (e: any) {
      if (securingFile) {
        app.error("Could not restrict permissions for plugin " + id + ": " + e);
        throw e;
      }
      if (e.code && e.code === "ENOENT") {
        return {};
      }
      if (strict) throw e;
      app.error(
        "Could not securely read options for plugin " +
          id +
          ", returning empty options",
      );
      app.error(e.stack);
      return {};
    }
  }

  function saveJson(
    app: ServerAPI,
    name: string,
    id: string,
    json: any,
    res?: Response,
    cb?: () => void,
    result?: object,
  ): void {
    try {
      // Reads and mutations are synchronous too, so no request can write an
      // older snapshot over a concurrent rename, registration, or removal.
      const file = fs.openSync(
        pathForPluginId(app, id, name),
        fs.constants.O_CREAT | fs.constants.O_RDWR,
        0o600,
      );
      try {
        fs.fchmodSync(file, 0o600);
        fs.ftruncateSync(file, 0);
        fs.writeFileSync(file, JSON.stringify(json, null, 2));
      } finally {
        fs.closeSync(file);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      app.debug(error.stack || error.toString());
      app.error(error.message || error.toString());
      if (res) {
        res.status(500);
        res.send(error.message || error.toString());
      }
      return;
    }
    if (res) {
      res.send(result ?? "Success\n");
    }
    if (cb) {
      cb();
    }
  }

  function send_background_push(
    app: ServerAPI,
    devices: Device[],
    path: string,
    value: any,
    widgets: Widget[],
  ): void {
    const aps: APSContent = {
      aps: { "content-available": 1 },
      path: path,
      value: true,
      controls: [],
      widgets,
    };

    devices.forEach((device) =>
      sendChannelPush(device, { kind: "background", aps }),
    );
  }

  function isCriticalNotification(path: string, state: string): boolean {
    const isEmergency =
      (config.emergencyCritical === undefined || config.emergencyCritical) &&
      state === "emergency";
    const isAlarm =
      config.alarmCritical !== undefined &&
      config.alarmCritical &&
      state === "alarm";
    const isCritical = config.criticalNotifications
      ? config.criticalNotifications.indexOf(path) !== -1
      : false;
    return isEmergency || isAlarm || isCritical;
  }

  function get_apns(
    message: string,
    path: string,
    state: string,
    notificationId?: string,
    lastState?: string,
  ): APSContent | undefined {
    if (message.startsWith("Unknown Seatalk Alarm")) {
      return;
    }

    const formattedMessage = `${state.charAt(0).toUpperCase() + state.slice(1)}: ${message}`;

    const content: APSContent = {
      aps: {
        alert: { body: formattedMessage },
        "content-available": 1,
      },
      path: path,
      self: (app as any).selfId,
      notificationId: notificationId,
    };

    const name = (app as any).getSelfPath("name");
    if (name) {
      content.aps.alert!.title = name;
    }

    let category = state === "normal" ? "alarm_normal" : "alarm";

    if (state !== "normal") {
      if (path === "notifications.autopilot.PilotWayPointAdvance") {
        category = "advance_waypoint";
      } else if (
        path === "notifications.anchorAlarm" ||
        path === "notifications.navigation.anchor"
      ) {
        category = "anchor_alarm";
      } else if (path.startsWith("notifications.security.accessRequest")) {
        const parts = path.split(".");
        const permissions = parts[parts.length - 2];
        category = `access_req_${permissions}`;
      }
    } else if (path === "notifications.autopilot.PilotWayPointAdvance") {
      return;
    }

    content.aps.category = category;

    if (
      isCriticalNotification(path, state) ||
      ((state === "normal" || state === "nominal") &&
        lastState &&
        isCriticalNotification(path, lastState))
    ) {
      const volume =
        Math.min(
          Math.max(parseInt(String(config.criticalVolume)) || 100, 0),
          100,
        ) / 100.0;
      content.aps.sound = {
        critical: 1,
        name: "default",
        volume: volume,
      };
      content["interruption-level"] = "critical";
    } else {
      content.aps.sound = "default";
    }

    return content;
  }

  function send_push(
    app: ServerAPI,
    devices: Device[],
    message: string,
    path: string,
    state: string,
    value: NotificationValue,
    lastState?: string,
  ): void {
    const aps = get_apns(message, path, state, value.id, lastState);

    if (!aps) {
      return;
    }

    devices.forEach((device) =>
      sendChannelPush(device, { kind: "alert", aps, id: value.id }),
    );
  }

  function send_local_push(
    message: string,
    path: string,
    state: string,
    value: NotificationValue,
    lastState?: string,
  ): void {
    const aps = get_apns(message, path, state, value.id, lastState);
    if (aps) {
      aps.id = value.id;
      if (aps.aps.alert?.title) {
        aps.aps.alert.title = `${aps.aps.alert.title} (Local)`;
      }
      pushSockets.forEach((socket) => {
        try {
          socket.write(JSON.stringify(aps) + "\n");
        } catch (err) {
          app.error("error sending: " + err);
        }
      });
    }
  }

  function start_local_server(): void {
    const port = config.localPushPort || 3001;
    server = createServer((socket: PushSocket) => {
      socket.id = idSequence++;
      socket.name = socket.remoteAddress + ":" + socket.remotePort;
      app.debug("Connected:" + socket.id + " " + socket.name);

      socket.on("error", (err) => {
        app.error(err + " " + socket.id + " " + socket.name);
      });
      socket.on("close", (hadError) => {
        app.debug("Close:" + hadError + " " + socket.id + " " + socket.name);
        const idx = pushSockets.indexOf(socket);
        if (idx !== -1) {
          pushSockets.splice(idx, 1);
        }
      });

      socket
        .pipe(
          split((s: string) => {
            if (s.length > 0) {
              try {
                return JSON.parse(s);
              } catch (e) {
                console.log((e as Error).message);
              }
            }
          }),
        )
        .on("data", (msg) => {
          if (msg.heartbeat) {
            socket.write('{"heartbeat":true}');
          } else if (!msg.deviceName || (!msg.deviceId && !msg.deviceToken)) {
            app.debug("invalid local registration");
            socket.end();
          } else {
            socket.device = msg;
            pushSockets.push(socket);
            app.debug("registered local push device");
          }
        })
        .on("error", (err) => {
          app.error(err.message || err.toString());
        });
      socket.on("end", () => {
        app.debug("Ended:" + socket.id + " " + socket.name);
      });

      socket.write(JSON.stringify((app as any).getHello()) + "\n");
      setTimeout(() => {
        if (!socket.device) {
          app.debug("closing socket, no registration received");
          socket.end();
        }
      }, 5000);
    });

    server.on("listening", () =>
      app.debug("local push server listening on " + port),
    );
    server.on("error", (e) => {
      app.error(`local push server error: ${e.message}`);
      (app as any).setProviderError(
        `can't start local push server ${e.message}`,
      );
    });

    if (process.env.TCPSTREAMADDRESS) {
      app.debug("Binding to " + process.env.TCPSTREAMADDRESS);
      server.listen(port, process.env.TCPSTREAMADDRESS);
    } else {
      server.listen(port);
    }
  }

  function deviceIsLocal(device: Device): PushSocket | undefined {
    return pushSockets.find((socket) => {
      if (device.deviceId) {
        return socket.device?.deviceId === device.deviceId;
      } else if (device.deviceToken) {
        return socket.device?.deviceToken === device.deviceToken;
      } else {
        return socket.device?.deviceName === device.deviceName;
      }
    });
  }

  return plugin;
};

export = start;
