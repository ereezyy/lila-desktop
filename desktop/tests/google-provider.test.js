const { test } = require('node:test');
const assert = require('node:assert/strict');
const utilPath = require.resolve('../providers/util');
const providerPath = require.resolve('../providers/google');

// Load the real Google provider against a synthetic transport and connector.
function fixture(t) {
  const util = require(utilPath);
  const previous = require.cache[providerPath];
  let calendars;
  t.mock.method(util, 'readConnector', () => ({
    email: 'fixture@example.test', refresh_token: 'fixture', access_token: 'fixture',
    expiry: Date.now() + 3600000,
  }));
  t.mock.method(util, 'httpJson', async (url, req) => {
    assert.equal(url, 'https://www.googleapis.com/calendar/v3/freeBusy');
    assert.equal(req.method, 'POST');
    return { ok: true, body: { calendars } };
  });
  delete require.cache[providerPath];
  const tools = require(providerPath).makeGoogle({ env: {}, brainDir: 'unused' }).tools;
  delete require.cache[providerPath];
  if (previous) require.cache[providerPath] = previous;
  return { tools, set: (value) => { calendars = value; } };
}

const time_min = '2026-12-16T16:00:00Z';
const time_max = '2026-12-16T20:00:00Z';
const window = { time_min, time_max };
const blocked = { code: 'calendar_unavailable', status: 'blocked' };

test('calendar errors do not produce meeting options', async t => {
  const { tools, set } = fixture(t);
  set({ primary: { errors: [{ reason: 'notFound' }], busy: [] } });
  await assert.rejects(tools.calendar_freebusy.run(window), blocked);
  await assert.rejects(tools.calendar_find_slots.run({ days: 3, count: 2 }), blocked);
});

test('missing calendars and malformed busy intervals are unknown, not free', async t => {
  const { tools, set } = fixture(t);
  set({}); await assert.rejects(tools.calendar_freebusy.run(window), blocked);
  set({ primary: { busy: [] } });
  await assert.rejects(tools.calendar_freebusy.run({ ...window, attendees: ['other@example.test'] }), blocked);
  set({ primary: { busy: [{ start: 'bad', end: time_max }] } });
  await assert.rejects(tools.calendar_freebusy.run(window), blocked);
});

test('verified free and busy responses are preserved', async t => {
  const { tools, set } = fixture(t);
  const busy = [{ start: time_min, end: time_max }];
  set({ 'fixture@example.test': { busy } });
  assert.deepEqual((await tools.calendar_freebusy.run(window)).busy, [{ calendar: 'primary', busy }]);
  set({ primary: { busy: [] } });
  assert.deepEqual((await tools.calendar_freebusy.run(window)).busy, [{ calendar: 'primary', busy: [] }]);
});



test('Gmail saves one threaded draft and verifies Gmail readback without sending', async t => {
  const util = require(utilPath);
  let draft = null;
  let posts = 0;
  let readbackThread = 'thread-1';
  let timeoutAfterSave = false;
  let mismatchReadback = false;
  t.mock.method(util, 'readConnector', () => ({
    email: 'fixture@example.test', refresh_token: 'fixture', access_token: 'fixture',
    expiry: Date.now() + 3600000,
  }));
  t.mock.method(util, 'httpJson', async (url, req) => {
    const target = new URL(url);
    assert.equal(target.hostname, 'gmail.googleapis.com');
    const p = target.pathname;
    let body;
    if (p.endsWith('/threads/thread-1')) {
      body = { id: 'thread-1', messages: [{ payload: { headers: [
        {name:'From',value:'Kevin <kevin@example.test>'},
        {name:'Subject',value:'Project timing'},
        {name:'Message-ID',value:'<original@example.test>'},
        {name:'References',value:'<prior@example.test>'},
      ] } }] };
    } else if (p.endsWith('/drafts') && req.method === 'POST') {
      posts++;
      const {message} = JSON.parse(req.body);
      assert.equal(message.threadId, 'thread-1');
      const mime = Buffer.from(message.raw, 'base64url').toString('utf8');
      const [wireHeaders, wireBody] = mime.split('\r\n\r\n');
      assert.match(wireHeaders, /^In-Reply-To: <original@example\.test>$/m);
      assert.match(wireHeaders, /^References: <prior@example\.test> <original@example\.test>$/m);
      assert.match(wireHeaders, /^Subject: Project timing$/m);
      assert.match(wireBody, /^Can we meet/);
      const headers = wireHeaders.split('\r\n').map(line => {
        const i = line.indexOf(': ');
        return { name: line.slice(0,i), value: line.slice(i+2) };
      });
      draft = { id:'draft-1', message:{id:'msg-1',threadId:readbackThread,payload:{headers}} };
      if (timeoutAfterSave) throw new Error('mock timeout after save');
      body = { id:'draft-1' };
    } else if (p.endsWith('/drafts/draft-1') && req.method !== 'POST') {
      body = mismatchReadback ? {...draft,message:{...draft.message,threadId:'wrong-thread'}} : draft;
    } else if (p.endsWith('/drafts') && req.method !== 'POST') {
      body = {drafts:draft ? [{id:draft.id,message:{threadId:draft.message.threadId}}] : []};
    } else {
      throw new Error('unexpected endpoint: ' + p);
    }
    return {ok:true,body};
  });
  delete require.cache[providerPath];
  const tool = require(providerPath).makeGoogle({env:{},brainDir:'unused'}).tools.gmail_create_draft;
  delete require.cache[providerPath];
  const args = {thread_id:'thread-1',to:'kevin@example.test',subject:'Re: Project timing',body:'Can we meet Tuesday?'};
  await assert.rejects(tool.run({...args,to:'someone-else@example.test'}), {code:'draft_thread_unconfirmed'});
  assert.equal(posts,0);
  const result = await tool.run(args);
  assert.equal(result.provider_readback,true);
  assert.equal(result.sent,false);
  assert.equal(result.thread_id,'thread-1');
  assert.equal((await tool.run(args)).duplicate_prevented,true);
  assert.equal(posts,1);
  const changed = {...args,body:'Can we meet Friday?'};
  timeoutAfterSave = true;
  await assert.rejects(tool.run(changed), {code:'draft_outcome_unknown'});
  assert.equal((await tool.verify(changed)).evidence.thread_id,'thread-1');
  assert.equal(posts,2);
  mismatchReadback = true;
  await assert.rejects(tool.verify(changed), {code:'draft_outcome_unknown'});
  assert.equal(posts,2);
});

