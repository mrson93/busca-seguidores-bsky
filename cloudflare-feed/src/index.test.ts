import { describe, expect, it, vi } from "vitest";

import { feedSkeleton, handle, parseTerms } from "./index";

const env = { FEED_PUBLISHER_DID: "did:plc:eu", FEED_RKEY: "promocoes", FEED_TERMS: "cupom, promoção, cupom" };
const feedUri = "at://did:plc:eu/app.bsky.feed.generator/promocoes";

const post = (uri: string, indexedAt: string, extra = {}) => ({ uri, indexedAt, ...extra });

describe("feedSkeleton", () => {
  it("junta os termos, remove repetidos e adultos e ordena do mais novo", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const q = new URL(String(input)).searchParams.get("q");
      const posts =
        q === "cupom"
          ? [post("at://a", "2026-12-05T10:00:00Z"), post("at://b", "2026-12-05T08:00:00Z")]
          : [
              post("at://a", "2026-12-05T10:00:00Z"),
              post("at://c", "2026-12-05T09:00:00Z"),
              post("at://x", "2026-12-05T11:00:00Z", { labels: [{ val: "porn" }] }),
            ];
      return new Response(JSON.stringify({ posts }));
    });

    const result = await feedSkeleton(parseTerms(env.FEED_TERMS), { limit: 2 }, fetcher);

    expect(fetcher).toHaveBeenCalledTimes(2);
    const url = new URL(String(fetcher.mock.calls[0][0]));
    expect(url.searchParams.get("lang")).toBe("pt");
    expect(url.searchParams.get("sort")).toBe("latest");
    expect(result).toEqual({ feed: [{ post: "at://a" }, { post: "at://c" }], cursor: "2026-12-05T09:00:00Z" });
  });

  it("usa o cursor como limite superior e ignora termo que falhar", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.get("q") === "promoção") return new Response("{}", { status: 500 });
      expect(url.searchParams.get("until")).toBe("2026-12-05T09:00:00Z");
      return new Response(JSON.stringify({ posts: [post("at://c", "2026-12-05T09:00:00Z"), post("at://b", "2026-12-05T08:00:00Z")] }));
    });

    const result = await feedSkeleton(["cupom", "promoção"], { cursor: "2026-12-05T09:00:00Z" }, fetcher);

    expect(result).toEqual({ feed: [{ post: "at://b" }], cursor: "2026-12-05T08:00:00Z" });
  });
});

describe("handle", () => {
  const request = (path: string) => new Request(`https://feed.exemplo.dev${path}`);

  it("publica o documento did:web e descreve o feed", async () => {
    const did = await (await handle(request("/.well-known/did.json"), env)).json();
    expect(did).toMatchObject({ id: "did:web:feed.exemplo.dev", service: [{ serviceEndpoint: "https://feed.exemplo.dev" }] });
    const descricao = await (await handle(request("/xrpc/app.bsky.feed.describeFeedGenerator"), env)).json();
    expect(descricao).toEqual({ did: "did:web:feed.exemplo.dev", feeds: [{ uri: feedUri }] });
  });

  it("recusa feed desconhecido e responde o esqueleto do feed certo", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ posts: [] })));
    const errado = await handle(request("/xrpc/app.bsky.feed.getFeedSkeleton?feed=at://outro"), env, fetcher);
    expect(errado.status).toBe(400);
    const certo = await handle(
      request(`/xrpc/app.bsky.feed.getFeedSkeleton?feed=${encodeURIComponent(feedUri)}&limit=5`),
      env,
      fetcher,
    );
    expect(await certo.json()).toEqual({ feed: [] });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
