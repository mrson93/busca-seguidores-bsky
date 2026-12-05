// Publica (ou atualiza) na conta o registro do feed "Promoções Brasil", apontando para o
// Worker cloudflare-feed já no ar. Sem --execute só mostra o registro.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAccounts } from './auto-follow.mjs';
import { requestJson } from './starter-pack.mjs';

export const RKEY = 'promocoes-brasil';

export function feedRecord({ host, displayName, description, now = new Date() }) {
  host = String(host ?? '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(host)) throw new Error('Informe o endereço do Worker do feed (FEED_HOST).');
  if (!displayName || displayName.length > 24) throw new Error('O nome do feed precisa ter de 1 a 24 caracteres.');
  return {
    $type: 'app.bsky.feed.generator',
    did: `did:web:${host}`,
    displayName,
    description,
    createdAt: now.toISOString(),
  };
}

export async function publishFeed({ account, host, displayName, description, fetchFn = fetch, execute = false, now }) {
  const record = feedRecord({ host, displayName, description, now });
  // Confere se o Worker responde antes de publicar, para o feed não nascer quebrado.
  const did = await fetchFn(new URL(`https://${record.did.slice('did:web:'.length)}/.well-known/did.json`));
  const document = did.ok ? await did.json() : null;
  if (document?.id !== record.did) throw new Error(`O Worker em ${record.did} não respondeu com o documento did:web.`);
  if (!execute) return { mode: 'dry-run', record };
  const session = await requestJson(fetchFn, 'com.atproto.server.createSession', {
    body: { identifier: account.handle.replace(/^@/, ''), password: account.appPassword },
  });
  const result = await requestJson(fetchFn, 'com.atproto.repo.putRecord', {
    token: session.accessJwt,
    body: { repo: session.did, collection: 'app.bsky.feed.generator', rkey: RKEY, record },
  });
  return { mode: 'execute', uri: result.uri, url: `https://bsky.app/profile/${session.handle}/feed/${RKEY}`, record };
}

async function main() {
  const account = process.env.BSKY_HANDLE && process.env.BSKY_APP_PASSWORD
    ? { handle: process.env.BSKY_HANDLE, appPassword: process.env.BSKY_APP_PASSWORD }
    : (await loadAccounts())[0];
  if (!account) throw new Error('Nenhuma conta configurada.');
  const result = await publishFeed({
    account,
    host: process.env.FEED_HOST,
    displayName: process.env.FEED_DISPLAY_NAME || 'Promoções Brasil',
    description: process.env.FEED_DESCRIPTION ||
      'Posts recentes em português com promoções, cupons, descontos e frete grátis. Feito pelo @canaltabarato.com.br',
    execute: process.argv.includes('--execute'),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.mode === 'dry-run') console.log('\nSimulação: nada foi publicado. Use --execute para publicar.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(`Publicação do feed falhou: ${error.message}`); process.exitCode = 1; });
