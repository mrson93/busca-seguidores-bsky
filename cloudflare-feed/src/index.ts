// Feed "Promoções Brasil": um feed generator sem banco de dados. A cada pedido do app do
// Bluesky, busca posts recentes em português com termos de promoção na busca pública e
// devolve só as referências (o app do Bluesky é quem monta os posts).

export type FeedEnv = {
  FEED_PUBLISHER_DID: string;
  FEED_RKEY: string;
  FEED_TERMS: string;
};

type SearchPost = {
  uri: string;
  indexedAt: string;
  labels?: { val: string }[];
  author?: { labels?: { val: string }[] };
};

const SEARCH = "https://api.bsky.app/xrpc/app.bsky.feed.searchPosts";
const ADULT = new Set(["porn", "sexual", "nudity", "graphic-media"]);
const MAX_TERMS = 6;

export const parseTerms = (value: string): string[] =>
  [...new Set(value.split(",").map((term) => term.trim()).filter(Boolean))].slice(0, MAX_TERMS);

const isAdult = (post: SearchPost) =>
  [...(post.labels ?? []), ...(post.author?.labels ?? [])].some((label) => ADULT.has(label.val));

export async function feedSkeleton(
  terms: string[],
  { limit = 30, cursor }: { limit?: number; cursor?: string },
  fetcher: typeof fetch = fetch,
): Promise<{ feed: { post: string }[]; cursor?: string }> {
  limit = Math.min(Math.max(Math.floor(limit) || 30, 1), 100);
  // O cursor é a data do último post entregue; a próxima página pega o que veio antes dela.
  const until = cursor && !Number.isNaN(Date.parse(cursor)) ? cursor : undefined;
  const pages = await Promise.all(
    terms.map(async (term) => {
      const url = new URL(SEARCH);
      url.searchParams.set("q", term);
      url.searchParams.set("lang", "pt");
      url.searchParams.set("sort", "latest");
      url.searchParams.set("limit", String(limit));
      if (until) url.searchParams.set("until", until);
      const response = await fetcher(url, { headers: { "User-Agent": "promocoes-brasil-feed" } });
      if (!response.ok) return [];
      const data = (await response.json()) as { posts?: SearchPost[] };
      return data.posts ?? [];
    }),
  );
  const seen = new Set<string>();
  const posts = pages
    .flat()
    .filter((post) => post.indexedAt && (!until || post.indexedAt < until) && !isAdult(post))
    .sort((a, b) => b.indexedAt.localeCompare(a.indexedAt))
    .filter((post) => !seen.has(post.uri) && seen.add(post.uri))
    .slice(0, limit);
  const last = posts.at(-1);
  return { feed: posts.map((post) => ({ post: post.uri })), ...(last && { cursor: last.indexedAt }) };
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=60" },
  });

export async function handle(request: Request, env: FeedEnv, fetcher: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  const serviceDid = `did:web:${url.hostname}`;
  const feedUri = `at://${env.FEED_PUBLISHER_DID}/app.bsky.feed.generator/${env.FEED_RKEY}`;
  if (request.method !== "GET") return json({ error: "MethodNotAllowed" }, 405);

  switch (url.pathname) {
    case "/.well-known/did.json":
      return json({
        "@context": ["https://www.w3.org/ns/did/v1"],
        id: serviceDid,
        service: [{ id: "#bsky_fg", type: "BskyFeedGenerator", serviceEndpoint: `https://${url.hostname}` }],
      });
    case "/xrpc/app.bsky.feed.describeFeedGenerator":
      return json({ did: serviceDid, feeds: [{ uri: feedUri }] });
    case "/xrpc/app.bsky.feed.getFeedSkeleton": {
      if (url.searchParams.get("feed") !== feedUri) return json({ error: "UnknownFeed", message: "Feed desconhecido" }, 400);
      return json(
        await feedSkeleton(
          parseTerms(env.FEED_TERMS),
          { limit: Number(url.searchParams.get("limit") ?? 30), cursor: url.searchParams.get("cursor") ?? undefined },
          fetcher,
        ),
      );
    }
    default:
      return json({ error: "NotFound" }, 404);
  }
}

export default {
  fetch: (request: Request, env: FeedEnv) => handle(request, env),
};
