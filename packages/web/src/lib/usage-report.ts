import type { UsagePeriod } from '../components/usage';
import type { WorkItem } from '../components/usage-work';

type Row = { agent: string; service: string; day: string; requests: number; micros: number; pending: number };
export type Activity = Row & { work: string; activity: string; delivered: boolean };
export type Snapshot = {
  today: string;
  start: string;
  rows: Row[];
  agents: string[];
  managedLimit?: number;
  settings?: {
    version: number;
    thresholds: number[];
    recipient: string;
    reset: string;
    projected: number | null;
    spent: number;
    limits: Record<string, number>;
  };
};

const serviceName = (id: string) =>
  (({ gateway: 'Inference', exa: 'Exa', elevenlabs: 'ElevenLabs' }) as Record<string, string>)[id] ?? id;
export const displayName = (key: string) =>
  key === '_unassigned' ? 'Unassigned' : key[0].toUpperCase() + key.slice(1);
export const cents = (micros: number) => Math.round(micros / 10000);
export const amount = (rows: Row[]) => cents(rows.reduce((n, row) => n + row.micros, 0));
const requests = (rows: Row[]) => rows.reduce((n, row) => n + row.requests, 0);
const pending = (rows: Row[]) => rows.reduce((n, row) => n + row.pending, 0);
const day = (iso: string, n: number) => new Date(Date.parse(iso) + 86400000 * n).toISOString().slice(0, 10);
export const dateLabel = (iso: string, options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }) =>
  new Date(iso).toLocaleDateString('en-US', { ...options, timeZone: 'UTC' });

export function weeks(data: Snapshot): (UsagePeriod & { week: string })[] {
  const monday = day(data.today, -((new Date(data.today).getUTCDay() + 6) % 7));
  const periods = [];
  for (let i = 0; i < 5; i++) {
    const week = day(monday, -7 * i),
      end = day(week, 6);
    if (end < data.start) break;
    const rows = data.rows.filter((r) => r.day >= week && r.day <= end);
    const agents = [...new Set([...data.agents, ...rows.map((r) => r.agent)])].map((key) => {
      const group = rows.filter((r) => r.agent === key);
      return {
        agent: displayName(key),
        cents: amount(group),
        requests: requests(group),
        canOpen: data.agents.includes(key),
      };
    });
    const services = [...new Set(rows.map((r) => r.service))].sort().map((key) => ({
      name: serviceName(key),
      totalCents: amount(rows.filter((r) => r.service === key)),
      dailyCents: Array.from({ length: 7 }, (_, n) =>
        amount(rows.filter((r) => r.service === key && r.day === day(week, n))),
      ),
    }));
    const unresolved = pending(rows);
    const notice = [
      !rows.length &&
        'No usage has been attributed to ' + (agents.length === 1 ? agents[0].agent : 'these agents') + ' this week.',
      unresolved > 0 && unresolved.toLocaleString('en-US') + ' requests await pricing or funding confirmation.',
      rows.some((r) => r.agent === '_unassigned') && 'Unassigned costs are included in the company total.',
      week < data.start && 'Coverage starts ' + dateLabel(data.start) + '.',
    ]
      .filter(Boolean)
      .join(' ');
    periods.push({
      week,
      label: dateLabel(week) + ' – ' + dateLabel(end),
      agents,
      services,
      notice,
      totalCents: amount(rows),
    });
  }
  return periods;
}

export function items(rows: Activity[]): WorkItem[] {
  const groups = new Map<string, Activity[]>();
  for (const row of rows) {
    const group = groups.get(row.work) ?? [];
    group.push(row);
    groups.set(row.work, group);
  }
  return Array.from(groups, ([id, group]) => {
    const delivered = group.some((r) => r.delivered);
    const kind = delivered ? 'Delivery' : group.some((r) => r.activity === 'slack') ? 'Slack activity' : 'Task';
    return {
      id,
      kind,
      title: kind + ' · ' + id.slice(0, 8),
      recorded: true,
      delivered: dateLabel(group[0].day),
      note: pending(group)
        ? 'Some requests are awaiting pricing.'
        : 'Includes the requests linked to this work in the selected week.',
      costs: [...new Set(group.map((row) => row.service))].map((key) => {
        const part = group.filter((r) => r.service === key);
        const count = requests(part);
        return {
          label: serviceName(key),
          detail: count.toLocaleString('en-US') + (count === 1 ? ' request' : ' requests'),
          cents: amount(part),
        };
      }),
    };
  });
}
