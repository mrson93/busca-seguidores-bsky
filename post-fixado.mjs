// Publica um post na conta e o fixa no perfil, substituindo o post fixado anterior.
// Links no texto viram clicáveis; POST_EMBED_URI embute um registro (starter pack, feed,
// lista ou post). Sem --execute só mostra o que seria publicado.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAccounts } from './auto-follow.mjs';
import { requestJson } from './starter-pack.mjs';

const LINK = /(?:https?:\/\/|\bbsky\.app\/)[^\s<>"]+[^\s<>".,;:!?)]/g;

export function buildPost(text, { embed, now = new Date() } = {}) {
  text = String(text ?? '').replace(/\\n/g, '\n').trim();
  const graphemes = [...new Intl.Segmenter('pt').segment(text)].length;
  if (!text || graphemes > 300) throw new Error(`O texto precisa ter de 1 a 300 caracteres (tem ${graphemes}).`);
  const encoder = new TextEncoder();
  const facets = [...text.matchAll(LINK)].map(match => {
    const byteStart = encoder.encode(text.slice(0, match.index)).length;
    return {
      index: { byteStart, byteEnd: byteStart + encoder.encode(match[0]).length },
      features: [{
        $type: 'app.bsky.richtext.facet#link',
        uri: /^https?:\/\//.test(match[0]) ? match[0] : `https://${match[0]}`,
      }],
    };
  });
  return {
    $type: 'app.bsky.feed.post',
    text,
    langs: ['pt'],
    createdAt: now.toISOString(),
    ...(facets.length && { facets }),
    ...(embed && { embed: { $type: 'app.bsky.embed.record', record: embed } }),
  };
}

export async function publishPinnedPost({ account, text, embedUri, fetchFn = fetch, execute = false, now }) {
  const session = await requestJson(fetchFn, 'com.atproto.server.createSession', {
    body: { identifier: account.handle.replace(/^@/, ''), password: account.appPassword },
  });
  const token = session.accessJwt;
  let embed;
  if (embedUri) {
    const [, repo, collection, rkey] = String(embedUri).match(/^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/) ?? [];
    if (!rkey) throw new Error('POST_EMBED_URI precisa ser um endereço at://repo/coleção/chave.');
    const target = await requestJson(fetchFn, 'com.atproto.repo.getRecord', { token, params: { repo, collection, rkey } });
    embed = { uri: target.uri, cid: target.cid };
  }
  const record = buildPost(text, { embed, now });
  if (!execute) return { mode: 'dry-run', record };

  const profile = await requestJson(fetchFn, 'com.atproto.repo.getRecord', {
    token, params: { repo: session.did, collection: 'app.bsky.actor.profile', rkey: 'self' },
  });
  const post = await requestJson(fetchFn, 'com.atproto.repo.createRecord', {
    token, body: { repo: session.did, collection: 'app.bsky.feed.post', record },
  });
  // swapRecord: se o perfil mudar no meio do caminho, a gravação falha em vez de sobrescrever.
  await requestJson(fetchFn, 'com.atproto.repo.putRecord', {
    token,
    body: {
      repo: session.did, collection: 'app.bsky.actor.profile', rkey: 'self', swapRecord: profile.cid,
      record: { ...profile.value, pinnedPost: { uri: post.uri, cid: post.cid } },
    },
  });
  return {
    mode: 'execute',
    uri: post.uri,
    url: `https://bsky.app/profile/${session.handle}/post/${post.uri.split('/').pop()}`,
    previousPinnedPost: profile.value.pinnedPost?.uri ?? null,
  };
}

async function main() {
  const account = process.env.BSKY_HANDLE && process.env.BSKY_APP_PASSWORD
    ? { handle: process.env.BSKY_HANDLE, appPassword: process.env.BSKY_APP_PASSWORD }
    : (await loadAccounts())[0];
  if (!account) throw new Error('Nenhuma conta configurada.');
  const result = await publishPinnedPost({
    account,
    text: process.env.POST_TEXT,
    embedUri: process.env.POST_EMBED_URI || undefined,
    execute: process.argv.includes('--execute'),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.mode === 'dry-run') console.log('\nSimulação: nada foi publicado. Use --execute para publicar e fixar.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(`Post fixado falhou: ${error.message}`); process.exitCode = 1; });
