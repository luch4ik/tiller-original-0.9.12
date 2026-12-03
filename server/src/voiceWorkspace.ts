import { randomUUID } from 'node:crypto';
import type { HermesEngine } from './hermes.js';
import { capabilityBlock } from './realtime.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Voice uses the exact same engine, session, memory and approval pipeline. */
export function workspaceVoice(hermes: HermesEngine, options: { idleWaitMs?: number } = {}) {
  const idleWaitMs = options.idleWaitMs ?? 90_000;
  /** A voice turn arriving while the thread still answers waits its turn
   * instead of failing: the caller (the voice model) already acknowledged. */
  async function awaitIdle(threadId: string, maxMs: number): Promise<void> {
    const started = Date.now();
    while (hermes.isRunning(threadId)) {
      if (Date.now() - started > maxMs) throw new Error('This conversation is still answering. Return to chat to follow it.');
      await sleep(250);
    }
  }
  return {
    async bind(threadId: unknown) {
      if (threadId == null) return (await hermes.startThread()).id;
      if (!hermes.owns(threadId)) throw new Error('Choose a Hermes conversation for voice.');
      // A syntactically valid ID alone is not workspace membership.
      if (!(await hermes.hasThread(threadId))) throw new Error('Conversation is not in this workspace.');
      return threadId;
    },
    /** Recent exchanges, oldest first, so the voice model can hold the
     * conversation itself and only delegate what needs the workspace. */
    async context(threadId: string): Promise<{ role: string; content: string }[]> {
      return hermes.recentContext(threadId);
    },
    /** The gateway's skill catalogue (cached by the engine for an hour), compacted for the voice instructions. */
    async capabilities(): Promise<string> {
      return capabilityBlock((await hermes.listSkills()).skills);
    },
    async turn(threadId: string, text: string, onProgress?: (text: string) => void): Promise<string> {
      await awaitIdle(threadId, idleWaitMs);
      return new Promise((resolve, reject) => {
        const clientId = 'voice-'+randomUUID();
        const turnId = 'hermes-turn-'+clientId;
        let answer = '';
        const cleanup = () => { clearTimeout(timer); hermes.off('notification', receive); };
        const receive = ({method, params}: any) => {
          if (params?.threadId !== threadId) return;
          if (params.turnId && params.turnId !== turnId) return;
          if (params.turn?.id && params.turn.id !== turnId) return;
          if (method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item.text === 'string') {
            answer = params.item.text;
            // Pre-tool commentary reaches the caller as it lands, so a long
            // run is narrated instead of sitting in silence.
            onProgress?.(answer);
          }
          if (method === 'tiller/clarifyRequested' || method === 'tiller/approvalRequested') {
            cleanup(); resolve('Your workspace assistant needs clarification or approval. Return to the chat to respond.');
          }
          if (method === 'turn/completed') {
            cleanup();
            if (params.turn?.status === 'completed') resolve(answer || 'No text response.');
            else reject(new Error('Workspace response did not complete. Check the conversation.'));
          }
        };
        const timer = setTimeout(() => { cleanup(); reject(new Error('Workspace is still working. Return to chat to follow it.')); }, 120_000);
        hermes.on('notification', receive);
        void hermes.startTurn(threadId, text, clientId).catch(error => { cleanup(); reject(error); });
      });
    },
    /** A call's spoken exchanges that never reached the agent, filed into the
     * thread once the call ends so text and voice stay one history. Tools off:
     * this is a record, not a request. */
    async note(threadId: string, text: string): Promise<void> {
      await awaitIdle(threadId, Math.min(idleWaitMs, 30_000));
      await hermes.startTurn(threadId, text, 'voice-note-' + randomUUID(), undefined, { toolChoice: 'none', promote: false });
    },
  };
}
