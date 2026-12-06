import assert from 'node:assert/strict';
import { buildPost, publishPinnedPost } from './post-fixado.mjs';

{
  const text = '📌 Veja 👉 bsky.app/profile/eu/feed/x.\\nE https://exemplo.com.br/a?b=1';
  const post = buildPost(text, { embed: { uri: 'at://a/b/c', cid: 'cid' } });
  assert.equal(post.text, '📌 Veja 👉 bsky.app/profile/eu/feed/x.\nE https://exemplo.com.br/a?b=1');
  const bytes = new TextEncoder().encode(post.text);
  const decode = facet => new TextDecoder().decode(bytes.slice(facet.index.byteStart, facet.index.byteEnd));
  assert.deepEqual(post.facets.map(decode), ['bsky.app/profile/eu/feed/x', 'https://exemplo.com.br/a?b=1']);
  assert.deepEqual(post.facets.map(facet => facet.features[0].uri),
    ['https://bsky.app/profile/eu/feed/x', 'https://exemplo.com.br/a?b=1']);
  assert.deepEqual(post.embed, { $type: 'app.bsky.embed.record', record: { uri: 'at://a/b/c', cid: 'cid' } });
  assert.throws(() => buildPost('x'.repeat(301)), /300/);
  assert.throws(() => buildPost('  '), /300/);
  console.log('ok 1 - links clicaveis com posicao em bytes, quebra de linha e embed');
}

const mock = () => {
  const calls = [];
  const fetchFn = async (input, options = {}) => {
    const url = new URL(input);
    const path = url.pathname.split('/').pop();
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ path, body, params: url.searchParams });
    const ok = data => new Response(JSON.stringify(data), { status: 200 });
    if (path === 'com.atproto.server.createSession')
      return ok({ did: 'did:plc:me', handle: 'eu.bsky.social', accessJwt: 'token' });
    if (path === 'com.atproto.repo.getRecord') {
      if (url.searchParams.get('collection') === 'app.bsky.actor.profile')
        return ok({ uri: 'at://did:plc:me/app.bsky.actor.profile/self', cid: 'perfil1',
          value: { displayName: 'Eu', pinnedPost: { uri: 'at://antigo', cid: 'c0' } } });
      return ok({ uri: 'at://did:plc:me/app.bsky.graph.starterpack/sp', cid: 'cidsp' });
    }
    if (path === 'com.atproto.repo.createRecord') return ok({ uri: 'at://did:plc:me/app.bsky.feed.post/novo', cid: 'cidpost' });
    if (path === 'com.atproto.repo.putRecord') return ok({});
    return new Response('{}', { status: 404 });
  };
  return { calls, fetchFn };
};
const account = { handle: 'eu.bsky.social', appPassword: 'app-password-de-teste' };

{
  const api = mock();
  const result = await publishPinnedPost({ account, text: 'oi', embedUri: 'at://did:plc:me/app.bsky.graph.starterpack/sp', fetchFn: api.fetchFn });
  assert.equal(result.mode, 'dry-run');
  assert.deepEqual(result.record.embed.record, { uri: 'at://did:plc:me/app.bsky.graph.starterpack/sp', cid: 'cidsp' });
  assert.equal(api.calls.some(call => ['com.atproto.repo.createRecord', 'com.atproto.repo.putRecord'].includes(call.path)), false);
  await assert.rejects(publishPinnedPost({ account, text: 'oi', embedUri: 'https://x', fetchFn: api.fetchFn }), /at:\/\//);
  console.log('ok 2 - simulacao nao publica nem mexe no perfil');
}

{
  const api = mock();
  const result = await publishPinnedPost({ account, text: 'oi', fetchFn: api.fetchFn, execute: true });
  const put = api.calls.find(call => call.path === 'com.atproto.repo.putRecord').body;
  assert.equal(put.swapRecord, 'perfil1');
  assert.deepEqual(put.record, { displayName: 'Eu', pinnedPost: { uri: 'at://did:plc:me/app.bsky.feed.post/novo', cid: 'cidpost' } });
  assert.equal(result.previousPinnedPost, 'at://antigo');
  assert.equal(result.url, 'https://bsky.app/profile/eu.bsky.social/post/novo');
  console.log('ok 3 - publica, fixa preservando o resto do perfil e informa o fixado anterior');
}

console.log('\ntodos passaram');
