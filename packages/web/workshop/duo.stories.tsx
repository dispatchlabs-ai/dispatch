import type { Meta, StoryObj } from '@storybook/react-vite';
import { INITIAL_VIEWPORTS } from 'storybook/viewport';
import { useState } from 'react';
import { ThinkingSummary } from '../src/components/thinking-summary';
import { ToolActivity } from '../src/components/tool-trace';
import { MessageResponse } from '../src/components/ai-elements/message';
import { Inspector, MessageFooter, type InspectorView } from '../src/components/review';
import { Workspace, type Presentation } from './duo/workspace';
import { Activity, Notes, Transcript, timeline } from '../src/components/transcript';
import { Portrait } from './duo/portrait';
import { InspectPanel } from '../src/components/conversation-shell';
import { Composer, type Draft } from './duo/composer';
import { delivery, conversations, fixture, question, quoting, worker, digest } from './duo/examples';

const meta = {
  title: 'Dispatch/Duo',
  component: Workspace,
  parameters: { layout: 'fullscreen', controls: { include: ['appearance', 'disconnected'] } },
  args: { appearance: 'System' },
  argTypes: {
    appearance: { control: 'inline-radio', options: ['System', 'Light', 'Dark'] },
    disconnected: { control: 'boolean' },
  },
} satisfies Meta<typeof Workspace>;
export default meta;
type Story = StoryObj<typeof meta>;

export const DeliveryReview: Story = { args: { start: delivery } };
export const SharedHistory: Story = { args: { start: digest } };
export const Phone: Story = {
  args: { start: delivery },
  parameters: { viewport: { options: { iphone13: INITIAL_VIEWPORTS.iphone13 } } },
  globals: { viewport: { value: 'iphone13', isRotated: false } },
};
export const ActivityComparison: Story = {
  parameters: { controls: { disable: true } },
  render: () => <ActivityExample compare />,
};
export const FailedCalls: Story = { args: { start: delivery, initialInspector: 'Errors' } };
export const NeedsInput: Story = { args: { start: question } };
export const Working: Story = { args: { start: quoting } };
export const ReadOnlyWorker: Story = { args: { start: worker } };
export const Reconnecting: Story = {
  args: {
    start: delivery,
    disconnected: true,
    draft: { text: 'Could you save the receipts with today’s closing notes?', files: ['closing-notes.md'] },
  },
};
export const ScheduleHistory: Story = { args: { start: digest, initialSheet: 'Schedules' } };
export const LongConversation: Story = { args: { start: 'Mira:105' } };
export const NewConversation: Story = { args: { initialSheet: 'New conversation' } };
export const NightShift: Story = { args: { start: delivery, appearance: 'Dark', initialInspector: 'Notes' } };

function ActivityExample({ appearance, compare }: Presentation & { compare?: boolean }) {
  const snapshot = fixture(conversations[0]);
  const [view, setView] = useState<InspectorView>();
  const block = timeline(snapshot).find((item) => item.work.steps.length)!;
  const candidate = (
    <div className={compare ? 'duo' : 'duo duo-sample'} data-appearance={appearance}>
      {compare ? (
        <Transcript
          portrait={(name) => <Portrait name={name} />}
          chat={snapshot.chat}
          rows={[block]}
          chats={conversations}
          inspect={setView}
          choose={() => {}}
        />
      ) : (
        <Activity {...block.work} inspect={setView} />
      )}
      {view && (
        <InspectPanel dock={false} close={() => setView(undefined)}>
          <Inspector
            key={view}
            snapshot={snapshot}
            chat={snapshot.chat}
            chats={conversations}
            initialView={view}
            renderNotes={(items) => <Notes items={items} />}
            onChoose={() => setView(undefined)}
            disabled={false}
          />
        </InspectPanel>
      )}
    </div>
  );
  if (!compare) return candidate;
  const answer = block.message!;
  return (
    <div className="duo-compare">
      <section>
        <h2>Previous activity</h2>
        <div className="message-list">
          <ToolActivity calls={block.work.calls} />
          <strong className="message-author">{snapshot.chat.agent}</strong>
          {block.work.steps.map((m) => (
            <div key={m.id}>
              <ThinkingSummary text={m.thinking!} />
              <MessageFooter text="" at={m.at} />
            </div>
          ))}
          <MessageResponse>{answer.text}</MessageResponse>
          <MessageFooter text={answer.text} at={answer.at} />
        </div>
      </section>
      <section>
        <h2>Grouped activity</h2>
        {candidate}
      </section>
    </div>
  );
}
function ComposerExample({ appearance, disconnected }: Presentation) {
  const [draft, change] = useState<Draft>({ text: 'Please include the updated manifest.', files: ['manifest.csv'] });
  const [working, setWorking] = useState(true);
  return (
    <div className="duo duo-sample" data-appearance={appearance}>
      <Composer
        draft={draft}
        change={change}
        chat={{ ...conversations[0], activity: working ? 'working' : 'idle' }}
        submit={() => change({ text: '', files: [] })}
        offline={!!disconnected}
        openParent={() => {}}
        stop={() => setWorking(false)}
      />
    </div>
  );
}
export const ActivityRow: Story = {
  parameters: { controls: { include: ['appearance'] } },
  render: (args) => <ActivityExample {...args} />,
};
export const MessageComposer: Story = { render: (args) => <ComposerExample {...args} /> };
