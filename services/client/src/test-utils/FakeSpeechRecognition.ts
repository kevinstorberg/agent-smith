import { vi } from 'vitest';
import type {
  SpeechRecognitionClient,
  SpeechResultEvent,
} from '../types/speechRecognition';

export class FakeSpeechRecognition implements SpeechRecognitionClient {
  static instances: FakeSpeechRecognition[] = [];
  continuous = false;
  interimResults = false;
  lang = '';
  onstart: (() => void) | null = null;
  onresult: ((event: SpeechResultEvent) => void) | null = null;
  onerror: ((event: { error: string }) => void) | null = null;
  onend: (() => void) | null = null;
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn();
  constructor() {
    FakeSpeechRecognition.instances.push(this);
  }
  result(values: [string, boolean][], resultIndex = 0) {
    this.onresult?.({
      resultIndex,
      results: values.map(([transcript, isFinal]) => ({
        isFinal,
        0: { transcript },
      })),
    });
  }
}

export function installSpeechRecognition(prefixed = false) {
  FakeSpeechRecognition.instances = [];
  vi.stubGlobal(
    'SpeechRecognition',
    prefixed ? undefined : FakeSpeechRecognition,
  );
  vi.stubGlobal(
    'webkitSpeechRecognition',
    prefixed ? FakeSpeechRecognition : undefined,
  );
  vi.stubGlobal('isSecureContext', true);
}
