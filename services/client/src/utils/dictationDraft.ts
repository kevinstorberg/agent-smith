import type { SpeechResultEvent } from '../types/speechRecognition';

export class DictationDraft {
  value: string;
  private interimStart: number | null = null;
  private consumed = new Set<number>();
  private interimIndices: number[] = [];

  constructor(value: string) {
    this.value = value;
  }

  edit(value: string) {
    if (value === this.value) return;
    // Once edited, those words belong to the user, including any interim speech.
    this.interimIndices.forEach((index) => this.consumed.add(index));
    this.interimIndices = [];
    this.interimStart = null;
    this.value = value;
  }

  update(
    event: SpeechResultEvent,
    maxLength: number,
  ): { value: string } | { overflow: string } {
    const parts = Array.from(event.results)
      .map((result, index) => ({
        index,
        final: result.isFinal,
        text: result[0].transcript.trim(),
      }))
      .filter((part) => !this.consumed.has(part.index));
    const base = this.value.slice(0, this.interimStart ?? this.value.length);
    const join = (left: string, right: string) =>
      left + (left && right && !/\s$/.test(left) ? ' ' : '') + right;
    const spoken = parts
      .map((part) => part.text)
      .filter(Boolean)
      .join(' ');
    const next = join(base, spoken);
    if (next.length > maxLength) return { overflow: spoken };
    const finals = parts.filter((part) => part.final);
    finals.forEach((part) => this.consumed.add(part.index));
    const committed = join(
      base,
      finals
        .map((part) => part.text)
        .filter(Boolean)
        .join(' '),
    );
    this.interimIndices = parts
      .filter((part) => !part.final)
      .map((part) => part.index);
    this.interimStart = this.interimIndices.length ? committed.length : null;
    this.value = next;
    return { value: next };
  }
}
