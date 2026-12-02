import { NextRequest, NextResponse } from 'next/server'
import { requirePlatformAdmin } from '@/lib/platform-admin.server'
import { rateLimit } from '@/lib/rate-limiter'
import { DEFAULT_VOICE, cleanSetting } from '@/lib/ai-models'
import { checkLiveModel } from '@/lib/live-tutor/live-model-check.server'

export const dynamic = 'force-dynamic'
// One Live session of up to 20 seconds, plus connecting.
export const maxDuration = 30

/**
 * POST { model, voice? }: opens a short Gemini Live session with that model
 * and the voice tutor's real setup, and says whether spoken audio came back.
 * Nothing is saved.
 */
export async function POST(request: NextRequest) {
  const access = await requirePlatformAdmin()
  if (!access.ok) return access.response
  // Each test is a paid Gemini call.
  const limited = await rateLimit(request, 'tutor', access.context.adminId)
  if (limited) return limited

  const body = (await request.json().catch(() => null)) as { model?: unknown; voice?: unknown } | null
  const model = cleanSetting('liveModel', body?.model)
  if (!model.ok) return NextResponse.json({ error: model.error }, { status: 400 })
  if (!model.value) return NextResponse.json({ error: 'Type a model to test' }, { status: 400 })
  const voice = cleanSetting('liveVoice', body?.voice)
  if (!voice.ok) return NextResponse.json({ error: voice.error }, { status: 400 })

  const apiKey = process.env.GEMINI_API_KEY?.trim()
  if (!apiKey) return NextResponse.json({ error: 'GEMINI_API_KEY is not set on the server' }, { status: 503 })

  try {
    const result = await checkLiveModel({ apiKey, model: model.value.replace(/^models\//, ''), voice: voice.value ?? DEFAULT_VOICE })
    if (!result.ok) console.warn('Live model test failed', result.model, result.stage, result.error)
    return NextResponse.json(result)
  } catch (error) {
    console.error('POST /api/admin/ai-models/test-live', error)
    return NextResponse.json({ error: 'The test could not run' }, { status: 500 })
  }
}
