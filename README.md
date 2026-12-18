# signalk-push-notifications

[![Greenkeeper badge](https://badges.greenkeeper.io/sbender9/signalk-push-notifications.svg)](https://greenkeeper.io/)


signalk-node-server plugin that pushes SignalK notifications to WilhelmSK

Enable push notifications in WilhelmSK in Settings -> Notifications.

The Signal K `/wsk/push/registerDevice` endpoint accepts an optional
`signedToken` string alongside `deviceToken`, `deviceName`, and `production`.
The plugin stores it with the device registration as a bearer credential. On
startup and when saving, it sets the device file's Unix permission bits to
owner read/write (`0600`). Additional ACLs, the plugin configuration directory,
and backups must be protected separately. Existing registrations without a
signed token remain supported. The plugin forwards the device
credential to the gateway with alert, background, and control pushes. Control
tokens do not need separate credentials. Unsigned requests remain accepted
during migration, so this does not yet prevent unauthorized pushes.

Run `npm test` to build the plugin and run all tests.

