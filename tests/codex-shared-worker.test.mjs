import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { WorkerRegistry } from '../src/hub/index.mjs';

test('Hub resumes native history, keeps active sessions exclusive, and rotates at the turn cap or on demand', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-codex-session-test-'));
  const previous = process.env.DSH_ADAPTER_SHARED_SESSION_DIR;
  process.env.DSH_ADAPTER_SHARED_SESSION_DIR = directory;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_ADAPTER_SHARED_SESSION_DIR;
    else process.env.DSH_ADAPTER_SHARED_SESSION_DIR = previous;
    for (const entry of readdirSync(directory)) unlinkSync(join(directory, entry));
    rmdirSync(directory);
  });
  const persisted = new Map();
  const active = new Map();
  let openTurn = Promise.resolve();
  let disposeTurn = Promise.resolve();
  let failResume = false;
  async function open(id, options, messages, resumed = false) {
    const handlers = new Map();
    const session = { id, messages };
    await options.setup({on: (type, cb) => handlers.set(type, cb)});
    let pending = Promise.resolve();
    let selectedModel = resumed ? 'previous-native-model' : options.agentOptions.model;
    const emit = (type, data) => handlers.get('session/event')?.(session, {type, data});
    const agent = {
      session,
      model: { select: (choice) => { selectedModel = choice.model; } },
      whenIdle: () => pending,
      followup(message) {
        pending = openTurn.then(() => {
          const previousPrompt = messages.at(-1)?.content[0].text;
          messages.push(message);
          emit('step/start', {turn: messages.length, step: 1});
          if (message.content[0].text === 'overflow') {
            handlers.get('agent/error')?.({error: new Error('context_length_exceeded')});
            emit('turn/end', {reason: {kind: 'error'}});
            return;
          }
          emit('assistant/message', { message: { content: [{ type: 'text', text: `${selectedModel}|${previousPrompt ?? ''}` }] } });
          emit('turn/end', { reason: { kind: 'completed' } });
        });
      },
    };
    active.set(id, agent);
    return {agent, async dispose() { await disposeTurn; active.delete(id); }};
  }
  const ctx = {
    get: () => undefined,
    agents: {
      get: (id) => active.get(id),
      create: (options) => open(options.sessionId, options, []),
      resume: (options) => {
        if (failResume) throw new Error('Temporary storage error');
        const history = persisted.get(options.resumeSessionId);
        assert.ok(history, 'resume must load actual persisted turns');
        return open(options.resumeSessionId, options, history.slice(), true);
      },
    },
    sessions: {
      flush: async (session) => { persisted.set(session.id, session.messages.slice()); return true; },
    },
  };
  function hub() {
    const registry = new WorkerRegistry(ctx, {});
    registry.getConfig = () => ({codex_session_max_turns: 2});
    registry.publish = () => {};
    registry.startWatchdog = () => {};
    return registry;
  }
  const chat = randomUUID();
  const work = resolve('.');
  const standard = {cwd:work, codex_thread_id:chat, provider:'test-provider'};
  const firstHub = hub();
  let release;
  openTurn = new Promise((resolveTurn) => { release = resolveTurn; });
  const first = await firstHub.spawn({...standard, task:'first turn', tier:'flash', model:'test-flash'});
  await assert.rejects(firstHub.spawn({...standard, task:'concurrent', allow_concurrent_cwd:true, model:'test-pro'}), /running|active|busy|in use/i);
  let releaseDispose;
  disposeTurn = new Promise((resolveDispose) => { releaseDispose = resolveDispose; });
  release();
  await new Promise((resolveLoop) => setImmediate(resolveLoop));
  await assert.rejects(firstHub.spawn({...standard, task:'during disposal', allow_concurrent_cwd:true, model:'test-pro'}), /running|active|busy|in use/i);
  releaseDispose();
  await first.promise;
  assert.equal(first.status,'done');

  const restartedHub = hub();
  failResume = true;
  const failed = await restartedHub.spawn({...standard, task:'try continuing', tier:'pro', model:'test-pro'});
  await failed.promise;
  assert.equal(failed.status,'failed');
  assert.match(failed.error,/Temporary storage error/);
  failResume = false;
  const next = await restartedHub.spawn({...standard, task:'second turn', tier:'pro', model:'test-pro'});
  await next.promise;
  assert.equal(next.status,'done',next.error);
  assert.notEqual(next.id,first.id);
  assert.equal(next.sessionId,first.sessionId);
  assert.equal(next.result,'test-pro|first turn');

  const capped = await restartedHub.spawn({...standard, task:'third turn', tier:'flash', model:'test-flash'});
  await capped.promise;
  assert.equal(capped.status,'done',capped.error);
  assert.notEqual(capped.sessionId,first.sessionId);

  const other = await restartedHub.spawn({...standard, codex_thread_id:randomUUID(), task:'another chat', model:'test-flash'});
  await other.promise;
  assert.notEqual(other.sessionId,capped.sessionId);

  const fresh = await restartedHub.spawn({...standard, new_session:true, task:'explicit reset', model:'test-flash'});
  await fresh.promise;
  assert.equal(fresh.status,'done',fresh.error);
  assert.notEqual(fresh.sessionId,capped.sessionId);

  const backgroundChat = randomUUID();
  const overflowed = await restartedHub.spawn({...standard, codex_thread_id:backgroundChat, task:'overflow', model:'test-flash'});
  await overflowed.promise;
  assert.equal(overflowed.status,'failed');
  const recovered = await restartedHub.spawn({...standard, codex_thread_id:backgroundChat, task:'fresh after limit', model:'test-flash'});
  await recovered.promise;
  assert.equal(recovered.status,'done',recovered.error);
  assert.notEqual(recovered.sessionId,overflowed.sessionId);

  const queueHub = hub();
  const queueSpec = {...standard, codex_thread_id: randomUUID(), allow_concurrent_cwd: true};
  let finishRunning;
  openTurn = new Promise((resolveTurn) => { finishRunning = resolveTurn; });
  const running = await queueHub.enqueueShared({...queueSpec, task:'queue seed', tier:'flash', model:'test-flash'});
  const nextQueued = await queueHub.enqueueShared({...queueSpec, task:'queue continuation', tier:'pro', model:'test-pro'});
  const cancelled = await queueHub.enqueueShared({...queueSpec, task:'never execute', tier:'flash', model:'test-flash'});
  assert.equal(nextQueued.status,'queued');
  assert.equal(cancelled.status,'queued');
  assert.notEqual(nextQueued.id,running.id);
  assert.equal((await queueHub.cancel(cancelled.id)).status,'cancelled');
  const stableId = nextQueued.id;
  const following = queueHub.wait(stableId,5_000);
  await new Promise((resolveLoop) => setImmediate(resolveLoop));
  assert.equal(nextQueued.status,'queued');
  finishRunning();
  const finished = await following;
  assert.equal(finished.id,stableId);
  assert.equal(finished.status,'done',finished.error);
  assert.equal(finished.sessionId,running.sessionId);
  assert.equal(finished.result,'test-pro|queue seed');
  assert.equal(cancelled.sessionId ?? null,null);

  const attachedSpec = {...standard, codex_thread_id:randomUUID()};
  const seeded = await queueHub.enqueueShared({...attachedSpec, task:'remember this', model:'test-flash'});
  await seeded.promise;
  assert.equal(seeded.status,'done',seeded.error);
  const history = persisted.get(seeded.sessionId);
  const session = {id:seeded.sessionId, messages:history};
  const listeners = new Map();
  const emit = (name, ...args) => listeners.get(name)?.(...args);
  const originalModel = {provider:'desktop', model:'desktop-model'};
  let current = originalModel;
  const prior = Promise.withResolvers();
  let idle = prior.promise;
  let submissions = 0;
  const liveAgent = {
    session,
    ctx: {on(name, listener) {
      listeners.set(name, listener);
      return () => listeners.delete(name);
    }},
    inbox: {nextTurn:[], nextStep:[]},
    model: {current:() => current, select:(selection) => { current = selection; }},
    whenIdle: () => idle,
    async runMaintenance(callback) { callback(); },
    followup(message) {
      submissions++;
      idle = Promise.resolve().then(() => {
        emit('agent/inbox/claimed', {message, turn:2});
        emit('session/event', session, {type:'step/start', data:{turn:2, step:1}});
        emit('session/event', session, {type:'assistant/message', data:{message:{content:[{
          type:'text', text:`${current.model}|${history[0].content[0].text}`,
        }]}}});
        session.messages.push(message);
        emit('session/event', session, {type:'turn/end', data:{turn:2, reason:{kind:'completed'}}});
        emit('session/event', session, {type:'assistant/message', data:{message:{content:[{type:'text', text:'desktop output'}]}}});
      });
    },
  };
  active.set(session.id, liveAgent);
  failResume = true; // the shared job must never open a second writer
  const cancelledWhileWaiting = await queueHub.enqueueShared({...attachedSpec, task:'cancel while busy', model:'test-flash'});
  await new Promise((resolveLoop) => setImmediate(resolveLoop));
  assert.equal((await queueHub.cancel(cancelledWhileWaiting.id)).status,'cancelled');
  await cancelledWhileWaiting.promise;
  const attached = await queueHub.enqueueShared({...attachedSpec, task:'recall it', model:'test-flash'});
  await new Promise((resolveLoop) => setImmediate(resolveLoop));
  assert.equal(submissions,0);
  prior.resolve();
  const attachedResult = await queueHub.wait(attached.id, 5_000);
  assert.equal(attachedResult.status,'done',attachedResult.error);
  assert.equal(attachedResult.sessionId,seeded.sessionId);
  assert.equal(attachedResult.result,'test-flash|remember this');
  assert.equal(submissions,1);
  assert.equal(active.get(session.id),liveAgent);
  assert.equal(current,originalModel);
  assert.equal(listeners.size,0);
});
