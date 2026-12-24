# signalk-push-notifications

Signal K server plugin that sends notifications to WilhelmSK.

WilhelmSK's Notifications settings allow a device name to be chosen. The name
is shared with the push relay and each registered Signal K server; other
servers are updated when the device reconnects to them.
Install an updated plugin on each server to accept name changes from the app.

Server administrators can send a broadcast from WilhelmSK's Notifications >
Server > Broadcast Push. It sends a normal alert to each device registered on
that Signal K server, including legacy registrations. The server must have
remote push enabled. Results distinguish gateway acceptance, rejection and
uncertain outcomes; acceptance does not guarantee delivery. A broadcast runs
in the plugin process, so restarting the server interrupts it and loses its
status. Do not retry an uncertain broadcast without considering duplicates.

Enable remote push for a Signal K connection in WilhelmSK's Notification
settings. The app registers a per-server channel ID and secret rather than an
APNs device token. The plugin stores this bearer secret in its device file,
sets the file's Unix permissions to owner read/write (`0600`) on startup and
save, and never returns the secret from its device status endpoint. Protect
the configuration directory, ACLs and backups separately.

The app can list and revoke channels without contacting the server. Explicitly
enabling push again creates a new channel. Widget control tokens are registered
directly with the relay; the plugin stores opaque token IDs after the widget
extension has re-registered them.

If the relay's device data is lost, the app verifies the device again when
push is enabled and replaces its obsolete plugin record. Other previously
enabled connections recover as they reconnect. Widget paths are retained;
control tokens for replaced channels must be registered again by the widget.
Keep this plugin updated on each server to support that replacement.

The channel relay limits each channel to 50 requests per fixed minute,
including critical alerts. Requests above the limit are not delivered; the
plugin reports HTTP 429 as a push rate-limit error and does not retry them.

Existing 2.7.1 registrations continue using the separate legacy gateway.
New channel registrations require version 3.0.0 or later of the plugin on the
Signal K server; version 2.7.1 does not support channels.
After both the app and plugin are updated, a successful app reconnection and
verification automatically replace the old registration with a channel.
Verification may be delayed or require user attention; old registrations remain
until migration succeeds. Existing controls continue using the old gateway
until the widget extension re-registers them.

With the updated app and plugin, an existing channel is checked using an APNs
token fingerprint. The raw token is sent only if a matching legacy record
still needs migration. Older plugins continue to receive legacy token lookups;
the fingerprint is also sensitive and should not be logged.

**Legacy delivery is unsigned and bypasses channel revocation until its old
endpoints are retired.** The **Legacy API Gateway URL** preserves the old
`apiGatewayUrl` setting. The separate **Channel API Gateway URL** must reach
the same channel store as the app's fixed
`https://api.wilhelmsk.com/newpush` endpoint. Both must use HTTPS. The channel
implementation has not yet been deployed or integration-tested with real
APNs and DynamoDB.
If a Channel API Gateway URL was explicitly configured, update the saved
setting; changing the default does not change an existing override.

Run `npm run build && npm test` to build and test the plugin.
