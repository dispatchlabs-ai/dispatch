import type { Meta, StoryObj } from '@storybook/react-vite';
import { useEffect, useRef, useState } from 'react';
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

function week(label: string, factor: number, company: boolean): UsagePeriod {
  const charges = [
    {
      agent: 'Ellis',
      customer: 'Harbor Supply',
      requests: 1435,
      inference: [1830, 2640, 1210, 3200, 1860, 824, 472],
      search: [440, 160, 215, 344, 124, 76, 108],
      audio: [80, 0, 42, 64, 437, 25, 16],
    },
    {
      agent: 'June',
      customer: 'Cedar Books',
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
        customer: 'Harbor Supply',
        requests: 1276,
        inference: [942, 1382, 810, 1230, 750, 230, 645],
        search: [92, 612, 316, 843, 460, 188, 335],
        audio: [525, 208, 125, 864, 640, 115, 420],
      },
      {
        agent: 'Mira',
        customer: 'Summit Paper',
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
  return {
    label,
    services: [service('Inference', 'inference'), service('Web search', 'search'), service('Audio', 'audio')],
    agents: charges.map(({ agent, customer, requests, inference, search, audio }) => ({
      agent,
      customer,
      requests: scale(requests),
      cents: [...inference, ...search, ...audio].reduce((n, cost) => n + scale(cost), 0),
    })),
  };
}

function example(company: boolean): UsageReport {
  return {
    role: company ? 'Admin' : 'Manager',
    scope: company ? 'Entire company' : 'Operations team',
    updated: '9:42 AM',
    periods: [week('Dec 7–13, 2026', 1, company), week('Nov 30 – Dec 6, 2026', 0.82, company)],
  };
}

type PreviewProps = {
  role: 'Member' | 'Manager' | 'Admin';
  start?: 'Conversation' | 'Usage';
  appearance?: 'System' | 'Light' | 'Dark';
};

function Preview({ role, start = 'Conversation', appearance = 'System' }: PreviewProps) {
  const [show, setShow] = useState(start === 'Usage');
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const report = role !== 'Member' && show ? example(role === 'Admin') : undefined;
  useEffect(() => {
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
              profile={profile}
              report={report}
              portrait={(name) => <Portrait name={name} />}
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
  subcomponents: { ProfileMenu, UsageSummary, UsageBreakdown, UsageScreen },
  argTypes: {
    role: { control: 'inline-radio', options: ['Member', 'Manager', 'Admin'] },
    appearance: { control: 'inline-radio', options: ['System', 'Light', 'Dark'] },
    start: { control: false },
  },
} satisfies Meta<typeof Preview>;
type Story = StoryObj<typeof Preview>;

export const Member: Story = { args: { role: 'Member' } };
export const Manager: Story = { args: { role: 'Manager' } };
export const Admin: Story = { args: { role: 'Admin' } };
export const TeamUsage: Story = { args: { role: 'Manager', start: 'Usage' } };
export const CompanyUsage: Story = { args: { role: 'Admin', start: 'Usage' } };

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
