import { afterEach, describe, expect, it } from "vitest";
import { getNews, pageImage, parseFeed, setNewsFetch } from "../src/news.js";

afterEach(() => setNewsFetch((...a) => globalThis.fetch(...a)));

const rss = (item: string) => `<rss><channel><item>${item}</item></channel></rss>`;

describe("headline pictures", () => {
  it("takes the feed's own picture", () => {
    const media = parseFeed(
      rss(
        `<title>A</title><link>https://ars.example/a</link><media:content url="https://cdn.example/a.jpg" medium="image"/>`,
      ),
      "ars",
    );
    expect(media[0]?.image).toBe("https://cdn.example/a.jpg");
    // The Verge: an <img> inside the entity-encoded article text.
    const inline = parseFeed(
      rss(
        `<title>B</title><link>https://verge.example/b</link><description>&lt;img alt="" src="https://cdn.example/b.jpg"&gt;</description>`,
      ),
      "verge",
    );
    expect(inline[0]?.image).toBe("https://cdn.example/b.jpg");
    const video = parseFeed(
      rss(
        `<title>C</title><link>https://x.example/c</link><media:content url="https://cdn.example/c.mp4" medium="video"/>`,
      ),
      "x",
    );
    expect(video[0]?.image).toBeNull();
  });

  it("reads a page's share picture, in either attribute order", () => {
    expect(
      pageImage('<meta property="og:image" content="/img/card.png">', "https://site.example/post"),
    ).toBe("https://site.example/img/card.png");
    expect(
      pageImage(
        '<meta content="https://cdn.example/t.png" name="twitter:image">',
        "https://s.example",
      ),
    ).toBe("https://cdn.example/t.png");
    expect(
      pageImage(
        "<meta property='og:image' content='http://plain.example/i.png'>",
        "https://s.example",
      ),
    ).toBeNull();
  });

  it("gives links without a picture the linked page's, never fetching local addresses", async () => {
    const asked: string[] = [];
    setNewsFetch((async (input: string | URL | Request) => {
      const url = String(input);
      asked.push(url);
      if (url.includes("hn.algolia.com"))
        return Response.json({
          hits: [
            {
              objectID: "1",
              title: "Post",
              url: "https://blog.example/post",
              points: 10,
              num_comments: 1,
              created_at_i: 1,
            },
            {
              objectID: "2",
              title: "Local",
              url: "http://localhost:8080/admin",
              points: 5,
              num_comments: 0,
              created_at_i: 1,
            },
          ],
        });
      if (url === "https://blog.example/post")
        return new Response(
          '<html><head><meta property="og:image" content="https://blog.example/card.jpg"></head>',
          {
            headers: { "content-type": "text/html" },
          },
        );
      throw new Error("offline");
    }) as typeof fetch);
    const r = await getNews({ refresh: true, platforms: [] });
    const byId = new Map(r.items.map((i) => [i.id, i]));
    expect(byId.get("hn:1")?.image).toBe("https://blog.example/card.jpg");
    expect(byId.get("hn:2")?.image ?? null).toBeNull();
    expect(asked.some((u) => u.includes("localhost"))).toBe(false);
  });
});
