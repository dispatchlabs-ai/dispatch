# Reading dated memory on demand

Keep standing instructions in the agent definition. Put changing facts behind a
read tool with the agent's existing access checks. A reference takes the place
of a full Pi Durable prompt section. Its text tells the model how to read the
brief and when to verify a fact. Rendering the reference never reads the store.

```ts
import { onDemandMemory } from "@dispatch/runner";
import { defineExtension } from "@earendil-works/pi-durable";

export const memory = defineExtension({
  name: "support.memory",
  sections: [onDemandMemory({ key: "account-notes", tool: "read_account_notes" })],
});
```

Register the named tool in the same agent. It should accept an empty argument
object and return the authorized dated brief. If the tool is unavailable the
reference is omitted. Give the section a unique tag. Remove any previous
producer of the same section once you switch. Existing copies in older turns
and tool results can remain in context until compaction.

## Compare before switching

Keep the full section and its tool active. Add the following fields to the
extension that owns it, combining arrays if it already has hooks or tasks.

```ts
import { memoryComparison } from "@dispatch/runner";

const comparison = memoryComparison({
  key: "account-notes", tool: "read_account_notes", source: "web",
});
// Include ...comparison inside the existing defineExtension({ ... }) call.
```

Pi Durable admits a background task after an answered user run from the
selected source. Set `source: null` to stop admission while keeping task
definitions available for recovery. Each participating section key must be
unique in the registry. Use this only where the model and store are authorized
for additional inference and private answers.

The task reads Pi's active context at the answer. It withholds the final answer,
flattens the preceding text and recorded tool results into evidence, then asks
the same model twice in separate sessions. Both receive the same decision
instructions. One sees the full section, the other a reference. Each can
request the captured section once. No application tool, callback, delivery
route or live memory read is connected. The comparison measures the final
decision given recorded evidence. It cannot measure whether a different
agent would have discovered that evidence independently.

Inspect the private native `dispatch.memory.<key>` task for the answer entry,
both proposed answers, elapsed times, estimated section sizes and per-call
provider usage. Complete pairs add their usage to the conversation totals.
The experiment itself costs extra inference. Compare the sum of each side's
`totalTokens` including lookup calls, and judge answers against the actual
outcome with the settings hidden. Report skips and incomplete work separately.
Image contexts, existing reads of the memory tool and missing full sections
are excluded. An interruption after admission to inference leaves an
incomplete result. Unverified charges require provider reconciliation.

`compareMemory(reference, view, models, signal)` also accepts a retained
Pi context ending in the original answer for a one-off comparison. It returns
a `MemoryComparison` and writes no conversation entries.
