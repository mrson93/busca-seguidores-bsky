import assert from 'node:assert/strict';
import { normalizeHandles, runStarterPack } from './starter-pack.mjs';
import { feedRecord, publishFeed } from './publish-feed.mjs';

assert.deepEqual(normalizeHandles('@A.bsky.social, b.bsky.social a.bsky.social'), ['a.bsky.social', 'b.bsky.social']);
console.log('ok 1 - normaliza handles');

const mock = ({ existing = [] } = {}) => {
  const created = [];
  const fetchFn = async (input, options = {}) => {
    const url = new URL(input);
    const path = url.pathname.split('/').pop();
    const ok = data => new Response(JSON.stringify(data), { status: 200 });
    if (path === 'com.atproto.server.createSession')
      return ok({ did: 'did:plc:me', handle: 'eu.bsky.social', accessJwt: 'token' });
    if (path === 'app.bsky.actor.getProfiles')
      return ok({ profiles: url.searchParams.getAll('actors')
        .filter(handle => handle !== 'sumiu.bsky.social')
        .map(handle => ({ did: `did:plc:${handle.split('.')[0]}`, handle })) });
    if (path === 'com.atproto.repo.listRecords') return ok({ records: existing });
    if (path === 'com.atproto.repo.createRecord') {
      const body = JSON.parse(options.body);
      created.push(body);
      return ok({ uri: `at://did:plc:me/${body.collection}/rk${created.length}` });
    }
    return new Response('{}', { status: 404 });
  };
  return { created, fetchFn };
};
const account = { handle: 'eu.bsky.social', appPassword: 'app-password-de-teste' };

{
  const api = mock();
  const result = await runStarterPack({ account, name: 'Promoções', members: 'outro.bsky.social', fetchFn: api.fetchFn });
  assert.equal(result.mode, 'dry-run');
  assert.deepEqual(result.members, ['eu.bsky.social', 'outro.bsky.social']);
  assert.equal(api.created.length, 0);
  console.log('ok 2 - simulacao nao cria nada e coloca a propria conta primeiro');
}

{
  const api = mock();
  const result = await runStarterPack({
    account, name: 'Promoções', description: 'desc', members: ['outro.bsky.social'], fetchFn: api.fetchFn, execute: true,
  });
  assert.deepEqual(api.created.map(item => item.collection),
    ['app.bsky.graph.list', 'app.bsky.graph.listitem', 'app.bsky.graph.listitem', 'app.bsky.graph.starterpack']);
  assert.equal(api.created[0].record.purpose, 'app.bsky.graph.defs#referencelist');
  assert.equal(api.created[1].record.list, 'at://did:plc:me/app.bsky.graph.list/rk1');
  assert.equal(api.created[3].record.list, 'at://did:plc:me/app.bsky.graph.list/rk1');
  assert.equal(result.url, 'https://bsky.app/starter-pack/eu.bsky.social/rk4');
  console.log('ok 3 - cria lista, membros e starter pack');
}

{
  const api = mock();
  await assert.rejects(runStarterPack({ account, name: 'X', members: 'sumiu.bsky.social', fetchFn: api.fetchFn, execute: true }),
    /não encontrados: sumiu/);
  const repetido = mock({ existing: [{ uri: 'at://x', value: { name: 'X' } }] });
  await assert.rejects(runStarterPack({ account, name: 'X', members: '', fetchFn: repetido.fetchFn, execute: true }),
    /Já existe/);
  assert.equal(api.created.length + repetido.created.length, 0);
  console.log('ok 4 - recusa perfil inexistente e nome repetido sem criar nada');
}

{
  assert.throws(() => feedRecord({ host: '', displayName: 'X' }), /FEED_HOST/);
  assert.throws(() => feedRecord({ host: 'a.dev', displayName: 'x'.repeat(25) }), /24/);
  const record = feedRecord({ host: 'https://feed.exemplo.dev/', displayName: 'Promoções Brasil', description: 'd' });
  assert.equal(record.did, 'did:web:feed.exemplo.dev');

  const chamadas = [];
  const feedFetch = (didId = 'did:web:feed.exemplo.dev') => async (input, options = {}) => {
    const url = new URL(input);
    chamadas.push(url.pathname.split('/').pop());
    const ok = data => new Response(JSON.stringify(data), { status: 200 });
    if (url.pathname === '/.well-known/did.json') return ok({ id: didId });
    if (url.pathname.endsWith('com.atproto.server.createSession'))
      return ok({ did: 'did:plc:me', handle: 'eu.bsky.social', accessJwt: 'token' });
    if (url.pathname.endsWith('com.atproto.repo.putRecord')) {
      const body = JSON.parse(options.body);
      assert.equal(body.rkey, 'promocoes-brasil');
      assert.equal(body.record.did, 'did:web:feed.exemplo.dev');
      return ok({ uri: 'at://did:plc:me/app.bsky.feed.generator/promocoes-brasil' });
    }
    return new Response('{}', { status: 404 });
  };
  const base = { account, host: 'feed.exemplo.dev', displayName: 'Promoções Brasil', description: 'd' };
  assert.equal((await publishFeed({ ...base, fetchFn: feedFetch() })).mode, 'dry-run');
  assert.deepEqual(chamadas, ['did.json']);
  await assert.rejects(publishFeed({ ...base, fetchFn: feedFetch('did:web:outro'), execute: true }), /não respondeu/);
  const result = await publishFeed({ ...base, fetchFn: feedFetch(), execute: true });
  assert.equal(result.url, 'https://bsky.app/profile/eu.bsky.social/feed/promocoes-brasil');
  console.log('ok 5 - feed so e publicado com o Worker no ar e usa did:web do Worker');
}

console.log('\ntodos passaram');
