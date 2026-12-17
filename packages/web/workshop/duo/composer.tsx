import { useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ArrowUp, FileText, LockKeyhole, Maximize2, Mic, Minimize2, Plus, Square, X } from 'lucide-react';
import { InputGroup, InputGroupTextarea } from '../../src/components/ui/input-group';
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
  const [expanded, expand] = useState(false);
  const [dictating, dictate] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const ownField = useRef<HTMLTextAreaElement>(null);
  const field = externalField ?? ownField;
  const busy = chat.activity === 'working';
  const hasDraft = !!(draft.text.trim() || draft.files.length);
  const stopping = busy && !hasDraft;
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
  }, [draft.text, expanded]);
  if (chat.parentId || chat.addressable === false) {
    return (
      <div className="duo-locked">
        <LockKeyhole size={16} />
        {chat.parentId ? 'Read-only worker conversation' : 'Read-only scheduled run'}
        {chat.parentId && <button onClick={() => openParent(chat.parentId!)}>Open parent</button>}
      </div>
    );
  }
  function send() {
    if (!hasDraft || offline || dictating) return;
    submit();
    expand(false);
    field.current?.focus();
  }
  const label = stopping ? 'Stop work' : busy ? 'Steer active work' : 'Send message';
  const icon = expanded ? 'Collapse message' : 'Expand message';
  return (
    <div className="duo-compose" data-expanded={expanded}>
      <input
        type="file"
        hidden
        multiple
        ref={file}
        aria-label="Choose attachments"
        onChange={(e) => {
          const names = Array.from(e.target.files ?? [], (f) => f.name);
          change({ ...draft, files: [...draft.files, ...names] });
          e.target.value = '';
        }}
      />
      {!!draft.files.length && (
        <div className="duo-files">
          {draft.files.map((name, i) => (
            <button
              key={i}
              className="duo-attachment"
              aria-label={'Remove ' + name}
              onClick={() => change({ ...draft, files: draft.files.filter((_, n) => i !== n) })}
            >
              <FileText size={16} />
              <span>{name}</span>
              <X size={14} />
            </button>
          ))}
        </div>
      )}
      <InputGroup>
        <Button
          size="icon"
          variant="ghost"
          aria-label="Attach files"
          title="Attach files"
          onClick={() => file.current?.click()}
        >
          <Plus />
        </Button>
        <InputGroupTextarea
          ref={field}
          rows={1}
          value={draft.text}
          aria-label="Message"
          placeholder={busy ? 'Steer active work…' : 'Message ' + chat.agent}
          onChange={(e) => {
            dictate(false);
            change({ ...draft, text: e.target.value });
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') expand(false);
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              !matchMedia('(pointer: coarse)').matches
            ) {
              e.preventDefault();
              send();
            }
          }}
        />
        {hasDraft || expanded ? (
          <Button
            size="icon"
            variant="ghost"
            aria-label={icon}
            title={icon}
            onClick={() => {
              expand(!expanded);
              field.current?.focus();
            }}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </Button>
        ) : (
          <Button
            size="icon"
            variant="ghost"
            title="Preview dictation with sample text"
            aria-label="Preview dictation"
            onClick={() => dictate(!dictating)}
            aria-pressed={dictating}
          >
            <Mic />
          </Button>
        )}
        <Button
          size="icon"
          className="duo-submit"
          aria-label={label}
          title={label}
          disabled={offline || dictating || (!hasDraft && !stopping)}
          onClick={stopping ? stop : send}
        >
          {stopping ? <Square fill="currentColor" /> : <ArrowUp />}
        </Button>
      </InputGroup>
      {dictating && (
        <div className="duo-dictation">
          <span>Sample dictation</span>
          <button onClick={() => dictate(false)}>Cancel</button>
          <button
            onClick={() => {
              change({ ...draft, text: 'Can you check the latest update and flag anything that needs my attention?' });
              dictate(false);
              field.current?.focus();
            }}
          >
            Insert sample
          </button>
        </div>
      )}
    </div>
  );
}
