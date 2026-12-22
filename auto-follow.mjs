import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { detectAdultContent, detectBrazilianProfile } from './profile-policy.mjs';

export { detectAdultContent, detectBrazilianProfile } from './profile-policy.mjs';

const HOST = 'https://bsky.social/xrpc/';
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const HISTORY = resolve(ROOT, 'auto-follow-history.jsonl');
const STATE = resolve(ROOT, '.auto-follow-state.json');
const DEFAULTS = {
  windowMinutes: 60, ratioPct: 30, maxFollows: 100, maxPages: 20, seedPages: 3, seedActivityDays: 30,
};
const WAIT = { min: 10000, max: 30000 };

const positive = (value, fallback) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

export const normalizeSearchTerms = value => [...new Set(
  (Array.isArray(value) ? value : String(value ?? '').split(','))
    .map(term => String(term).trim())
    .filter(Boolean),
)].slice(0, 10);

// Quem segue mais do que é seguido passa direto; o limite só vale para quem tem mais
// seguidores do que seguindo.
export const dentroDaProporcao = (followers, follows, ratioPct = DEFAULTS.ratioPct) =>
  Number.isFinite(followers) && Number.isFinite(follows) &&
  (followers <= follows || followers - follows <= follows * ratioPct / 100);

const requestJson = async (fetchFn, path, { params, body, token } = {}) => {
  const url = new URL(path, HOST);
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) value.forEach(item => url.searchParams.append(key, item));
    else url.searchParams.set(key, value);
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
};

const login = (fetchFn, account) => requestJson(fetchFn, 'com.atproto.server.createSession', {
  body: { identifier: account.handle.replace(/^@/, ''), password: account.appPassword },
});

async function recentAuthors(fetchFn, token, { since, maxPages, searchTerms }) {
  const authors = new Map();
  let postsRead = 0;
  let pagesRead = 0;
  let truncated = false;
  const queries = searchTerms.length ? searchTerms : [undefined];
  for (const query of queries) {
    let cursor;
    for (let page = 0; page < maxPages; page++) {
      const data = await requestJson(fetchFn, 'app.bsky.feed.searchPostsV2', {
        token,
        params: {
          limit: 100,
          sort: 'recent',
          languages: ['pt'],
          since,
          ...(query && { query }),
          ...(cursor && { cursor }),
        },
      });
      const posts = data.posts ?? [];
      pagesRead++;
      postsRead += posts.length;
      let reachedWindowStart = false;
      for (const post of posts) {
        if (!post.indexedAt || post.indexedAt < since) {
          reachedWindowStart = true;
          continue;
        }
        if (post.indexedAt === since) reachedWindowStart = true;
        if (!post.record?.langs?.some(lang => /^pt(?:-|$)/i.test(lang))) continue;
        const previous = authors.get(post.author.did);
        if (!previous || post.indexedAt > previous.matchedAt)
          authors.set(post.author.did, { ...post.author, matchedAt: post.indexedAt });
      }
      cursor = data.cursor;
      if (!cursor || !posts.length || reachedWindowStart) break;
      if (page === maxPages - 1) truncated = true;
    }
  }
  return { authors: [...authors.values()], postsRead, pagesRead, truncated };
}

async function hydrateProfiles(fetchFn, token, authors) {
  const matchedAt = new Map(authors.map(author => [author.did, author.matchedAt]));
  const profiles = [];
  for (let index = 0; index < authors.length; index += 25) {
    const data = await requestJson(fetchFn, 'app.bsky.actor.getProfiles', {
      token, params: { actors: authors.slice(index, index + 25).map(author => author.did) },
    });
    profiles.push(...data.profiles.map(profile => ({ ...profile, matchedAt: matchedAt.get(profile.did) ?? '' })));
  }
  return profiles;
}

async function inspectProfilePolicy(fetchFn, token, profile) {
  const data = await requestJson(fetchFn, 'app.bsky.feed.getAuthorFeed', {
    token,
    params: { actor: profile.did, limit: 50, filter: 'posts_no_replies' },
  });
  const feed = data.feed ?? [];
  // Repost conta como atividade pela data do repost, não do post original.
  const activity = feed
    .map(item => item.reason?.indexedAt ?? item.post?.indexedAt)
    .filter(value => value && !Number.isNaN(Date.parse(value)))
    .sort();
  return {
    adult: detectAdultContent(profile, feed),
    nationality: detectBrazilianProfile(profile, feed),
    latestActivityAt: activity.at(-1) ?? null,
  };
}

export const normalizeSeedAccounts = value => [...new Set(
  (Array.isArray(value) ? value : String(value ?? '').split(','))
    .map(handle => String(handle).trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean),
)];

// Seguidores de perfis do mesmo nicho já mostraram interesse pelo assunto. Cada
// execução lê algumas páginas de um perfil de referência e guarda onde parou;
// ao terminar a lista de um perfil, passa para o próximo.
async function seedFollowers(fetchFn, token, seedAccounts, seedState, pages) {
  if (!seedAccounts.length) return { authors: [], seed: null, pagesRead: 0 };
  seedState.cursors ??= {};
  const index = (Number(seedState.index) || 0) % seedAccounts.length;
  const seed = seedAccounts[index];
  let cursor = seedState.cursors[seed] || undefined;
  const authors = [];
  let pagesRead = 0;
  for (let page = 0; page < pages; page++) {
    const data = await requestJson(fetchFn, 'app.bsky.graph.getFollowers', {
      token, params: { actor: seed, limit: 100, ...(cursor && { cursor }) },
    });
    pagesRead++;
    authors.push(...(data.followers ?? []).map(follower => ({ ...follower, matchedAt: '', fromSeed: seed })));
    cursor = data.cursor;
    if (!cursor || !(data.followers ?? []).length) break;
  }
  if (cursor) seedState.cursors[seed] = cursor;
  else {
    delete seedState.cursors[seed];
    seedState.index = (index + 1) % seedAccounts.length;
  }
  return { authors, seed, pagesRead };
}

const follow = (fetchFn, session, did) => requestJson(fetchFn, 'com.atproto.repo.createRecord', {
  token: session.accessJwt,
  body: {
    repo: session.did,
    collection: 'app.bsky.graph.follow',
    record: { $type: 'app.bsky.graph.follow', subject: did, createdAt: new Date().toISOString() },
  },
});

const delay = milliseconds => new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds));

export async function runAutomation({
  account,
  execute = false,
  windowMinutes = DEFAULTS.windowMinutes,
  ratioPct = DEFAULTS.ratioPct,
  maxFollows = DEFAULTS.maxFollows,
  maxPages = DEFAULTS.maxPages,
  searchTerms = [],
  now = new Date(),
  fetchFn = fetch,
  sleepFn = delay,
  random = Math.random,
  recordHistory = true,
  excludedDids = new Set(),
  seedAccounts = [],
  seedPages = DEFAULTS.seedPages,
  seedActivityDays = DEFAULTS.seedActivityDays,
  seedState = {},
} = {}) {
  if (!account?.handle || !account?.appPassword)
    throw new Error('Conta sem handle ou app password no config.js.');

  windowMinutes = positive(windowMinutes, DEFAULTS.windowMinutes);
  ratioPct = positive(ratioPct, DEFAULTS.ratioPct);
  maxFollows = Math.min(100, Math.floor(positive(maxFollows, DEFAULTS.maxFollows)));
  maxPages = Math.floor(positive(maxPages, DEFAULTS.maxPages));
  searchTerms = normalizeSearchTerms(searchTerms);
  seedAccounts = normalizeSeedAccounts(seedAccounts);
  seedPages = Math.min(10, Math.floor(positive(seedPages, DEFAULTS.seedPages)));
  seedActivityDays = positive(seedActivityDays, DEFAULTS.seedActivityDays);

  const session = await login(fetchFn, account);
  const since = new Date(now.getTime() - windowMinutes * 60000).toISOString();
  const search = await recentAuthors(fetchFn, session.accessJwt, { since, maxPages, searchTerms });
  const seeds = await seedFollowers(fetchFn, session.accessJwt, seedAccounts, seedState, seedPages);
  // Quem postou agora vem primeiro; seguidores de perfis de referência entram depois.
  const searchDids = new Set(search.authors.map(author => author.did));
  const authors = [...search.authors, ...seeds.authors.filter(author => !searchDids.has(author.did))];
  const profiles = await hydrateProfiles(fetchFn, session.accessJwt, authors);
  const fromSeed = new Map(authors.filter(author => author.fromSeed).map(author => [author.did, author.fromSeed]));
  const activityCutoff = new Date(now.getTime() - seedActivityDays * 86400000).toISOString();
  const eligibleProfiles = profiles
    .filter(profile => profile.did !== session.did)
    .filter(profile => !excludedDids.has(profile.did))
    .filter(profile => !profile.viewer?.following && !profile.viewer?.blocking && !profile.viewer?.blockedBy)
    .filter(profile => dentroDaProporcao(profile.followersCount, profile.followsCount, ratioPct))
    .sort((a, b) => b.matchedAt.localeCompare(a.matchedAt));

  const candidates = [];
  const adultProfilesSkipped = [];
  const nonBrazilianProfilesSkipped = [];
  const adultCheckFailures = [];
  const inactiveSeedProfilesSkipped = [];
  let profilesCheckedForAdultContent = 0;
  for (const profile of eligibleProfiles) {
    if (candidates.length >= maxFollows) break;
    profilesCheckedForAdultContent++;
    try {
      const inspection = await inspectProfilePolicy(fetchFn, session.accessJwt, profile);
      if (inspection.adult.adult) {
        adultProfilesSkipped.push({
          did: profile.did,
          handle: profile.handle,
          labels: inspection.adult.labels,
          explicitText: inspection.adult.explicitText,
        });
        continue;
      }
      if (inspection.nationality.status === 'non_brazilian') {
        nonBrazilianProfilesSkipped.push({
          did: profile.did,
          handle: profile.handle,
          signals: inspection.nationality.reasons,
        });
        continue;
      }
      // Seguidor de perfil de referência pode estar parado há meses; só vale quem postou recentemente.
      if (fromSeed.has(profile.did) &&
          (!inspection.latestActivityAt || inspection.latestActivityAt < activityCutoff)) {
        inactiveSeedProfilesSkipped.push({ did: profile.did, handle: profile.handle });
        continue;
      }
      candidates.push(profile);
    } catch (error) {
      // Falha fechada: sem conseguir verificar, o perfil não é seguido.
      adultCheckFailures.push({ did: profile.did, handle: profile.handle, error: error.message });
    }
  }

  const followed = [];
  const failures = [];
  if (execute) {
    for (const [index, profile] of candidates.entries()) {
      try {
        await follow(fetchFn, session, profile.did);
        followed.push({ did: profile.did, handle: profile.handle, fromSeed: fromSeed.get(profile.did) ?? null });
      } catch (error) {
        failures.push({ did: profile.did, handle: profile.handle, error: error.message });
      }
      if (index < candidates.length - 1) {
        const wait = Math.floor(random() * (WAIT.max - WAIT.min + 1)) + WAIT.min;
        await sleepFn(wait);
      }
    }
  }

  const summary = {
    at: now.toISOString(),
    account: session.handle,
    mode: execute ? 'execute' : 'dry-run',
    windowMinutes,
    ratioPct,
    searchTerms,
    maxFollows,
    maxPages,
    pagesRead: search.pagesRead,
    postsRead: search.postsRead,
    uniqueAuthors: search.authors.length,
    seedAccount: seeds.seed,
    seedPagesRead: seeds.pagesRead,
    seedFollowersRead: seeds.authors.length,
    inactiveSeedProfilesSkippedCount: inactiveSeedProfilesSkipped.length,
    followedFromSeedCount: followed.filter(item => item.fromSeed).length,
    profilesCheckedForAdultContent,
    adultProfilesSkipped,
    nonBrazilianProfilesSkipped,
    adultCheckFailures,
    candidates: candidates.map(({ did, handle, followersCount, followsCount, matchedAt }) =>
      ({ did, handle, followersCount, followsCount, matchedAt })),
    followed,
    failures,
    truncated: search.truncated,
  };
  if (recordHistory) await appendFile(HISTORY, JSON.stringify(summary) + '\n', { mode: 0o600 });
  return summary;
}

export async function loadAccounts(configPath = resolve(ROOT, 'config.js')) {
  const source = await readFile(configPath, 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(source, sandbox, { filename: configPath, timeout: 1000 });
  return [sandbox.window.BSKY ?? []].flat().filter(account => account?.handle && account?.appPassword);
}

// O arquivo de estado é compartilhado com o unfollow; aqui só mexemos em followSeed.
async function readStateFile(statePath) {
  try {
    return JSON.parse(await readFile(statePath, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error(`Estado de unfollow inválido: ${error.message}`);
  }
}

async function saveSeedState(statePath, seedState) {
  const state = await readStateFile(statePath);
  state.followSeed = seedState;
  const temporary = statePath + '.tmp';
  await writeFile(temporary, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await rename(temporary, statePath);
}

export async function loadExcludedDids(statePath = STATE) {
  try {
    const state = JSON.parse(await readFile(statePath, 'utf8'));
    return new Set(Object.keys(state.unfollowed ?? {}));
  } catch (error) {
    if (error.code === 'ENOENT') return new Set();
    throw new Error(`Estado de unfollow inválido: ${error.message}`);
  }
}

async function main() {
  const cloudAccount = process.env.BSKY_HANDLE && process.env.BSKY_APP_PASSWORD
    ? { handle: process.env.BSKY_HANDLE, appPassword: process.env.BSKY_APP_PASSWORD }
    : null;
  const accounts = cloudAccount ? [cloudAccount] : await loadAccounts();
  const selectedHandle = process.env.AUTO_FOLLOW_HANDLE?.replace(/^@/, '').toLowerCase();
  const account = selectedHandle
    ? accounts.find(item => item.handle.replace(/^@/, '').toLowerCase() === selectedHandle)
    : accounts[0];
  if (!account) throw new Error(selectedHandle
    ? `A conta @${selectedHandle} não está no config.js.`
    : 'Nenhuma conta configurada no config.js.');

  const statePath = resolve(ROOT, process.env.AUTO_FOLLOW_STATE_FILE || '.auto-follow-state.json');
  const execute = process.argv.includes('--execute');
  const seedState = structuredClone((await readStateFile(statePath)).followSeed ?? {});
  const summary = await runAutomation({
    account,
    execute,
    windowMinutes: process.env.AUTO_FOLLOW_WINDOW_MINUTES,
    ratioPct: process.env.AUTO_FOLLOW_RATIO_PCT,
    searchTerms: process.env.AUTO_FOLLOW_SEARCH_TERMS,
    maxFollows: process.env.AUTO_FOLLOW_MAX_FOLLOWS,
    maxPages: process.env.AUTO_FOLLOW_MAX_PAGES,
    seedAccounts: process.env.AUTO_FOLLOW_SEED_ACCOUNTS,
    seedPages: process.env.AUTO_FOLLOW_SEED_PAGES,
    seedActivityDays: process.env.AUTO_FOLLOW_SEED_ACTIVITY_DAYS,
    seedState,
    excludedDids: await loadExcludedDids(statePath),
  });
  // Simulação não avança a posição na lista de seguidores dos perfis de referência.
  if (execute && summary.seedAccount) await saveSeedState(statePath, seedState);
  const {
    account: _account,
    candidates,
    followed,
    failures,
    adultProfilesSkipped,
    nonBrazilianProfilesSkipped,
    adultCheckFailures,
    ...metrics
  } = summary;
  console.log(JSON.stringify({
    ...metrics,
    adultProfilesSkippedCount: adultProfilesSkipped.length,
    nonBrazilianProfilesSkippedCount: nonBrazilianProfilesSkipped.length,
    adultCheckFailuresCount: adultCheckFailures.length,
    candidatesCount: candidates.length,
    followedCount: followed.length,
    failuresCount: failures.length,
  }, null, 2));
  if (!process.argv.includes('--execute'))
    console.log('\nSimulação: nenhum perfil foi seguido. Use --execute somente quando quiser efetivar os follows.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => { console.error(`Automação falhou: ${error.message}`); process.exitCode = 1; });
