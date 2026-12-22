# Direct route changes

On the main actor, call `RemoteFleet.networkPathChanged(prefersLAN:)` when a satisfied network path changes. Pass true on a local network and false for cellular. The app owns path monitoring. The package probes one saved direct address per eligible change, with a ten-second cooldown after starting and thirty seconds after promotion. Changes during cooldown can cancel a pending probe but do not schedule another.

The current list and selected thread stay live until the same gateway instance authenticates and accepts subscriptions on the alternate. The thread resumes from its replay cursor or takes a replacement snapshot. Outstanding writes are checked by receipt ID. A dropped connection uses the existing reconnect policy.
