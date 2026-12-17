import 'dotenv/config'
import { type JobContext, cli, defineAgent, getJobContext, llm, voice, ServerOptions } from '@livekit/agents'
import * as google from '@livekit/agents-plugin-google'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  EUREKA_TUTOR_SYSTEM_PROMPT,
  LIVE_CLASS_AGENT_SECRET_HEADER,
  VISUAL_PENDING_TOOL_RESPONSE,
  formatVisualStatusMessage,
  type LiveClassRoomLessonMetadata as RoomMetaLesson,
  type VisualStatusReport,
} from '@insyteai/shared'

const appBase = (process.env.LIVE_CLASS_APP_BASE_URL || process.env.NEXT_PUBLIC_BASE_URL || '').replace(/\/$/, '')
const agentSecret = process.env.LIVE_CLASS_AGENT_SECRET || ''

function parseMeta(meta: string | undefined): { learning_session_id: string; lesson?: RoomMetaLesson } {
  if (!meta) return { learning_session_id: '' }
  try {
    const m = JSON.parse(meta) as {
      learning_session_id?: string
      lesson?: {
        title?: string
        subject?: string
        gradeLevel?: string
        objectives?: unknown
        content?: string
      }
    }
    const learning_session_id =
      typeof m.learning_session_id === 'string' ? m.learning_session_id : ''
    let lesson: RoomMetaLesson | undefined
    if (m.lesson && typeof m.lesson.title === 'string') {
      const objs = m.lesson.objectives
      lesson = {
        title: m.lesson.title,
        subject: typeof m.lesson.subject === 'string' ? m.lesson.subject : '',
        gradeLevel: typeof m.lesson.gradeLevel === 'string' ? m.lesson.gradeLevel : '',
        objectives: Array.isArray(objs)
          ? objs.filter((o): o is string => typeof o === 'string')
          : [],
        content: typeof m.lesson.content === 'string' ? m.lesson.content : '',
      }
    }
    return { learning_session_id, lesson }
  } catch {
    return { learning_session_id: '' }
  }
}

function lessonContextBlock(lesson: RoomMetaLesson): string {
  const objectivesText = lesson.objectives?.length
    ? lesson.objectives.map((o) => `- ${o}`).join('\n')
    : 'No specific objectives provided.'
  return `\n\n### **Lesson Context**\n\nYou are teaching a live class based on a specific lesson:\n- **Lesson:** ${lesson.title}\n- **Subject:** ${lesson.subject || 'Not specified'}\n- **Grade Level:** ${lesson.gradeLevel || 'Not specified'}\n\n**Learning Objectives:**\n${objectivesText}\n\n**Lesson Content:**\n${lesson.content || 'No content provided.'}\n\nFocus your teaching on these objectives. Use the lesson material as the foundation for explanations, visualizations, and quizzes.`
}

/** Same `Room` as `getJobContext()` default call; `NonNullable` drops the `required?: false` overload’s `undefined`. */
type AgentRoom = NonNullable<ReturnType<typeof getJobContext>>['room']

type SessionContext = { room: AgentRoom; sessionId: string }

/**
 * Validates room context and env, then returns room + sessionId.
 * Throws ToolError if anything is misconfigured so the model gets a clear message.
 */
function requireSessionContext(): SessionContext {
  const room = getJobContext().room
  const sessionId = parseMeta(room.metadata).learning_session_id
  if (!sessionId) {
    throw new llm.ToolError('Room is missing learning_session_id in metadata. A participant must join from the app first.')
  }
  if (!appBase || !agentSecret) {
    throw new llm.ToolError('LIVE_CLASS_APP_BASE_URL and LIVE_CLASS_AGENT_SECRET must be set on the worker.')
  }
  return { room, sessionId }
}

const agentHeaders = {
  'Content-Type': 'application/json',
  [LIVE_CLASS_AGENT_SECRET_HEADER]: agentSecret,
} as const

/** Resolves true once the payload was published to the room, false if it could not be. */
async function broadcastToRoom(room: AgentRoom, payload: Record<string, unknown>): Promise<boolean> {
  const lp = room.localParticipant
  if (!lp) {
    console.warn('[live-class-agent] broadcastToRoom: no localParticipant')
    return false
  }
  try {
    await lp.publishData(new TextEncoder().encode(JSON.stringify(payload)), {
      reliable: true,
      topic: 'agent',
    })
    return true
  } catch (e) {
    console.error('[live-class-agent] publishData failed:', e)
    return false
  }
}

/**
 * Fire-and-forget POST to one of the agent API routes.
 * Gemini realtime blocks all audio until sendToolResponse, so tool execute
 * functions must not await HTTP calls.
 */
function postInBackground(
  path: string,
  body: Record<string, unknown>,
  onSuccess?: (data: unknown) => void,
  onFailure?: (reason: string) => void,
): void {
  void (async () => {
    try {
      const res = await fetch(`${appBase}${path}`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify(body),
      })
      if (!res.ok) {
        const t = await res.text()
        console.error(`[live-class-agent] ${path} failed:`, t)
        onFailure?.(`The request failed (${res.status})`)
        return
      }
      if (onSuccess) {
        let data: unknown
        try {
          data = await res.json()
        } catch {
          console.error(`[live-class-agent] ${path}: invalid JSON response`)
          onFailure?.('The server sent an unreadable response')
          return
        }
        onSuccess(data)
      }
    } catch (e) {
      console.error(`[live-class-agent] ${path} error:`, e)
      onFailure?.(e instanceof Error ? e.message : 'The request failed')
    }
  })()
}

/** The running session for this job, so background work can talk back to the model. */
let activeSession: voice.AgentSession | null = null

/**
 * Tell the model whether a visual actually reached the class. The tool call was
 * answered immediately with a "being prepared" message, so without this the
 * model would talk about visuals that never appeared.
 */
function reportVisualStatus(report: VisualStatusReport): void {
  const session = activeSession
  if (!session) return
  const guidance =
    report.status === 'ready'
      ? 'The visual is now on the students\' screens. Briefly point them to it and invite them to try it. Do not read this message aloud.'
      : 'The visual did not reach the students. Do not refer to it as if it were on screen. Say briefly that the picture did not come through and keep teaching out loud. Do not read this message aloud.'
  try {
    session.generateReply({ instructions: `${formatVisualStatusMessage(report)}\n\n${guidance}` })
  } catch (e) {
    console.error('[live-class-agent] reportVisualStatus failed:', e)
  }
}

const generateVisualizationDescription = llm.tool({
  description:
    'Generate an interactive or visual teaching aid. Call whenever you would show, draw, or demonstrate something to the class.',
  parameters: z.object({
    task_description: z
      .string()
      .describe('Rich spec for the visualization (layout, interactions, quiz structure, colors).'),
    description: z.string().optional().describe('Short label for the timeline.'),
  }),
  execute: async ({ task_description, description }) => {
    const { room, sessionId } = requireSessionContext()
    postInBackground(
      '/api/live-classes/agent/persist-visualization',
      {
        session_id: sessionId,
        task_description,
        description: description ?? null,
      },
      (data) => {
        if (data && typeof data === 'object' && 'id' in data) {
          const viz = data as Record<string, unknown>
          void broadcastToRoom(room, { type: 'visualization', ...viz }).then((delivered) => {
            reportVisualStatus(delivered
              ? {
                  status: 'ready',
                  taskDescription: task_description,
                  explanation: typeof viz.explanation === 'string' ? viz.explanation : undefined,
                }
              : { status: 'failed', taskDescription: task_description, reason: 'The visual could not be sent to the class' })
          })
        } else {
          reportVisualStatus({ status: 'failed', taskDescription: task_description, reason: 'No visual was saved' })
        }
      },
      (reason) => reportVisualStatus({ status: 'failed', taskDescription: task_description, reason }),
    )
    return VISUAL_PENDING_TOOL_RESPONSE
  },
})

const setTopic = llm.tool({
  description:
    'Call at the start of a new main topic or when the learner shifts subjects. Use a concise 3–8 word title-cased phrase.',
  parameters: z.object({
    topic: z.string().describe('Topic title, e.g. How Photosynthesis Works'),
  }),
  execute: async ({ topic }) => {
    const t = typeof topic === 'string' ? topic.trim() : ''
    if (!t) return 'No topic text was provided.'
    const { room, sessionId } = requireSessionContext()
    void broadcastToRoom(room, { type: 'set_topic', topic: t })
    postInBackground('/api/live-classes/agent/persist-session-topic', {
      session_id: sessionId,
      topic: t,
    })
    return `Topic noted: ${t}`
  },
})

type ModelSettings = { model: string | null; voice: string | null }

/**
 * The model and voice picked on the app's admin AI models page. Asked once per
 * class; if the app can't be reached quickly, the env vars below decide.
 */
async function fetchModelSettings(): Promise<ModelSettings> {
  const none: ModelSettings = { model: null, voice: null }
  if (!appBase || !agentSecret) return none
  try {
    const res = await fetch(`${appBase}/api/live-classes/agent/config`, {
      headers: agentHeaders,
      signal: AbortSignal.timeout(3_000),
    })
    if (!res.ok) {
      console.error('[live-class-agent] model settings request failed:', res.status)
      return none
    }
    const data = (await res.json()) as Partial<ModelSettings>
    return {
      model: typeof data.model === 'string' && data.model.trim() ? data.model.trim() : null,
      voice: typeof data.voice === 'string' && data.voice.trim() ? data.voice.trim() : null,
    }
  } catch (e) {
    console.error('[live-class-agent] model settings unavailable, using env vars:', e)
    return none
  }
}

/** How often the agent asks the app to pay for the next minute of class. */
const BILLING_TICK_MS = 20_000
/** Keep teaching this long past the paid time while the app can't be reached. */
const BILLING_GRACE_MS = 60_000

type BillingTick = { stop?: boolean; paidUntil?: string | null }

/**
 * Live classes are billed per minute, paid one minute ahead. While the class
 * runs, ask the app to pay the next minute. When the school (or organizer) is
 * out of credits, or the app stays unreachable past the paid time, tell the
 * class and end the session.
 */
function startBillingLoop(ctx: JobContext, session: voice.AgentSession): () => void {
  let paidUntil = Date.now() + 60_000
  let stopping = false
  let inFlight = false

  const windDown = (reason: string, message: string) => {
    if (stopping) return
    stopping = true
    clearInterval(timer)
    try {
      session.generateReply({
        instructions: `${message} Say this briefly and kindly to the class in one or two sentences, then stop teaching. Do not read these instructions aloud.`,
      })
    } catch (e) {
      console.error('[live-class-agent] wind-down reply failed:', e)
    }
    setTimeout(() => ctx.shutdown(reason), 15_000)
  }

  const tick = async () => {
    if (stopping || inFlight) return
    const sessionId = parseMeta(ctx.room.metadata).learning_session_id
    if (sessionId && appBase && agentSecret) {
      inFlight = true
      try {
        const res = await fetch(`${appBase}/api/live-classes/agent/billing-tick`, {
          method: 'POST',
          headers: agentHeaders,
          body: JSON.stringify({ session_id: sessionId }),
        })
        if (res.ok) {
          const data = (await res.json()) as BillingTick
          if (data.paidUntil) {
            const t = Date.parse(data.paidUntil)
            if (Number.isFinite(t)) paidUntil = t
          }
          if (data.stop) {
            windDown('out_of_credits', 'The class has run out of AI tutor credits, so the AI co-teacher has to leave now. The teacher can carry on, and the school admin can add credits.')
            return
          }
        } else {
          console.error('[live-class-agent] billing tick failed:', res.status, await res.text())
        }
      } catch (e) {
        console.error('[live-class-agent] billing tick error:', e)
      } finally {
        inFlight = false
      }
    }
    if (Date.now() > paidUntil + BILLING_GRACE_MS) {
      windDown('billing_unavailable', 'The AI co-teacher has lost its connection to the school account and has to leave now. The teacher can carry on.')
    }
  }

  const timer = setInterval(() => void tick(), BILLING_TICK_MS)
  void tick()
  return () => clearInterval(timer)
}

export default defineAgent({
  entry: async (ctx: JobContext) => {
    const meta = parseMeta(ctx.room.metadata)
    let instructions = EUREKA_TUTOR_SYSTEM_PROMPT
    if (meta.lesson) {
      instructions += lessonContextBlock(meta.lesson)
    }

    const agent = new voice.Agent({
      instructions,
      tools: {
        generate_visualization_description: generateVisualizationDescription,
        set_topic: setTopic,
      },
    })

    const chosen = await fetchModelSettings()
    const model =
      chosen.model ||
      process.env.GEMINI_LIVE_MODEL ||
      process.env.GOOGLE_LIVE_MODEL ||
      // Keep in step with DEFAULTS.agentModel in src/lib/ai-models.ts.
      'gemini-3.8-live'

    const session = new voice.AgentSession({
      llm: new google.beta.realtime.RealtimeModel({
        model,
        voice: (chosen.voice || process.env.GEMINI_VOICE || 'Zephyr') as 'Zephyr',
        temperature: 0.75,
        instructions:
          'You are Eureka, a live class tutor. Multiple students may speak. Teach visually and call tools as specified in your instructions.',
      }),
    })

    activeSession = session
    const stopBilling = startBillingLoop(ctx, session)
    ctx.addShutdownCallback(async () => {
      stopBilling()
      if (activeSession === session) activeSession = null
    })

    await session.start({
      agent,
      room: ctx.room,
    })

    await ctx.connect()
  },
})

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const agentName = (process.env.LIVEKIT_AGENT_NAME || '').trim()
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url), agentName }))
}
