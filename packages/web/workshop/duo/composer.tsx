import { useRef, useState, type RefObject } from 'react';
import { LockKeyhole, Mic } from 'lucide-react';
import { Composer as MessageComposer } from '../../src/components/composer';
import { Button } from '../../src/components/ui/button';
import type { Chat } from '../../src/lib/contracts';

export type Draft = { text: string; files: string[] };
export const empty: Draft = { text: '', files: [] };
export function Composer({
  field: externalField,
  chat,
  draft,
  change,
  submit,
  stop,
  openParent,
  offline,
}: {
  field?: RefObject<HTMLTextAreaElement | null>;
  chat: Chat;
  draft: Draft;
  change(next: Draft): void;
  submit(): void;
  stop(): void;
  openParent(id: string): void;
  offline: boolean;
}) {
  const [dictating, dictate] = useState(false);
  const ownField = useRef<HTMLTextAreaElement>(null);
  const field = externalField ?? ownField;
  if (chat.parentId || chat.addressable === false)
    return (
      <div className="duo-locked">
        <LockKeyhole size={16} />
        {chat.parentId ? 'Read-only worker conversation' : 'Read-only scheduled run'}
        {chat.parentId && <button onClick={() => openParent(chat.parentId!)}>Open parent</button>}
      </div>
    );
  return (
    <MessageComposer
      field={field}
      agent={chat.agent}
      busy={chat.activity === 'working'}
      text={draft.text}
      files={draft.files.map((name) => ({ name, data: '', mimeType: 'text/plain' }))}
      setText={(text) => {
        dictate(false);
        change({ ...draft, text });
      }}
      attach={(files) => change({ ...draft, files: [...draft.files, ...Array.from(files, (f) => f.name)] })}
      remove={(index) => change({ ...draft, files: draft.files.filter((_, n) => n !== index) })}
      send={submit}
      sendDisabled={offline || dictating}
      stop={stop}
      microphone={
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Preview dictation"
          title="Preview dictation with sample text"
          aria-pressed={dictating}
          onClick={() => dictate(!dictating)}
        >
          <Mic />
        </Button>
      }
      hint={
        dictating && (
          <div className="duo-dictation">
            <span>Sample dictation</span>
            <button type="button" onClick={() => dictate(false)}>
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                change({
                  ...draft,
                  text: 'Can you check the latest update and flag anything that needs my attention?',
                });
                dictate(false);
                field.current?.focus();
              }}
            >
              Insert sample
            </button>
          </div>
        )
      }
    />
  );
}
