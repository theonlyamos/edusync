import { AccessToken, AgentDispatchClient, RoomAgentDispatch, RoomServiceClient } from 'livekit-server-sdk'
import type { LiveClassRoomLessonMetadata } from '@insyteai/shared/live-class'
import { env } from '@/lib/env'

export async function mintLiveKitParticipantToken(params: {
  roomName: string
  participantIdentity: string
  participantName?: string
  ttlSeconds?: number
}): Promise<string> {
  const { LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: apiSecret } = env()
  if (!apiKey || !apiSecret) {
    throw new Error('Missing LIVEKIT_API_KEY or LIVEKIT_API_SECRET')
  }

  const { roomName, participantIdentity, participantName, ttlSeconds = 3600 } = params

  const token = new AccessToken(apiKey, apiSecret, {
    identity: participantIdentity,
    name: participantName || participantIdentity,
    ttl: ttlSeconds,
  })

  token.addGrant({
    room: roomName,
    roomJoin: true,
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
  })

  return token.toJwt()
}

export function getLiveKitWsUrl(): string {
  const { LIVEKIT_URL, NEXT_PUBLIC_LIVEKIT_URL } = env()
  const url = LIVEKIT_URL || NEXT_PUBLIC_LIVEKIT_URL
  if (!url) throw new Error('Missing LIVEKIT_URL or NEXT_PUBLIC_LIVEKIT_URL')
  return url
}

/** Room Service API expects https host, not wss. */
export function getLiveKitHttpHost(): string {
  const url = getLiveKitWsUrl().trim()
  if (url.startsWith('wss://')) return `https://${url.slice(6)}`
  if (url.startsWith('ws://')) return `http://${url.slice(5)}`
  return url
}

/** Serialized into LiveKit room metadata for the live-class agent (lesson context). */
export type { LiveClassRoomLessonMetadata }

/**
 * Ensure the LiveKit room exists with metadata the agent reads (`learning_session_id`, optional `lesson`).
 * Create if missing; update metadata if the room already exists.
 */
export async function ensureLiveKitRoomSessionMetadata(
  roomName: string,
  learningSessionId: string,
  lesson?: LiveClassRoomLessonMetadata,
): Promise<void> {
  const { LIVEKIT_API_KEY: apiKey, LIVEKIT_API_SECRET: apiSecret, LIVEKIT_AGENT_NAME } = env()
  if (!apiKey || !apiSecret) return

  const host = getLiveKitHttpHost()
  const client = new RoomServiceClient(host, apiKey, apiSecret)
  const metadata = JSON.stringify({
    learning_session_id: learningSessionId,
    ...(lesson ? { lesson } : {}),
  })

  const agentName = (LIVEKIT_AGENT_NAME || '').trim()
  const agentDispatches =
    agentName.length > 0
      ? [new RoomAgentDispatch({ agentName, metadata: '' })]
      : undefined

  try {
    await client.createRoom({
      name: roomName,
      metadata,
      emptyTimeout: 600,
      maxParticipants: 50,
      ...(agentDispatches ? { agents: agentDispatches } : {}),
    })
  } catch {
    try {
      await client.updateRoomMetadata(roomName, metadata)
    } catch (e) {
      console.warn('[LiveKit] could not set room metadata (room may not exist yet):', e)
    }

    // Room already existed: createRoom did not run, so inline agent dispatches were not applied.
    if (agentName.length > 0) {
      try {
        const dispatchClient = new AgentDispatchClient(host, apiKey, apiSecret)
        await dispatchClient.createDispatch(roomName, agentName)
      } catch (e) {
        console.warn(
          '[LiveKit] could not create agent dispatch (agent may already be dispatched):',
          e,
        )
      }
    }
  }
}
