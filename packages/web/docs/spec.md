# Web replacement authority

The authorized full replacement retires the former DB-only workspace specification. Current implemented contracts are in [Web](../README.md), [use cases](../USE_CASES.md), [usage](usage-guide.md) and [Backend](../../backend/README.md). Accepted future goals remain explicitly future scope.

## Browser review

The browser uses the existing signed-in chat and schedule APIs. A host may add `scheduleId` to a chat for exact schedule navigation. Pair the ID with its agent. A current assignment can differ from the one used by a past run. Keep assignment text out of list responses. A daily recap reads the displayed page of authorized snapshots on demand and links its excerpts to the originating records. It does not create a second history store or invoke a model.
