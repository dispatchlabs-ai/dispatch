import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowUp, LoaderCircle, Maximize2, Minimize2, Plus, Square } from 'lucide-react';
import { InputGroup, InputGroupTextarea } from './ui/input-group';
import { Button } from './ui/button';
import { FileChip } from './file-chip';
import type { AttachmentFile } from '@/lib/contracts';

interface ComposerProps {
  field?: RefObject<HTMLTextAreaElement | null>;
  agent: string;
  text: string;
  files: AttachmentFile[];
  setText(value: string): void;
  attach(files: FileList): void;
  remove(index: number): void;
  send(): void;
  stop(): void;
  busy: boolean;
  suspended?: boolean;
  stopDisabled?: boolean;
  sending?: boolean;
  stopping?: boolean;
  pending?: boolean;
  locked?: boolean;
  sendDisabled?: boolean;
  attachDisabled?: boolean;
  microphone?: ReactNode;
  hint?: ReactNode;
}

export function Composer({
  field: external,
  agent,
  text,
  files,
  setText,
  attach,
  remove,
  send,
  stop,
  busy,
  suspended,
  stopDisabled,
  sending,
  stopping,
  pending,
  locked,
  sendDisabled,
  attachDisabled,
  microphone,
  hint,
}: ComposerProps) {
  const [expanded, expand] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const ownField = useRef<HTMLTextAreaElement>(null);
  const field = external ?? ownField;
  const hasDraft = !!(text.trim() || files.length);
  const showStop = busy && (pending || !hasDraft);
  const sendLabel = suspended ? 'Send and resume work' : busy ? 'Steer active work' : 'Send message';
  const label = expanded ? 'Collapse message' : 'Expand message';
  const submit = () => {
    if (!hasDraft || pending || locked || sendDisabled) return;
    expand(false);
    field.current?.focus();
    send();
  };
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    const resize = () => {
      el.style.height = 'auto';
      el.style.height = el.scrollHeight + 'px';
    };
    resize();
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width !== el.clientWidth) {
        width = el.clientWidth;
        resize();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, expanded, field]);
  return (
    <form
      className="duo-compose"
      data-expanded={expanded}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <input
        type="file"
        multiple
        hidden
        aria-label="Select attachments"
        ref={file}
        onChange={(e) => {
          if (e.target.files?.length) attach(e.target.files);
          e.target.value = '';
        }}
      />
      {!!files.length && (
        <div className="duo-files">
          {files.map((item, i) => (
            <FileChip file={item} key={i} disabled={locked} remove={() => remove(i)} />
          ))}
        </div>
      )}
      <InputGroup>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Attach files"
          title="Attach files"
          disabled={locked || attachDisabled}
          onClick={() => file.current?.click()}
        >
          <Plus />
        </Button>
        <InputGroupTextarea
          ref={field}
          rows={1}
          value={text}
          disabled={locked}
          aria-label="Message"
          placeholder={busy && !suspended ? 'Steer active work…' : 'Message ' + agent}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && expanded) {
              e.preventDefault();
              expand(false);
            }
            if (
              e.key === 'Enter' &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229 &&
              !matchMedia('(hover: none) and (pointer: coarse)').matches
            ) {
              e.preventDefault();
              submit();
            }
          }}
        />
        {hasDraft || expanded ? (
          <Button
            variant="ghost"
            type="button"
            size="icon"
            aria-label={label}
            title={label}
            onClick={() => {
              expand(!expanded);
              field.current?.focus();
            }}
          >
            {expanded ? <Minimize2 /> : <Maximize2 />}
          </Button>
        ) : (
          microphone
        )}
        {/* Separate keys keep keyboard focus from carrying Send onto Stop. */}
        {showStop ? (
          <Button
            key="stop"
            type="button"
            size="icon"
            className="duo-submit"
            title="Stop"
            aria-label={stopping ? 'Stopping' : 'Stop'}
            disabled={stopDisabled || stopping || (locked && !pending)}
            onClick={stop}
          >
            <Square fill="currentColor" />
          </Button>
        ) : (
          <Button
            key="send"
            type="submit"
            size="icon"
            className="duo-submit"
            title={sendLabel}
            aria-label={sending ? 'Sending message' : sendLabel}
            disabled={locked || sendDisabled || !hasDraft}
          >
            {sending ? <LoaderCircle className="animate-spin" /> : <ArrowUp />}
          </Button>
        )}
      </InputGroup>
      {hint}
    </form>
  );
}
