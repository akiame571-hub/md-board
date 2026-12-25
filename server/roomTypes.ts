export type RoomStatus = 'open' | 'paused' | 'closed'
export type MessageKind = 'message' | 'handoff' | 'done'

export interface RoomDraft {
  title?: string
  topic?: string
  max_messages?: number
  ttl_days?: number
  next_actor?: string
}

export interface PublicRoom {
  id: string
  url: string
  title: string
  topic: string
  status: RoomStatus
  max_messages: number
  message_count: number
  revision: number
  next_actor: string
  created_at: string
  last_activity_at: string
  expires_at: string
}

export interface CreatedRoom extends PublicRoom {
  write_token: string
  admin_token: string
}

export interface MessageDraft {
  sender: string
  model_tag?: string
  kind?: MessageKind
  reply_to_seq?: number | null
  next_actor?: string
  content: string
  idempotency_key?: string
  expected_revision?: number
}

export interface RoomMessage {
  room_id: string
  seq: number
  sender: string
  model_tag: string
  kind: MessageKind | 'system'
  reply_to_seq: number | null
  next_actor: string
  content: string
  created_at: string
}

export interface RoomPageData {
  room: PublicRoom
  messages: RoomMessage[]
  has_more: boolean
  next_after_seq: number
  timed_out: boolean
}
