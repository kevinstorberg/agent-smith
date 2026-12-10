import type { ChatMessagePage, ChatRoomDetail } from '../api';

export function messagePage(detail: ChatRoomDetail): ChatMessagePage {
  const items = [...detail.messages].reverse().slice(0, 20);
  const total = Math.max(detail.messages.length, detail.has_more ? 21 : 0);
  return {
    room: detail.room,
    items,
    total,
    next_after_id: detail.last_message_id,
    next_before_id: items.at(-1)?.id ?? null,
    has_more: total > 20,
  };
}
