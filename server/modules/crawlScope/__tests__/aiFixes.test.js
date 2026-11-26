const test = require("node:test");
const assert = require("node:assert/strict");
const aiFixes = require("../aiFixes");

const HTML = `<!doctype html><html><head><title>Teeth Whitening | Bright Dental</title></head>
<body><main><h1>Teeth whitening in Boston</h1>
<figure><img src="/img/whitening-before-after.jpg"><figcaption>Before and after a 60-minute in-office whitening</figcaption></figure>
<p>Read our guide. <a href="/guides/whitening">Click here</a></p>
</main></body></html>`;

function stubClient(answer) {
  const calls = [];
  return {
    calls,
    model: "stub-model",
    provider: "openai",
    chat: {
      completions: {
        create: async (params) => {
          calls.push(params);
          const items = JSON.parse(params.messages[1].content[0].text).items;
          return { choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ fixes: items.map(answer) }) } }] };
        },
      },
    },
  };
}

const page = "https://example.com/whitening";
const findings = [
  { id: "f1", ruleId: "image-alt-missing", url: page, targetUrl: "https://example.com/img/whitening-before-after.jpg", detail: "alt attribute is missing: img" },
  { id: "f2", ruleId: "anchor-nondescriptive", url: page, targetUrl: "https://example.com/guides/whitening", detectedValue: "Click here" },
  { id: "f3", ruleId: "meta-missing", url: page },
  { id: "f4", ruleId: "page-4xx", url: page },
];

test("writes one fix per supported finding, with the exact tag to paste", async () => {
  const client = stubClient((item) => ({ id: item.id, value: `fix for ${item.kind}`, why: "because" }));
  const { fixes, errors } = await aiFixes.suggestFixes(findings, { client, fetchPage: async () => HTML });
  // page-4xx has no copy to write; it gets a general fix.
  assert.deepEqual(Object.keys(fixes).sort(), ["f1", "f2", "f3", "f4"]);
  assert.equal(fixes.f4.kind, "general");
  assert.deepEqual(errors, {});
  assert.equal(fixes.f1.snippet, '<img src="https://example.com/img/whitening-before-after.jpg" alt="fix for alt">');
  assert.equal(fixes.f2.snippet, '<a href="https://example.com/guides/whitening">fix for anchor</a>');
  assert.equal(fixes.f3.snippet, '<meta name="description" content="fix for meta">');
  assert.equal(fixes.f1.context, "live page");
  // One page, one call; the image is attached and its caption is in the context.
  assert.equal(client.calls.length, 1);
  const parts = client.calls[0].messages[1].content;
  assert.ok(parts.some((p) => p.type === "image_url"));
  const sent = JSON.parse(parts[0].text);
  assert.match(sent.items.find((i) => i.id === "f1").caption, /60-minute in-office whitening/);
  assert.equal(sent.items.find((i) => i.id === "f2").currentLabel, "Click here");
});

test("a decorative image gets alt=\"\"", async () => {
  const client = stubClient((item) => ({ id: item.id, value: "", decorative: true }));
  const { fixes } = await aiFixes.suggestFixes([findings[0]], { client, fetchPage: async () => HTML });
  assert.equal(fixes.f1.decorative, true);
  assert.match(fixes.f1.snippet, /alt=""/);
});

test("falls back to the stored crawl when the page cannot be fetched", async () => {
  const client = stubClient((item) => ({ id: item.id, value: "A title" }));
  const storedPages = new Map([[page, { title: "Old", contentSample: "Whitening in Boston" }]]);
  const { fixes } = await aiFixes.suggestFixes([findings[2]], {
    client, storedPages, fetchPage: async () => { throw new Error("403"); },
  });
  assert.equal(fixes.f3.context, "stored crawl");
  assert.match(client.calls[0].messages[1].content[0].text, /Whitening in Boston/);
});

test("retries without images when the provider cannot fetch one", async () => {
  let n = 0;
  const client = stubClient((item) => ({ id: item.id, value: "Before and after whitening" }));
  const create = client.chat.completions.create;
  client.chat.completions.create = async (params) => {
    n += 1;
    if (params.messages[1].content.some((p) => p.type === "image_url")) throw new Error("image download failed");
    return create(params);
  };
  const { fixes } = await aiFixes.suggestFixes([findings[0]], { client, fetchPage: async () => HTML });
  assert.equal(n, 2);
  assert.equal(fixes.f1.sawImage, false);
});

test("a missing answer is reported, not invented", async () => {
  const client = stubClient(() => ({ id: "other", value: "x" }));
  const { fixes, errors } = await aiFixes.suggestFixes([findings[2]], { client, fetchPage: async () => HTML });
  assert.deepEqual(fixes, {});
  assert.ok(errors.f3);
});

test("the client's rule list matches the server's", async () => {
  const { AI_FIX_RULES } = await import("../../../../client/src/components/crawlScope/aiFixRules.js");
  assert.deepEqual(Object.keys(AI_FIX_RULES).sort(), Object.keys(aiFixes.KIND_BY_RULE).sort());
});

test("English copy that comes back in another language is asked for again", async () => {
  let n = 0;
  const client = stubClient((item) => ({
    id: item.id,
    value: n === 1 ? "Ilustración comparando tratamientos profesionales para usar en casa" : "Comparison of in-office and at-home whitening",
  }));
  const create = client.chat.completions.create;
  client.chat.completions.create = async (params) => { n += 1; return create(params); };
  const { fixes } = await aiFixes.suggestFixes([findings[0]], { client, fetchPage: async () => HTML.replace("<html>", '<html lang="en">') });
  assert.equal(n, 2);
  assert.equal(fixes.f1.value, "Comparison of in-office and at-home whitening");
  assert.match(client.calls[0].messages[0].content, /every "value" in English only/);
});

test("a broken image gets the specific change: the live check and the working file it meant", async () => {
  const broken = {
    id: "b1", ruleId: "broken-internal-image", url: page,
    targetUrl: "https://example.com/files/2026-09/hero-banner-1200x600.webp",
    detail: "HTTP 404", detectedValue: '<img src="/files/2026-09/hero-banner-1200x600.webp">',
  };
  const client = stubClient((item) => ({
    id: item.id,
    value: `Point the image at ${item.candidates[0]}`,
    before: '<img src="/files/2026-09/hero-banner-1200x600.webp">',
    after: `<img src="${item.candidates[0]}">`,
  }));
  const probed = [];
  const { fixes } = await aiFixes.suggestFixes([broken], {
    client,
    fetchPage: async () => HTML,
    probe: async (url) => { probed.push(url); return { status: 404, finalUrl: null }; },
    workingUrls: [
      { url: "https://example.com/files/2026-10/hero-banner.webp", contentType: "image/webp" },
      { url: "https://example.com/hero-banner", contentType: "text/html" },
    ],
    catalog: new Map([["broken-internal-image", { title: "Broken internal images", recommendation: "Restore the image." }]]),
  });
  assert.deepEqual(probed, [broken.targetUrl]);
  const sent = JSON.parse(client.calls[0].messages[1].content[0].text).items[0];
  assert.equal(sent.kind, "general");
  assert.deepEqual(sent.targetCheck, { status: 404, finalUrl: null });
  assert.deepEqual(sent.candidates, ["https://example.com/files/2026-10/hero-banner.webp"]);
  assert.equal(sent.rule.title, "Broken internal images");
  assert.equal(fixes.b1.snippet, '<img src="https://example.com/files/2026-10/hero-banner.webp">');
  assert.match(fixes.b1.before, /1200x600/);
});
