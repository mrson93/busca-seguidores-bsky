// Cria um starter pack do Bluesky na conta configurada: uma lista de referência com os
// membros e o registro do starter pack apontando para ela. Sem --execute só mostra o plano.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAccounts } from './auto-follow.mjs';

const HOST = 'https://bsky.social/xrpc/';
const MAX_MEMBERS = 150;

export async function requestJson(fetchFn, path, { params, body, token } = {}) {
  const url = new URL(path, HOST);
  for (const [key, value] of Object.entries(params ?? {})) {
    if (Array.isArray(value)) value.forEach(item => url.searchParams.append(key, item));
    else if (value !== undefined) url.searchParams.set(key, value);
  }
  const response = await fetchFn(url, {
    ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
    headers: {
      ...(body !== undefined && { 'content-type': 'application/json' }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
  });
  if (response.ok) return response.json();
  const detail = await response.json().catch(() => ({}));
  throw new Error(`${path}: ${response.status}${detail.message ? ` — ${detail.message}` : ''}`);
}

export const normalizeHandles = value => [...new Set(
  (Array.isArray(value) ? value : String(value ?? '').split(/[,\s]+/))
    .map(handle => String(handle).trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean),
)];

export async function runStarterPack({
  account, name, description = '', members, fetchFn = fetch, execute = false, now = new Date(),
}) {
  name = String(name ?? '').trim();
  if (!name || name.length > 50) throw new Error('Informe um nome de 1 a 50 caracteres.');
  if (description.length > 300) throw new Error('A descrição passa de 300 caracteres.');
  const handles = normalizeHandles(members);
  const session = await requestJson(fetchFn, 'com.atproto.server.createSession', {
    body: { identifier: account.handle.replace(/^@/, ''), password: account.appPassword },
  });
  // A própria conta sempre entra, e primeiro.
  const ordered = [session.handle.toLowerCase(), ...handles.filter(handle => handle !== session.handle.toLowerCase())];
  if (ordered.length > MAX_MEMBERS) throw new Error(`Starter pack aceita no máximo ${MAX_MEMBERS} perfis.`);

  const profiles = [];
  for (let index = 0; index < ordered.length; index += 25) {
    const data = await requestJson(fetchFn, 'app.bsky.actor.getProfiles', {
      token: session.accessJwt, params: { actors: ordered.slice(index, index + 25) },
    });
    profiles.push(...data.profiles);
  }
  const found = new Set(profiles.map(profile => profile.handle.toLowerCase()));
  const missing = ordered.filter(handle => !found.has(handle));
  if (missing.length) throw new Error(`Perfis não encontrados: ${missing.join(', ')}`);

  // Não duplica: se já existe um starter pack com o mesmo nome, para.
  const existing = await requestJson(fetchFn, 'com.atproto.repo.listRecords', {
    token: session.accessJwt, params: { repo: session.did, collection: 'app.bsky.graph.starterpack', limit: 100 },
  });
  const duplicate = (existing.records ?? []).find(record => record.value?.name === name);
  if (duplicate) throw new Error(`Já existe um starter pack chamado "${name}": ${duplicate.uri}`);

  const plan = { account: session.handle, name, description, members: profiles.map(profile => profile.handle) };
  if (!execute) return { ...plan, mode: 'dry-run' };

  const createdAt = now.toISOString();
  const create = (collection, record) => requestJson(fetchFn, 'com.atproto.repo.createRecord', {
    token: session.accessJwt, body: { repo: session.did, collection, record },
  });
  const list = await create('app.bsky.graph.list', {
    $type: 'app.bsky.graph.list', purpose: 'app.bsky.graph.defs#referencelist', name, description, createdAt,
  });
  for (const profile of profiles)
    await create('app.bsky.graph.listitem', {
      $type: 'app.bsky.graph.listitem', subject: profile.did, list: list.uri, createdAt,
    });
  const pack = await create('app.bsky.graph.starterpack', {
    $type: 'app.bsky.graph.starterpack', name, description, list: list.uri, createdAt,
  });
  const rkey = pack.uri.split('/').pop();
  return { ...plan, mode: 'execute', uri: pack.uri, url: `https://bsky.app/starter-pack/${session.handle}/${rkey}` };
}

async function main() {
  const account = process.env.BSKY_HANDLE && process.env.BSKY_APP_PASSWORD
    ? { handle: process.env.BSKY_HANDLE, appPassword: process.env.BSKY_APP_PASSWORD }
    : (await loadAccounts())[0];
  if (!account) throw new Error('Nenhuma conta configurada.');
  const result = await runStarterPack({
    account,
    name: process.env.STARTER_PACK_NAME,
    description: process.env.STARTER_PACK_DESCRIPTION ?? '',
    members: process.env.STARTER_PACK_MEMBERS,
    execute: process.argv.includes('--execute'),
  });
  console.log(JSON.stringify(result, null, 2));
  if (result.mode === 'dry-run') console.log('\nSimulação: nada foi criado. Use --execute para criar.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(`Starter pack falhou: ${error.message}`); process.exitCode = 1; });
