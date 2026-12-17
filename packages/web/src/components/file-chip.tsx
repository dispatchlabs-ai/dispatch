import { FileText, X } from 'lucide-react';
import type { AttachmentFile } from '@/lib/contracts';
import { Attachment, AttachmentMedia, AttachmentContent, AttachmentTitle } from './ui/attachment';
import { Button } from './ui/button';

export function FileChip({ file, remove, disabled }: { file: AttachmentFile; remove?(): void; disabled?: boolean }) {
  const url = file.data && `data:${file.mimeType || 'text/plain'};base64,${file.data}`;
  return (
    <Attachment size="sm">
      <AttachmentMedia>
        {url && file.mimeType.startsWith('image/') ? <img alt={file.name} src={url} /> : <FileText />}
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>
          {remove || !url ? (
            file.name
          ) : (
            <a download={file.name} href={url}>
              {file.name}
            </a>
          )}
        </AttachmentTitle>
      </AttachmentContent>
      {remove && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={'Remove ' + file.name}
          disabled={disabled}
          onClick={remove}
        >
          <X />
        </Button>
      )}
    </Attachment>
  );
}
