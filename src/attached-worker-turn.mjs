import { installWorkerQuestionHandoff } from './worker-question.mjs';

/** Run one worker turn on the host's existing session writer. */
export async function runAttachedWorkerTurn({ agent, currentAgent, job, message, selection, onEvent, onError, publish }) {
  const { ctx, session, inbox, model } = agent;
  if (!ctx?.on || !inbox || !model?.current || !model?.select || !agent.runMaintenance) {
    throw new Error(`DSH cannot safely dispatch into the attached session ${session.id} on this host`);
  }

  const stopped = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const unsubscribe = [];
  let turn;
  let submitted = false;
  let finished = false;
  let previous;
  let applied;
  let disposal;
  const ownsTurn = () => turn !== undefined && !finished;
  const restoreModel = () => {
    if (applied === undefined) return;
    const current = model.current();
    const unchanged = current?.provider === applied.provider && current?.model === applied.model
      && current?.reasoningEffort === applied.reasoningEffort;
    applied = undefined;
    if (unchanged) model.select(previous);
  };
  const turnFinished = ended.promise.then(restoreModel);
  job.handle = { agent, dispose: () => disposal ??= (async () => {
    stopped.resolve();
    if (!submitted || finished) return;
    const pending = inbox.nextTurn.findIndex((item) => item.id === message.id);
    if (pending !== -1) inbox.splice('next-turn', pending, 1, []);
    if (ownsTurn()) agent.cancel({ kind: 'user' }, { keepInbox: true });
    await Promise.race([ended.promise, agent.whenIdle()]);
  })() };

  try {
    await Promise.race([agent.whenIdle(), stopped.promise]);
    if (job.status !== 'running') return false;
    if (currentAgent() !== agent) return undefined;
    await agent.runMaintenance(() => {
      if (inbox.nextTurn.length || inbox.nextStep.some((item) => item.source?.kind === 'user')) {
        throw new Error(`Attached DSH session ${session.id} has pending user input`);
      }
      previous = model.current();
      if (previous === undefined) throw new Error(`Attached DSH session ${session.id} has no model selection to restore`);
      unsubscribe.push(ctx.on('agent/inbox/claimed', ({ message: claimed, turn: number }) => {
        if (claimed.id === message.id) turn = number;
      }));
      unsubscribe.push(ctx.on('session/event', (subject, event) => {
        if (subject !== session || !ownsTurn()) return;
        onEvent(subject, event);
        if (event.type !== 'turn/end' || event.data?.turn !== turn) return;
        finished = true;
        ended.resolve();
      }));
      unsubscribe.push(ctx.on('agent/error', (payload) => { if (ownsTurn()) onError(payload); }));
      unsubscribe.push(ctx.on('approval/request', (request, next) => ownsTurn() && request.agent === agent ? 'rejected' : next(), true));
      unsubscribe.push(installWorkerQuestionHandoff(ctx, job, publish, ownsTurn));
      model.select(selection);
      applied = model.current();
      submitted = true;
      agent.followup(message);
    });
    await Promise.race([turnFinished, agent.whenIdle()]);
    if (job.status === 'running' && !finished) throw new Error(`Attached DSH session ${session.id} did not complete the worker turn`);
    return finished;
  } finally {
    for (const off of unsubscribe.reverse()) off?.();
    restoreModel();
  }
}
