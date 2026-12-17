import type { Meta, StoryObj } from '@storybook/react-vite';
import { useLayoutEffect, useRef, useState } from 'react';
import { AudioLines, FileText, Video, Search, Sparkles } from 'lucide-react';
import {
  AgentBudgets,
  AlertEditor,
  BudgetScreen,
  LimitEditor,
  type AgentBudget,
  type Alerts,
  type BudgetEditor,
} from '../src/components/budgets';
import { AgentWork, WorkCost, type WorkItem } from '../src/components/usage-work';
import { ProfileMenu } from '../src/components/profile-menu';
import { UsageScreen, UsageBreakdown, UsageSummary, type UsagePeriod, type UsageReport } from '../src/components/usage';
import { Workspace } from './duo/workspace';
import { Portrait } from './duo/portrait';

const profile = {
  name: 'Taylor Morgan',
  connected: true,
  email: 'taylor@example.com',
  avatar: (
    <span className="profile-avatar" aria-hidden="true">
      TM
    </span>
  ),
};

function week(label: string, factor: number, company: boolean, dates: [string, string]): UsagePeriod {
  const charges = [
    {
      agent: 'Ellis',
      titles: ['Delivery exceptions', 'Regional volume forecast'],
      requests: 1435,
      inference: [1830, 2640, 1210, 3200, 1860, 824, 472],
      search: [440, 160, 215, 344, 124, 76, 108],
      audio: [80, 0, 42, 64, 437, 25, 16],
    },
    {
      agent: 'June',
      titles: ['Warehouse walkthrough', 'Scheduling a pickup'],
      requests: 982,
      inference: [760, 650, 440, 620, 1380, 410, 630],
      search: [144, 380, 108, 180, 340, 142, 88],
      audio: [248, 300, 624, 210, 80, 16, 140],
    },
  ];
  if (company)
    charges.push(
      {
        agent: 'Theo',
        titles: ['Freight rate comparison', 'Carrier renewal brief'],
        requests: 1276,
        inference: [942, 1382, 810, 1230, 750, 230, 645],
        search: [92, 612, 316, 843, 460, 188, 335],
        audio: [525, 208, 125, 864, 640, 115, 420],
      },
      {
        agent: 'Mira',
        titles: ['Weekly inventory review', 'Returns audit'],
        requests: 638,
        inference: [510, 872, 170, 645, 512, 110, 250],
        search: [145, 215, 223, 75, 650, 326, 120],
        audio: [30, 220, 235, 450, 187, 75, 36],
      }
    );
  const scale = (charge: number) => Math.round(charge * factor);
  function service(name: string, key: 'inference' | 'search' | 'audio') {
    return { name, dailyCents: charges[0][key].map((_, i) => charges.reduce((n, row) => n + scale(row[key][i]), 0)) };
  }
  const services = [service('Inference', 'inference'), service('Web search', 'search'), service('Audio', 'audio')];
  const agents = charges.map(({ agent, titles, requests, inference, search, audio }) => {
    const work = titles.map((title, i): WorkItem => {
      const cents = (daily: number[]) => (i ? daily.slice(0, 3) : daily.slice(3)).reduce((n, d) => n + scale(d), 0);
      return {
        id: agent + i,
        title,
        delivered: dates[i],
        ...(agent === 'June'
          ? { kind: 'Video', icon: <Video />, description: i ? '2m 12s' : '1m 34s' }
          : { kind: 'Report', icon: <FileText /> }),
        costs: [
          { label: 'Inference', detail: 'Drafting and review', cents: cents(inference), icon: <Sparkles /> },
          { label: 'Web search', detail: 'Source research', cents: cents(search), icon: <Search /> },
          { label: 'Audio', detail: 'Spoken summary', cents: cents(audio), icon: <AudioLines /> },
        ],
      };
    });
    const cents = work.flatMap((item) => item.costs).reduce((n, cost) => n + cost.cents, 0);
    return { agent, requests: scale(requests), cents, work };
  });
  return { label, services, agents };
}

function example(company: boolean): UsageReport {
  return {
    role: company ? 'Admin' : 'Manager',
    scope: company ? 'Entire company' : 'Operations team',
    updated: '9:42 AM',
    periods: [
      week('Dec 7–13, 2026', 1, company, ['Dec 13, 2026', 'Dec 9, 2026']),
      week('Nov 30 – Dec 6, 2026', 0.82, company, ['Dec 6, 2026', 'Dec 2, 2026']),
    ],
  };
}

type PreviewProps = {
  role: 'Member' | 'Manager' | 'Admin';
  start?: 'Conversation' | 'Usage' | 'Budgets';
  editor?: BudgetEditor;
  appearance?: 'System' | 'Light' | 'Dark';
};

const sampleBudgets: AgentBudget[] = [
  { agent: 'Ellis', spent: 51230, limit: { cents: 80000, pause: true } },
  { agent: 'Theo', spent: 42820, limit: { cents: 50000, pause: false } },
  { agent: 'June', spent: 23740, limit: { cents: 40000, pause: true } },
  { agent: 'Mira', spent: 10660 },
];
const portrait = (name: string) => <Portrait name={name} />;

function Preview({ role, start = 'Conversation', editor, appearance = 'System' }: PreviewProps) {
  const [show, setShow] = useState(start !== 'Conversation');
  const [limit, saveCompany] = useState({ cents: 200000, pause: true });
  const [agents, setAgents] = useState(sampleBudgets);
  const [alerts, saveAlerts] = useState<Alerts>({
    email: 'finance@example.com',
    channel: 'budget-alerts',
    rules: [50, 80, 90, 100].map((percent) => ({ percent, email: true, slack: percent >= 80 })),
  });
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const report = role !== 'Member' && show ? example(role === 'Admin') : undefined;
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    node.showModal();
    return () => {
      node.close();
      trigger.current?.focus();
    };
  }, [show, role]);
  return (
    <>
      <Workspace
        appearance={appearance}
        profile={
          <ProfileMenu
            ref={trigger}
            profile={profile}
            access={role === 'Member' ? { role } : { role, openAdmin: () => setShow(true) }}
          />
        }
      />
      {report && (
        <dialog ref={dialog} aria-label="Admin" className="usage-preview" onCancel={() => setShow(false)}>
          <div className="duo" data-appearance={appearance}>
            <UsageScreen
              key={role}
              profile={profile}
              report={report}
              portrait={portrait}
              startOnBudgets={start === 'Budgets'}
              budgets={
                <BudgetScreen
                  month="December 2026"
                  reset="Jan 1"
                  portrait={portrait}
                  initialEditor={editor}
                  agents={agents.filter(({ agent }) => report.periods[0].agents.some((row) => row.agent === agent))}
                  admin={
                    role === 'Admin'
                      ? {
                          limit,
                          projected: 234232,
                          alerts,
                          channels: ['budget-alerts', 'finance', 'operations'],
                          saveCompany,
                          saveAlerts,
                          saveAgent: (name, next) =>
                            setAgents(agents.map((row) => (row.agent === name ? { ...row, limit: next } : row))),
                        }
                      : undefined
                  }
                />
              }
              close={() => setShow(false)}
            />
          </div>
        </dialog>
      )}
    </>
  );
}

export default {
  title: 'Dispatch/Profile and usage',
  component: Preview,
  subcomponents: {
    ProfileMenu,
    UsageSummary,
    UsageBreakdown,
    UsageScreen,
    AgentWork,
    WorkCost,
    BudgetScreen,
    AgentBudgets,
    LimitEditor,
    AlertEditor,
  },
  argTypes: {
    role: { control: 'inline-radio', options: ['Member', 'Manager', 'Admin'] },
    appearance: { control: 'inline-radio', options: ['System', 'Light', 'Dark'] },
    start: { control: false },
    editor: { control: false },
  },
} satisfies Meta<typeof Preview>;
type Story = StoryObj<typeof Preview>;

export const Member: Story = { args: { role: 'Member' } };
export const Manager: Story = { args: { role: 'Manager' } };
export const Admin: Story = { args: { role: 'Admin' } };
export const TeamUsage: Story = { args: { role: 'Manager', start: 'Usage' } };
export const CompanyUsage: Story = { args: { role: 'Admin', start: 'Usage' } };
export const TeamBudgets: Story = { args: { role: 'Manager', start: 'Budgets' } };
export const BudgetsAndAlerts: Story = { args: { role: 'Admin', start: 'Budgets' } };
export const CompanyBudget: Story = { args: { role: 'Admin', start: 'Budgets', editor: { kind: 'company' } } };
export const AgentBudgetSettings: Story = {
  args: { role: 'Admin', start: 'Budgets', editor: { kind: 'agent', agent: 'Theo' } },
};
export const BudgetAlerts: Story = { args: { role: 'Admin', start: 'Budgets', editor: { kind: 'alerts' } } };

const sample = example(true).periods[0];
const part: Story = {
  args: { role: 'Admin' },
  parameters: { controls: { exclude: ['role'] } },
  decorators: [
    (Story, { args }) => (
      <div className="duo" data-appearance={args.appearance}>
        <main className="usage">
          <div className="usage-scroll">
            <div className="usage-content">
              <Story />
            </div>
          </div>
        </main>
      </div>
    ),
  ],
};

export const ServiceTotals: Story = { ...part, render: () => <UsageSummary period={sample} /> };

export const Breakdown: Story = {
  ...part,
  render: () => <UsageBreakdown agents={sample.agents} portrait={(name) => <Portrait name={name} />} />,
};

const agent = sample.agents[1];
function WorkPreview() {
  const [id, select] = useState<string>();
  const item = agent.work?.find((row) => row.id === id);
  if (item)
    return (
      <>
        <nav className="work-path">
          <button onClick={() => select(undefined)}>{agent.agent}</button>
        </nav>
        <WorkCost item={item} />
      </>
    );
  return (
    <AgentWork
      usage={agent}
      portrait={<Portrait name={agent.agent} />}
      scope="Entire company"
      period={sample.label}
      open={select}
    />
  );
}

export const DeliveredWork: Story = { ...part, render: () => <WorkPreview /> };
export const CostBreakdown: Story = { ...part, render: () => <WorkCost item={agent.work![0]} /> };
