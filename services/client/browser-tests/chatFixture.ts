import type { ChatMessage, ChatRoom, ChatMessagePage } from '../src/api';

const stamp = '2026-11-03T12:00:00Z';
export function chatRoom(overrides: Partial<ChatRoom> = {}): ChatRoom {
  return {
    id: 1,
    topic: 'Review release ownership',
    context: 'Keep the decision and next steps clear.',
    state: 'open',
    created_at: stamp,
    updated_at: stamp,
    closed_at: null,
    ...overrides,
  };
}

export function chatMessage(
  id: number,
  overrides: Partial<ChatMessage> = {},
): ChatMessage {
  return {
    id,
    room_id: 1,
    author: id % 2 ? 'codex' : 'user',
    body: `Message ${id}: Review the release ownership and security decisions. ${'Include clear next steps and supporting context. '.repeat(5)}`,
    created_at: stamp,
    ...overrides,
  };
}

export function chatPage(
  room: ChatRoom,
  messages: ChatMessage[],
  url?: URL,
): ChatMessagePage {
  const before = url?.searchParams.get('before_id');
  const offset = Number(url?.searchParams.get('offset') || 0);
  const bounded = messages
    .filter((message) => !before || message.id < Number(before))
    .toReversed();
  const items = bounded.slice(offset, offset + 20);
  return {
    room,
    items,
    total: bounded.length,
    next_after_id: items[0]?.id ?? 0,
    next_before_id: items.at(-1)?.id ?? null,
    has_more: offset + 20 < bounded.length,
  };
}
