import { describe, expect, it, vi } from 'vitest';
import type { LiveServerMessage } from '@google/genai';
import { checkLiveModel } from '../live-model-check.server';

type Callbacks = {
    onmessage: (m: LiveServerMessage) => void;
    onerror: (e: { message?: string }) => void;
    onclose: (e: { code?: number; reason?: string }) => void;
};

function fakeClient(script: (cb: Callbacks, session: ReturnType<typeof fakeSession>) => void) {
    const session = fakeSession();
    const connect = vi.fn(async ({ callbacks }: { callbacks: Callbacks }) => {
        setTimeout(() => script(callbacks, session), 0);
        return session;
    });
    return { client: { live: { connect } } as never, connect, session };
}

function fakeSession() {
    return { sendClientContent: vi.fn(), sendToolResponse: vi.fn(), close: vi.fn() };
}

const audio = { serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAA' } }] } } } as LiveServerMessage;

describe('checkLiveModel', () => {
    it('passes when the model speaks, with our real tutor setup and voice', async () => {
        const { client, connect, session } = fakeClient((cb) => {
            cb.onmessage({ setupComplete: {} } as LiveServerMessage);
            cb.onmessage(audio);
        });
        const result = await checkLiveModel({ apiKey: 'k', model: 'gemini-4-live', voice: 'Puck', client });
        expect(result).toMatchObject({ ok: true, model: 'gemini-4-live', toolCalls: [] });
        const { model, config } = connect.mock.calls[0][0] as unknown as { model: string; config: Record<string, unknown> };
        expect(model).toBe('gemini-4-live');
        expect(config).not.toHaveProperty('sessionResumption');
        expect(config).toMatchObject({ responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Puck' } } } });
        expect(session.sendClientContent).toHaveBeenCalledOnce();
        expect(session.close).toHaveBeenCalled();
    });

    it('answers tool calls so a model that waits on them still speaks', async () => {
        const { client, session } = fakeClient((cb) => {
            cb.onmessage({ setupComplete: {} } as LiveServerMessage);
            cb.onmessage({ toolCall: { functionCalls: [{ id: '1', name: 'set_topic', args: {} }] } } as LiveServerMessage);
            cb.onmessage(audio);
        });
        const result = await checkLiveModel({ apiKey: 'k', model: 'm', voice: 'Zephyr', client });
        expect(result).toMatchObject({ ok: true, toolCalls: ['set_topic'] });
        expect(session.sendToolResponse).toHaveBeenCalledWith({ functionResponses: [{ id: '1', name: 'set_topic', response: { result: 'ok' } }] });
    });

    it('still sends the prompt when setup completes before connect() resolves', async () => {
        const session = fakeSession();
        let cb: Callbacks | null = null;
        const connect = vi.fn(async ({ callbacks }: { callbacks: Callbacks }) => {
            cb = callbacks;
            callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
            setTimeout(() => cb?.onmessage(audio), 0);
            return session;
        });
        const result = await checkLiveModel({ apiKey: 'k', model: 'm', voice: 'Zephyr', client: { live: { connect } } as never });
        expect(result.ok).toBe(true);
        expect(session.sendClientContent).toHaveBeenCalledOnce();
    });

    it('reports why Gemini closed the session', async () => {
        const { client } = fakeClient((cb) => cb.onclose({ code: 1008, reason: 'models/gemini-9 is not found for API version v1alpha' }));
        const result = await checkLiveModel({ apiKey: 'k', model: 'gemini-9', voice: 'Zephyr', client });
        expect(result).toEqual({ ok: false, model: 'gemini-9', stage: 'setup', error: 'Gemini closed the session: models/gemini-9 is not found for API version v1alpha' });
    });

    it('times out when no audio comes back', async () => {
        const { client } = fakeClient((cb) => cb.onmessage({ setupComplete: {} } as LiveServerMessage));
        const result = await checkLiveModel({ apiKey: 'k', model: 'm', voice: 'Zephyr', client, timeoutMs: 20 });
        expect(result).toMatchObject({ ok: false, stage: 'reply' });
    });

    it('reports a failed connection', async () => {
        const client = { live: { connect: vi.fn().mockRejectedValue(new Error('network down')) } } as never;
        const result = await checkLiveModel({ apiKey: 'k', model: 'm', voice: 'Zephyr', client });
        expect(result).toEqual({ ok: false, model: 'm', stage: 'connect', error: 'network down' });
    });
});
