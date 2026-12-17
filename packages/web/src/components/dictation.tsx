import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff } from 'lucide-react';
import { Button } from './ui/button';

// Only offer dictation when the browser has an installed, on-device recognizer.
// Never fall back to a network speech service or download a language pack.
interface LocalSpeech {
  lang: string;
  processLocally: boolean;
  start(): void;
  abort(): void;
  onend: () => void;
  onerror: () => void;
  onresult: (e: { results: SpeechRecognitionResultList }) => void;
}
type Recognizer = {
  new (): LocalSpeech;
  available?(options: { langs: string[]; processLocally: true }): Promise<string>;
};
const speechWindow = window as Window & { SpeechRecognition?: Recognizer; webkitSpeechRecognition?: Recognizer };
const Speech = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
const lang = navigator.language;

export function Dictation({ insert, error }: { insert(text: string): void; error(message: string): void }) {
  const [enabled, setEnabled] = useState(false);
  const [listening, setListening] = useState(false);
  const active = useRef<LocalSpeech | null>(null);
  useEffect(() => {
    let mounted = true;
    if (Speech?.available && 'processLocally' in Speech.prototype) {
      void Speech.available({ langs: [lang], processLocally: true })
        .then((status) => {
          if (mounted) setEnabled(status === 'available');
        })
        .catch(() => {});
    }
    return () => {
      mounted = false;
      const session = active.current;
      active.current = null;
      session?.abort();
    };
  }, []);
  if (!enabled || !Speech) return null;
  function toggle() {
    const previous = active.current;
    if (previous) {
      active.current = null;
      previous.abort();
      setListening(false);
      return;
    }
    if (!Speech) return;
    const session = new Speech();
    session.lang = lang;
    session.processLocally = true;
    active.current = session;
    const finish = () => {
      active.current = null;
      setListening(false);
    };
    session.onresult = (e) => {
      if (active.current !== session) return;
      const text = e.results[0]?.[0]?.transcript.trim();
      finish();
      if (text) insert(text);
    };
    session.onend = () => {
      if (active.current === session) finish();
    };
    session.onerror = () => {
      if (active.current !== session) return;
      finish();
      error('On-device dictation unavailable. Check microphone access or type your message.');
    };
    try {
      session.start();
      setListening(true);
    } catch {
      session.onerror();
    }
  }
  const label = listening ? 'Cancel dictation' : 'Dictate on this device';
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      aria-label={label}
      title={label}
      aria-pressed={listening}
      onClick={toggle}
    >
      {listening ? <MicOff /> : <Mic />}
    </Button>
  );
}
