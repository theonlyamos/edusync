import { GoogleGenAI, type LiveServerMessage, type Session } from '@google/genai';
import { buildLiveConnectConfig, liveTokenRequestSchema } from './live-connect-config';

/**
 * Opens one short Gemini Live session with a model and our real voice tutor
 * setup (prompt, voice, proactive audio, search and every tutor tool), asks
 * for one spoken sentence, and reports whether audio came back.
 *
 * Used by the admin "Test" button on the AI models page, so a new Live model
 * can be checked before every student is switched to it. A test costs a
 * fraction of a cent.
 */

export type LiveModelCheck =
  | { ok: true; model: string; setupMs: number; firstAudioMs: number; toolCalls: string[] }
  | { ok: false; model: string; stage: 'connect' | 'setup' | 'reply'; error: string };

const DEFAULT_TIMEOUT_MS = 20_000;
const PROMPT = 'This is a quick connection check. Please say one short friendly sentence out loud.';

/** Gemini's close reasons can be long; keep what an admin needs to read. */
function shortReason(reason: unknown): string {
  const text = typeof reason === 'string' ? reason : reason instanceof Error ? reason.message : '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > 300 ? `${clean.slice(0, 300)}…` : clean;
}

export async function checkLiveModel(opts: {
  apiKey: string;
  model: string;
  voice: string;
  timeoutMs?: number;
  /** For tests. */
  client?: Pick<GoogleGenAI, 'live'>;
}): Promise<LiveModelCheck> {
  const { model, voice } = opts;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // The same setup a whiteboard voice tutor session gets: the largest tool set we send.
  const config = buildLiveConnectConfig(liveTokenRequestSchema.parse({ variant: 'tutor', whiteboard: true }), voice);
  // A test has nothing to resume.
  const { sessionResumption: _unused, ...setup } = config;
  void _unused;

  const ai = opts.client ?? new GoogleGenAI({ apiKey: opts.apiKey, httpOptions: { apiVersion: 'v1alpha' } });
  const started = Date.now();
  // 'connect' is only reported when connect() itself fails; until setupComplete we're in setup.
  let stage: 'setup' | 'reply' = 'setup';
  let setupMs = 0;
  let promptSentAt = 0;
  const toolCalls: string[] = [];
  let session: Session | null = null;

  return new Promise<LiveModelCheck>((resolve) => {
    let settled = false;
    const finish = (result: LiveModelCheck) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        session?.close();
      } catch {
        // Already closed.
      }
      resolve(result);
    };
    const fail = (error: string, at: 'connect' | 'setup' | 'reply' = stage) => finish({ ok: false, model, stage: at, error });

    const timer = setTimeout(() => {
      fail(
        stage === 'reply'
          ? `Connected, but no audio came back within ${Math.round(timeoutMs / 1000)} seconds.`
          : `No answer from Gemini within ${Math.round(timeoutMs / 1000)} seconds.`,
      );
    }, timeoutMs);

    const sendPrompt = (open: Session) => {
      if (promptSentAt) return;
      promptSentAt = Date.now();
      open.sendClientContent({ turns: [{ role: 'user', parts: [{ text: PROMPT }] }], turnComplete: true });
    };

    const onMessage = (message: LiveServerMessage) => {
      if (message.setupComplete && stage !== 'reply') {
        stage = 'reply';
        setupMs = Date.now() - started;
        // setupComplete can beat connect() resolving; then the prompt goes once the session is in hand.
        if (session) sendPrompt(session);
        return;
      }
      const calls = message.toolCall?.functionCalls ?? [];
      if (calls.length > 0) {
        for (const call of calls) if (call.name) toolCalls.push(call.name);
        // Answer every call so a model that waits on tools still goes on to speak.
        session?.sendToolResponse({
          functionResponses: calls.map((call) => ({ id: call.id, name: call.name, response: { result: 'ok' } })),
        });
      }
      const hasAudio = message.serverContent?.modelTurn?.parts?.some((part) => part.inlineData?.mimeType?.startsWith('audio/'));
      // Only a reply to our prompt counts; proactive audio could speak before it.
      if (hasAudio && promptSentAt) {
        finish({ ok: true, model, setupMs, firstAudioMs: Date.now() - promptSentAt, toolCalls });
      }
    };

    ai.live
      .connect({
        model,
        config: setup as never,
        callbacks: {
          onmessage: onMessage,
          onerror: (event: { message?: string; error?: unknown }) => fail(shortReason(event?.message ?? event?.error) || 'Connection error'),
          onclose: (event: { code?: number; reason?: string }) => {
            const reason = shortReason(event?.reason);
            fail(reason ? `Gemini closed the session: ${reason}` : `Gemini closed the session (code ${event?.code ?? 'unknown'}).`);
          },
        },
      })
      .then((opened) => {
        session = opened;
        if (settled) {
          try {
            opened.close();
          } catch {
            // Already closed.
          }
          return;
        }
        if (stage === 'reply') sendPrompt(opened);
      })
      .catch((error: unknown) => fail(shortReason(error) || 'Could not connect to Gemini Live', 'connect'));
  });
}
