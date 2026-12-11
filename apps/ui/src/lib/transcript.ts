import type { StreamChunk } from '@factory/observability';

export function buildTranscript(chunks: readonly StreamChunk[]): StreamChunk[] {
  const entries: StreamChunk[] = [];
  for (const chunk of [...chunks].sort((a, b) => a.seq - b.seq)) {
    const previous = entries.at(-1);
    if (chunk.type === 'text' && previous?.type === 'text') {
      entries[entries.length - 1] = { ...previous, text: previous.text + chunk.text };
    } else {
      entries.push(chunk);
    }
  }
  return entries;
}

export function isNodeDone(chunks: readonly StreamChunk[]): boolean {
  return chunks.some(chunk => chunk.type === 'done');
}
