import type { Page } from '@playwright/test';
import type {
  SpeechRecognitionClient,
  SpeechResultEvent,
} from '../src/types/speechRecognition';
export type VoiceWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionClient;
  webkitSpeechRecognition?: new () => SpeechRecognitionClient;
  testRecognition?: SpeechRecognitionClient;
  testRecognitionAborted?: boolean;
};

export async function fakeSpeech(page: Page) {
  await page.addInitScript(() => {
    const target = window as VoiceWindow;
    target.SpeechRecognition = class implements SpeechRecognitionClient {
      continuous = false;
      interimResults = false;
      lang = '';
      onstart: (() => void) | null = null;
      onresult: ((event: SpeechResultEvent) => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      constructor() {
        target.testRecognition = this;
      }
      start() {
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {
        target.testRecognitionAborted = true;
      }
    };
  });
}

export async function speak(page: Page, text: string, final = true) {
  await page.evaluate(
    ({ transcript, isFinal }) => {
      (window as VoiceWindow).testRecognition!.onresult?.({
        resultIndex: 0,
        results: [{ isFinal, 0: { transcript } }],
      });
    },
    { transcript: text, isFinal: final },
  );
}
