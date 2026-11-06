import { describe, it, expect } from "vitest";
import { mapXPublicPost, mapXPublicPosts, mapXPublicProfile, postIdToIso, recordsHtml } from "./x-public.js";

/** The markup X serves a logged-out visitor: Tailwind classes, no data-testid. */
function post(o: {
  by?: string;
  id: string;
  text: string[];
  stats?: string;
  quoted?: string;
  pinned?: boolean;
  photo?: boolean;
}): string {
  const by = o.by ?? "ada";
  return `<article class="flex flex-col gap-1">
    ${o.pinned ? "<div><span>Pinned</span></div>" : ""}
    <div class="flex gap-2"><a href="/${by}"><div class="x-avatar"></div></a>
    <div class="flex min-w-0 flex-1 flex-col gap-3">
      <span><a href="/${by}"><div>Display Name</div></a><a href="/${by}"><span>@${by}</span></a></span>
      <span><a href="/${by}/status/${o.id}">Nov 3</a></span>
      ${o.text.map((t) => `<div dir="auto" class="whitespace-pre-wrap">${t}</div>`).join("")}
      ${o.photo ? `<a href="/${by}/status/${o.id}/photo/1"><div></div></a>` : ""}
      ${o.quoted ?? ""}
      <div aria-label="${o.stats ?? "82 replies, 8 reposts, 97 likes, 36 bookmarks, 6943 views"}" role="group"></div>
    </div></div></article>`;
}

function page(...posts: string[]): string {
  return `<html><body><main>
    <div><span><h1><span>Ada Lovelace</span></h1></span><span>@ada</span>
    <div dir="auto">Writes about engines.

Always hiring</div>
    <a href="/ada/following">600 Following</a><a href="/ada/verified_followers">138.4K Followers</a></div>
    ${posts.join("")}
    <h2>Log in or sign up for X</h2></main></body></html>`;
}

describe("postIdToIso", () => {
  it("reads the creation time out of the post id", () => {
    expect(postIdToIso("2117681681658437728")).toBe("2026-11-03T18:13:52.187Z");
  });
  it("returns undefined for something that is not a post id", () => {
    expect(postIdToIso("nope")).toBeUndefined();
  });
  it("returns undefined for an id from before ids carried a time", () => {
    expect(postIdToIso("20000000000")).toBeUndefined();
  });
});

describe("mapXPublicPosts", () => {
  it("reads a post's id, words, author, time and counts", () => {
    const [r] = mapXPublicPosts(page(post({ id: "2117681681658437728", text: ["hello\n\nworld"] })), "ada");
    expect(r).toMatchObject({
      id: "2117681681658437728",
      url: "https://x.com/ada/status/2117681681658437728",
      createdAt: "2026-11-03T18:13:52.187Z",
    });
    expect(r!.fields).toMatchObject({
      text: "hello\n\nworld",
      screenName: "ada",
      replyCount: 82,
      retweetCount: 8,
      favoriteCount: 97,
      isRetweet: false,
    });
  });

  it("reads singular counts", () => {
    const html = page(post({ id: "2117681681658437728", text: ["x"], stats: "1 reply, 1 repost, 1 like, 6 views" }));
    expect(mapXPublicPosts(html, "ada")[0]!.fields).toMatchObject({ replyCount: 1, retweetCount: 1, favoriteCount: 1 });
  });

  it("joins the title and body of a long-form article", () => {
    const html = page(post({ id: "2117681681658437728", text: ["The title", "The body"] }));
    expect(mapXPublicPosts(html, "ada")[0]!.fields.text).toBe("The title\n\nThe body");
  });

  it("keeps a quoted post out of the author's own words and counts it once", () => {
    const quoted = post({ by: "grace", id: "2117675460884934784", text: ["the quoted words"] });
    const records = mapXPublicPosts(page(post({ id: "2117681681658437728", text: ["my take"], quoted })), "ada");
    expect(records).toHaveLength(1);
    expect(records[0]!.fields).toMatchObject({
      text: "my take",
      isQuote: true,
      quotedScreenName: "grace",
      quotedText: "the quoted words",
    });
  });

  it("marks a repost of someone else's post", () => {
    const records = mapXPublicPosts(page(post({ by: "grace", id: "2117681681658437728", text: ["theirs"] })), "ada");
    expect(records[0]!.fields).toMatchObject({ screenName: "grace", isRetweet: true });
  });

  it("flags a post that carries a photo", () => {
    const html = page(post({ id: "2117681681658437728", text: ["see"], photo: true }));
    expect(mapXPublicPosts(html, "ada")[0]!.fields.mediaTypes).toEqual(["photo"]);
  });

  it("puts the newest post first, ahead of an old pinned one", () => {
    const html = page(
      post({ id: "2085780032031760694", text: ["pinned"], pinned: true }),
      post({ id: "2117681681658437728", text: ["new"] }),
    );
    expect(mapXPublicPosts(html, "ada").map((r) => r.fields.text)).toEqual(["new", "pinned"]);
  });

  it("returns nothing for a page with no posts, such as a login wall", () => {
    expect(mapXPublicPosts("<html><body><h1>Sign in to X</h1></body></html>", "ada")).toEqual([]);
  });
});

describe("mapXPublicPost", () => {
  /** A post's own page: the main post has no link to itself, and replies follow. */
  const statusPage = `<html><body><main>
    <article class="flex flex-col gap-1">
      <a href="/ada"><span>@ada</span></a>
      <div dir="auto">the main post</div>
      <div role="link"><a href="/grace/status/2117675460884934784"></a><article>
        <a href="/grace/status/2117675460884934784">Nov 3</a><div dir="auto">quoted</div></article></div>
      <div aria-label="3 replies, 4 reposts, 5 likes" role="group"></div>
    </article>
    <article class="flex flex-col gap-1"><a href="/bob/status/2117788690340876507">Nov 4</a>
      <div dir="auto">a reply</div></article>
    </main></body></html>`;

  it("reads the main post and leaves the replies out", () => {
    const records = mapXPublicPost(statusPage, "ada", "2117681681658437728");
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: "2117681681658437728", url: "https://x.com/ada/status/2117681681658437728" });
    expect(records[0]!.fields).toMatchObject({ text: "the main post", screenName: "ada", favoriteCount: 5, quotedText: "quoted" });
  });

  it("returns nothing when the page has no post", () => {
    expect(mapXPublicPost("<html><body><h1>Sign in to X</h1></body></html>", "ada", "2117681681658437728")).toEqual([]);
  });
});

describe("mapXPublicProfile", () => {
  it("reads the name, bio and follower counts from the page header", () => {
    const [r] = mapXPublicProfile(page(), "ada");
    expect(r).toMatchObject({ id: "ada", url: "https://x.com/ada" });
    expect(r!.fields).toMatchObject({
      handle: "ada",
      name: "Ada Lovelace",
      description: "Writes about engines.\n\nAlways hiring",
      followerCount: 138400,
      followingCount: 600,
    });
  });

  it("returns nothing when the page has no profile header", () => {
    expect(mapXPublicProfile("<html><body></body></html>", "ada")).toEqual([]);
  });

  it("does not mistake a login wall's heading for a name", () => {
    expect(mapXPublicProfile("<html><body><h1>Sign in to X</h1></body></html>", "ada")).toEqual([]);
  });

  it("reads millions in follower counts", () => {
    const html = `<h1>Ada</h1><a href="/ada/following">12 Following</a><a href="/ada/followers">1.2M Followers</a>`;
    expect(mapXPublicProfile(html, "ada")[0]!.fields.followerCount).toBe(1200000);
  });
});

describe("recordsHtml", () => {
  it("renders records as a small page with the words escaped", () => {
    const html = recordsHtml([{ id: "1", url: "https://x.com/ada/status/1", fields: { text: "a <b> & c" } }]);
    expect(html).toContain("a &lt;b&gt; &amp; c");
    expect(html).toContain('href="https://x.com/ada/status/1"');
  });
});
