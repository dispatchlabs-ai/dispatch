import type { Chat, ChatMessage, Snapshot, ToolCall } from '../../src/lib/contracts';
import type { ScheduleSummary } from '@dispatch/runner';

const now = Date.now();
const minute = 60_000;
const ago = (minutes: number) => now - minutes * minute;
const day = 1440;

export const people = ['Ellis', 'June', 'Theo', 'Mira'];
export const delivery = 'Ellis:102';
export const quoting = 'Theo:104';
export const question = 'June:103';
export const worker = 'Mira:106';
export const digest = 'Ellis:110';

function chat(id: string, title: string, minutes: number, fields: Partial<Chat> = {}): Chat {
  const [agent, index] = id.split(':');
  return {
    id,
    title,
    agent,
    conversationId: Number(index),
    transport: 'web',
    source: 'web',
    createdAt: new Date(ago(minutes)).toISOString(),
    activity: 'idle',
    ...fields,
  };
}

const job = { transport: 'schedule', source: 'schedule', addressable: false };
const morning = { ...job, scheduleId: 'morning-brief' };
const schedule = (id: string, agent: string, last: string, hour: number, input: string): ScheduleSummary => {
  const at = new Date();
  at.setHours(hour, 0, 0, 0);
  if (+at > now) at.setDate(at.getDate() - 1);
  const previous = +at;
  at.setDate(at.getDate() + 1);
  return {
    id,
    agent,
    kind: 'prompt',
    cron: '0 ' + hour + ' * * *',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    status: 'enabled',
    nextAt: +at,
    last: { chatId: last, status: 'completed', at: previous },
    definition: { missed: 'latest', input },
  };
};
export const schedules = [
  schedule(
    'morning-brief',
    'Ellis',
    digest,
    8,
    'Summarize deliveries, outstanding approvals and the next pickup. Link back to the original records.'
  ),
  schedule(
    'inventory-watch',
    'Mira',
    'Mira:112',
    16,
    'Compare warehouse counts with the packing list. Flag changes of more than five cases.'
  ),
].sort((a, b) => a.nextAt! - b.nextAt!);

const briefAt = schedules.find((s) => s.id === morning.scheduleId)!.last!.at;
const stockAt = schedules.find((s) => s.agent === 'Mira')!.last!.at;
export const conversations: Chat[] = [
  chat(delivery, 'Report delivery check', 24),
  chat(quoting, 'Compare freight quotes', 7, { activity: 'working' }),
  chat(question, 'Friday pickup window', 14, {
    activity: 'waiting',
    inbox: 'needs_input',
    questions: [
      {
        id: 'pickup',
        at: ago(13),
        text: 'Which **Friday pickup** window should I hold? See the [dock schedule](https://example.org/docks/friday).',
        recommendation: `### Suggested reply

Please reserve **9–11 AM** at the west dock. That leaves two hours to repack before the afternoon truck.

- Confirm the [loading instructions](https://example.org/docks/west).
- Send the driver the gate code on arrival.`,
      },
    ],
  }),
  chat('Mira:105', 'Warehouse count variance', 52),
  chat(worker, 'Check the west dock scans', 5, {
    parentId: quoting,
    addressable: false,
    transport: 'task',
    source: 'worker',
  }),
  chat('June:107', 'Returns policy for the pop-up', 96, { transport: 'imsg' }),
  chat('Ellis:108', 'Monday planning notes', day + 3),
  chat('Theo:109', 'Regional carrier contract renewal', day + 55),
  chat(digest, 'Morning brief', 0, { ...morning, createdAt: new Date(briefAt).toISOString() }),
  chat('Ellis:111', 'Morning brief', day, {
    ...morning,
    createdAt: new Date(briefAt - day * minute).toISOString(),
    inbox: 'archived',
  }),
  chat('Mira:112', 'Inventory watch', 0, {
    ...job,
    scheduleId: 'inventory-watch',
    createdAt: new Date(stockAt).toISOString(),
  }),
  chat('June:113', 'April returns audit', day * 8, { inbox: 'archived' }),
  chat('Ellis:114', 'Check carrier receipts', day * 3, { transport: 'task', source: 'task', activity: 'working' }),
  chat('Mira:115', 'Overnight reconciliation', day * 2, { transport: 'task', source: 'task', activity: 'unanswered' }),
];

// Every visible count and filter points at the same records the inspector displays.
function checks(turnId: string, queries: string[], count: number, failures: number[] = []): ToolCall[] {
  return Array.from({ length: count }, (_, i) => {
    const failed = failures.includes(i);
    const query = queries[i % queries.length];
    const ref = 'WH-' + (4200 + i);
    const entryId = Number(turnId) * 100 + i;
    const id = String(entryId);
    return {
      id,
      callId: 'check-' + id,
      entryId,
      turnId,
      afterMessageId: turnId + ':0',
      name: query,
      input: { query: ref, source: 'North dock', includeHistory: true },
      status: failed ? 'failed' : 'completed',
      output: failed
        ? 'The request timed out after 15 seconds. No response was recorded.'
        : { reference: ref, matches: 1, record: query.replaceAll('_', ' '), location: 'North dock' },
    };
  });
}

// 42 status queries, six lookups in the receipt log, then checks in pairs and batches of three.
const timeouts = [1, 9, 14, 18, 28, 39];
const receipt = (i: number) => 'WH-' + (4200 + i);
const audit = checks('1', ['delivery_status'], 83, timeouts).map((call, i) => {
  const start = i < 42 ? i : i < 48 ? timeouts[i - 42] : i < 69 ? (i - 48) * 2 : (i - 69) * 3;
  const count = i < 48 ? 1 : i < 69 ? 2 : 3;
  const name = i < 42 ? call.name : i < 48 ? 'find_receipt' : i < 69 ? 'match_recipient' : 'check_duplicates';
  const references = Array.from({ length: count }, (_, offset) => receipt(start + offset));
  const input = {
    query: references.join(', '),
    report: 'Daily dispatch',
    source: i < 42 ? 'Confirmation service' : 'Delivery log',
  };
  const output =
    call.status === 'failed'
      ? call.output
      : { receipts: references.map((reference) => ({ reference, delivered: 1 })), duplicates: 0 };
  return { ...call, name, input, output };
});
const quotes = checks('2', ['read_rate_sheet', 'compare_routes', 'check_surcharge'], 12);
quotes[11] = { ...quotes[11], status: 'running', output: undefined, progress: 'Reading the updated fuel surcharge.' };
const calls: Record<string, ToolCall[]> = {
  [delivery]: audit,
  [quoting]: quotes,
  [worker]: checks('3', ['read_scan', 'compare_weight'], 8),
  [digest]: checks('4', ['list_deliveries', 'read_pickups'], 17),
  'Mira:112': checks('5', ['count_cases', 'match_location'], 21),
  'Mira:115': [{ ...checks('6', ['check_manifest'], 1)[0], status: 'unavailable', output: undefined }],
};

const input = (text: string) => ({ text, role: 'user', provenance: 'user' as const });
const reply = (text: string) => ({ text, role: 'assistant', provenance: 'agent' as const });
const notes = (...steps: string[]) => steps.map((thinking) => ({ ...reply(''), thinking }));
const task = (text: string) => ({ ...input(text), provenance: 'runtime' as const });
const records: Record<string, Omit<ChatMessage, 'id' | 'at'>[]> = {
  [delivery]: [
    input('Can you check yesterday’s report deliveries? I’m seeing six timeouts.'),
    reply(
      'The dashboard shows 36 confirmations for 42 recipients. I’ll check the receipt log before resending anything.'
    ),
    input('Did everyone get exactly one copy?'),
    ...notes(
      'Read the delivery log',
      'Check the receipt format',
      'Find receipts for the six timeouts',
      'Check for duplicate deliveries',
      'Verify the final delivery count'
    ),
    reply(
      '**Yes. All 42 recipients got one copy each.**\n\nThe six missing receipts came in after the confirmation service timed out. I matched them to the original delivery log.\n\nThe resend queue is empty.'
    ),
  ],
  [quoting]: [
    input('Compare the two Friday quotes for 18 pallets. Include the liftgate fee.'),
    ...notes('Read both rate sheets', 'Check the pallet weights', 'Confirm liftgate pricing'),
    reply(
      'Harbor Freightline quoted **$1,260** including the liftgate. Pine Coast quoted **$1,180** before fuel. I’m checking the updated surcharge before I recommend one.'
    ),
  ],
  [question]: [
    input('Find two pickup options for the Friday order.'),
    reply(
      'The carrier has two openings at the north dock. Both cost the same.\n\n- **9–11 AM** gives the crew time to repack.\n- **1–3 PM** lets them finish the other orders first.'
    ),
    input('Can we use the west dock instead?'),
  ],
  [worker]: [
    task('Verify the scan records for the 18 pallets in the Friday quote.'),
    reply(
      'All 18 pallet IDs match. The combined weight is **6,840 lb**. The two scans with duplicate timestamps belong to different pallets.'
    ),
  ],
  [digest]: [
    task('Prepare the morning brief for the warehouse lead.'),
    reply(
      '**Morning brief**\n\nAll 42 reports arrived. One pickup window needs your decision. The next truck is due at the north dock at 2 PM.'
    ),
  ],
  'Ellis:111': [
    task('Prepare the morning brief for the warehouse lead.'),
    reply(
      'The south dock reopened at 7 AM. Three returns are ready for inspection and the Friday quotes are due tomorrow.'
    ),
  ],
  'Mira:112': [
    task('Compare warehouse counts with the packing list.'),
    reply(
      'The floor count is **312 cases**, six above the packing list. I traced the difference to a late return in bay 4.'
    ),
  ],
  'Mira:105': [
    input('Does the packing list match what we have on the floor?'),
    reply('The list shows **306 cases**. The team counted **312** at close.'),
    input('Which bay is off?'),
    reply('Bay 4. The other three bays match. I found a second scan for the afternoon van just after the list closed.'),
    input('Can you check whether that scan is a duplicate?'),
    ...notes('Compare the two scan IDs', 'Check carton labels against the driver’s return slip'),
    reply(
      'They’re different scans. The first one logged the van arriving empty. The second logged **six returned cases** on the same trip.'
    ),
    input('Show me the count by bay before I close this out.'),
    {
      ...reply('**All 312 cases are accounted for.** The return explains the entire difference.'),
      details: {
        label: 'Packing list and floor counts',
        text: '- Bay 1 — 74 listed, 74 counted\n- Bay 2 — 88 listed, 88 counted\n- Bay 3 — 66 listed, 66 counted\n- Bay 4 — 78 listed, 84 counted',
      },
    },
    input('Draft a handoff for the morning crew.'),
    reply(
      '**Morning handoff**\n\nThe six cases on the blue pallet in bay 4 came back on the afternoon van. The driver signed the return slip after the packing list closed.\n\nPlease scan the pallet into returns before the first pickup. Leave the original packing list unchanged.'
    ),
  ],
  'June:107': [
    input('Draft a short returns policy for the weekend pop-up.'),
    reply(
      'Bring your receipt and the unused item to the booth by Sunday at 5 PM. After Sunday, you can return it at our main store within 30 days.'
    ),
  ],
  'Ellis:108': [
    input('What do we need for Monday’s planning meeting?'),
    reply(
      'Bring the weekly route plan, the two carrier quotes and the April returns count. June will walk through the new pickup windows.'
    ),
  ],
  'Theo:109': [
    input('When can we change the terms for the next quarter?'),
    reply('Send proposed changes by **June 1**. The notice period is 30 days before the July renewal.'),
  ],
  'June:113': [
    input('Please reconcile the April returns.'),
    reply('All 32 returns are accounted for. Two were exchanges and 30 were refunds.'),
  ],
  'Ellis:114': [
    task('Check the weekly receipt log for gaps.'),
    reply('The first three routes match. I’m checking the remaining signatures.'),
  ],
  'Mira:115': [
    task('Reconcile the last overnight transfer.'),
    { ...reply(''), error: 'The manifest was unavailable. No reconciliation was recorded.' },
  ],
};

export function fixture(chat: Chat): Snapshot {
  const toolCalls = calls[chat.id] ?? [];
  const first = toolCalls[0]?.afterMessageId;
  const messages = (records[chat.id] ?? []).map((m, i) => ({
    ...m,
    id: i === (chat.id === delivery ? 2 : 0) && first ? first : chat.id + ':' + i,
    at: Date.parse(chat.createdAt) + i * 42_000,
  }));
  return {
    chat,
    messages,
    toolCalls,
    running: chat.activity === 'working',
    queued: 0,
    partial: '',
    tools: [],
    error: null,
    demo: true,
    background: false,
  };
}
