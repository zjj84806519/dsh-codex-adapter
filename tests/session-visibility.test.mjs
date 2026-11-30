import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { wrapWorkerSessionHandle } from '../src/session-visibility.mjs';

function fixture({persisted = true, archived = false, stillLive = false, disposeError} = {}) {
  const bus = new EventEmitter();
  const sessionId = 'session-visibility-test';
  const timeline = [];
  const summary = {sessionId, cwd:'/work', blank:false, updatedAt:100, running:true, agentAvailable:true};
  const agent = {session:{id:sessionId}};
  let calls = 0;
  let attached = true;
  let stored = persisted;
  const ctx = {
    sessions:{get: () => attached ? agent.session : undefined},
    agents:{get: () => attached ? agent : undefined},
    on(event, cb) { bus.on(event,cb); return () => bus.off(event,cb); },
    emit(event, payload) { timeline.push([event,payload]); bus.emit(event,payload); },
    get(service) {
      if (['sessions','agents'].includes(service)) return this[service];
      if (service === 'sessionPersistence') return {stat:async () => stored ? {header:{id:sessionId,cwd:'/work'}} : undefined};
      if (service === 'workspaceRegistry') return {archivedSessionIds:archived ? [sessionId] : []};
      return undefined;
    },
  };
  const handle = {agent, async dispose() {
    calls++;
    if (disposeError) throw disposeError;
    ctx.emit('api-session/added',summary);
    attached = stillLive;
    ctx.emit('api-session/removed',sessionId);
  }};
  return {sessionId,ctx,handle,bus,timeline,summary,calls:()=>calls};
}

test('a completed Worker republishes one durable cold row after the native removed event', async () => {
  const f = fixture();
  const wrapped = wrapWorkerSessionHandle(f.ctx,f.handle,f.sessionId);
  assert.equal(wrapped.agent,f.handle.agent);
  await Promise.all([wrapped.dispose(),wrapped.dispose()]);
  assert.equal(f.calls(),1);
  assert.deepEqual(f.timeline,[
    ['api-session/added',f.summary],
    ['api-session/removed',f.sessionId],
    ['api-session/added',{...f.summary,running:false,agentAvailable:false}],
  ]);
  assert.equal(f.bus.listenerCount('api-session/added'),0);
});

test('missing, archived and still-live sessions do not get a stale cold row', async () => {
  for (const options of [{persisted:false},{archived:true},{stillLive:true}]) {
    const f = fixture(options);
    await wrapWorkerSessionHandle(f.ctx,f.handle,f.sessionId).dispose();
    assert.equal(f.timeline.length,2,JSON.stringify(options));
    assert.equal(f.bus.listenerCount('api-session/added'),0);
  }
});

test('the native dispose error is preserved and observers are removed', async () => {
  const error = new Error('dispose failed');
  const f = fixture({disposeError:error});
  await assert.rejects(wrapWorkerSessionHandle(f.ctx,f.handle,f.sessionId).dispose(),error);
  assert.equal(f.timeline.length,0);
  assert.equal(f.bus.listenerCount('api-session/added'),0);
});
