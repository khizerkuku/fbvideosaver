import { parseFacebookLink } from "./facebook-link.mjs";

const PAGE_HOSTS = ["facebook.com", "fb.watch"];
const MEDIA_HOSTS = ["fbcdn.net", "fbsbx.com"];
const PAGE_LIMIT = 5 * 1024 * 1024;
const SITE_URL = "https://fbvid.download/";
const SHARE_CACHE_TTL = 6 * 60 * 60;
// Cloudflare Analytics Engine all-time download_click total captured on 2026-12-31.
const HISTORICAL_DOWNLOAD_CLICKS = 87;
const SHARE_HOSTS = ["facebook.com", "www.facebook.com", "m.facebook.com"];
const DOWNLOAD_EVENTS = new Set([
  "get_video", "success", "error_invalid_link", "error_unavailable",
  "error_service", "download_click",
  "error_link_empty", "error_link_format", "error_link_unsupported", "error_link_missing_video",
  "review_star_1", "review_star_2", "review_star_3", "review_star_4", "review_star_5",
]);
const DOWNLOAD_ERROR_REASONS = {
  error_unavailable: new Set(["public_page_unavailable", "no_downloadable_stream", "facebook_login_required", "redirect_loop"]),
  error_service: new Set(["resolver_failure", "network_failure", "invalid_response", "client_processing_failure", "http_error"]),
};

function hostIsAllowed(hostname, roots) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return roots.some((root) => host === root || host.endsWith(`.${root}`));
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function validUrl(value, roots) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || !hostIsAllowed(url.hostname, roots)) return null;
  return url;
}

async function fetchFollowingAllowedRedirects(startUrl, roots, headers) {
  let url = startUrl;
  const visited = new Set();
  for (let hop = 0; hop < 6; hop += 1) {
    if (roots === PAGE_HOSTS) {
      const isVideoPath = /^\/(?:[^/]+\/)?videos\/\d+\/?$/i.test(url.pathname)
        || /^\/reel\/\d+\/?$/i.test(url.pathname);
      const isWatchVideo = /^\/watch\/?$/i.test(url.pathname) && /^\d+$/.test(url.searchParams.get("v") || "");
      if (hostIsAllowed(url.hostname, ["facebook.com"]) && (isVideoPath || isWatchVideo)) {
        // The video ID identifies the destination. Sharing metadata can restart the short-link redirect.
        url.searchParams.delete("share_url");
        if (url.searchParams.get("ref") === "sharing") url.searchParams.delete("ref");
      }
    }
    if (visited.has(url.href)) break;
    visited.add(url.href);
    const response = await fetch(url, { headers, redirect: "manual" });
    if (response.status < 300 || response.status >= 400) return response;
    const location = response.headers.get("location");
    if (!location) return response;
    const next = validUrl(new URL(location, url).href, roots);
    if (!next) throw new Error("The video host redirected to an unsupported address.");
    if (roots === PAGE_HOSTS && /^\/(?:login|checkpoint)(?:[/.]|$)/i.test(next.pathname)) {
      const error = new Error("Facebook redirected this link to a sign-in page. No public video was returned to the downloader.");
      error.code = "facebook_login_required";
      throw error;
    }
    url = next;
  }
  const error = new Error(roots === PAGE_HOSTS
    ? "Facebook could not open this link. If it opens in your browser, copy the full video address and try again."
    : "The video host redirected too many times.");
  error.code = "redirect_loop";
  throw error;
}

async function readLimited(response, maxBytes) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    text += decoder.decode(value, { stream: true });
    if (total >= maxBytes) {
      await reader.cancel();
      break;
    }
  }
  return text + decoder.decode();
}

function htmlDecode(value) {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([\da-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, decimal) => String.fromCodePoint(Number(decimal)));
}

function parseAttributes(tag) {
  const attrs = {};
  for (const match of tag.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    attrs[match[1].toLowerCase()] = htmlDecode(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

const SHARE_RESOLVERS = [
  {
    name: "domainee",
    endpoint: "https://api.domainee.dev/v1/tools/redirect-checker",
    destination(result, originalUrl) {
      if (result?.ok && result.data?.startUrl === originalUrl && result.data.hops?.at(-1)?.status === 200) {
        return result.data.finalUrl;
      }
    },
  },
  {
    name: "redirect_tester",
    endpoint: "https://redirect-tester.com/api.php",
    destination(result, originalUrl) {
      const hops = result?.result?.hops;
      if (result?.url === originalUrl && !result.error && !result.result?.error && hops?.at(-1)?.status === 200) {
        return hops.at(-1).url;
      }
    },
  },
];

function trackResolver(analytics, source, outcome, started = Date.now()) {
  try {
    analytics?.writeDataPoint({ indexes: [source], blobs: [source, outcome], doubles: [Date.now() - started] });
  } catch {
    // Analytics must not interrupt downloads.
  }
}

function canonicalVideoUrl(value) {
  const target = validUrl(value, ["facebook.com"]);
  if (!target || !SHARE_HOSTS.includes(target.hostname)) return null;
  if (/^\/(?:reel|(?:[^/]+\/)?videos)\/\d+\/?$/i.test(target.pathname)) {
    return new URL(target.pathname, "https://www.facebook.com");
  }
  const videoId = target.searchParams.get("v");
  if (/^\/watch\/?$/i.test(target.pathname) && /^\d+$/.test(videoId || "")) {
    return new URL(`/watch/?v=${videoId}`, "https://www.facebook.com");
  }
  return null;
}

async function resolveShareDestination(shareUrl, provider, analytics) {
  const resolver = new URL(provider.endpoint);
  resolver.searchParams.set("url", shareUrl.href);
  const started = Date.now();
  const signal = AbortSignal.timeout(5000);
  let outcome = "error";
  try {
    const response = await fetch(resolver, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal,
    });
    if (!response.ok) {
      outcome = response.status === 429 ? "rate_limited" : "http_error";
      return null;
    }
    const result = JSON.parse(await readLimited(response, 64 * 1024));
    const canonical = canonicalVideoUrl(provider.destination(result, shareUrl.href));
    outcome = canonical ? "success" : "no_destination";
    return canonical;
  } catch {
    if (signal.aborted) outcome = "timeout";
    return null;
  } finally {
    trackResolver(analytics, provider.name, outcome, started);
  }
}

async function shareCacheKey(shareUrl) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(shareUrl.pathname));
  const key = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return new URL(`/api/share-cache/v1/${key}`, SITE_URL).href;
}

async function fetchShareVideoPage(url, headers, analytics) {
  const shareUrl = new URL(url.pathname.replace(/\/?$/, "/"), "https://www.facebook.com");
  const cacheKey = await shareCacheKey(shareUrl);
  const cache = globalThis.caches?.default;
  let cachedUrl;
  try {
    const cached = await cache?.match(cacheKey);
    if (cached) cachedUrl = canonicalVideoUrl(await cached.text());
  } catch {
    // Continue with normal resolution if the edge cache is unavailable.
  }
  if (cachedUrl) {
    try {
      const page = await readVideoPage(await fetchFollowingAllowedRedirects(cachedUrl, PAGE_HOSTS, headers));
      if (page && Object.values(page.candidates).some((urls) => urls.length)) {
        trackResolver(analytics, "cache", "hit");
        return { page, cacheStatus: "HIT" };
      }
    } catch {
      // Refresh stale mappings through the regular share resolution path.
    }
    trackResolver(analytics, "cache", "stale");
  } else {
    trackResolver(analytics, "cache", "miss");
  }

  const started = Date.now();
  try {
    const response = await fetchFollowingAllowedRedirects(url, PAGE_HOSTS, headers);
    const page = await readVideoPage(response);
    trackResolver(analytics, "facebook", page && Object.values(page.candidates).some((urls) => urls.length) ? "success" : "no_video", started);
    return { page, cacheKey, canonical: canonicalVideoUrl(response.url), cacheStatus: "MISS" };
  } catch (error) {
    trackResolver(analytics, "facebook", ["facebook_login_required", "redirect_loop"].includes(error?.code) ? error.code : "error", started);
    if (!["facebook_login_required", "redirect_loop"].includes(error?.code)) throw error;
    for (const provider of SHARE_RESOLVERS) {
      const canonical = await resolveShareDestination(shareUrl, provider, analytics);
      if (!canonical) continue;
      const page = await readVideoPage(await fetchFollowingAllowedRedirects(canonical, PAGE_HOSTS, headers));
      return { page, cacheKey, canonical, cacheStatus: "MISS" };
    }
    trackResolver(analytics, "share", "unresolved");
    throw error;
  }
}

async function fetchPublicVideoPage(url, headers) {
  try {
    return await fetchFollowingAllowedRedirects(url, PAGE_HOSTS, headers);
  } catch (error) {
    if (!["facebook_login_required", "redirect_loop"].includes(error?.code)) throw error;
    const isShortLink = ["fb.watch", "www.fb.watch"].includes(url.hostname)
      && /^\/[a-z0-9_-]+\/?$/i.test(url.pathname);
    if (!isShortLink) throw error;

    // The official public embed can identify the original post even when the short URL loops.
    // Use only the cited public Facebook page URL. Never execute the embed HTML.
    let canonical;
    try {
      const embedUrl = new URL("https://graph.facebook.com/v27.0/oembed_video");
      embedUrl.searchParams.set("url", `https://fb.watch${url.pathname}`);
      const response = await fetch(embedUrl, {
        redirect: "manual",
        headers: { accept: "application/json", "user-agent": headers["user-agent"] },
        signal: AbortSignal.timeout(8000),
      });
      if (response.ok) {
        const embed = JSON.parse(await readLimited(response, 64 * 1024));
        if (embed.type === "video" && typeof embed.html === "string") {
          const quote = embed.html.match(/<blockquote\b[^>]*>/i);
          if (quote) canonical = validUrl(parseAttributes(quote[0]).cite, ["facebook.com"]);
        }
      }
    } catch {
      // If public metadata is unavailable, keep the original redirect error.
    }
    if (!canonical) throw error;
    return fetchFollowingAllowedRedirects(canonical, PAGE_HOSTS, headers);
  }
}

function unescapeJsonString(value) {
  try {
    return JSON.parse(`"${value}"`);
  } catch {
    return value.replace(/\\\//g, "/").replace(/\\u0026/gi, "&").replace(/\\u003d/gi, "=");
  }
}

function resolveCandidates(html) {
  const candidates = { hd: [], sd: [], auto: [] };
  let title = "Facebook video";
  let thumbnailUrl;
  const add = (bucket, value) => {
    if (!value) return;
    let url;
    try {
      url = new URL(htmlDecode(value.replace(/\\\//g, "/").replace(/\\u0026/gi, "&").replace(/\\u003d/gi, "=")));
    } catch {
      return;
    }
    if (url.protocol === "https:" && hostIsAllowed(url.hostname, MEDIA_HOSTS)) {
      const normalized = url.href;
      if (!Object.values(candidates).flat().includes(normalized)) candidates[bucket].push(normalized);
    }
  };

  for (const rawTag of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttributes(rawTag[0]);
    const key = (attrs.property || attrs.name || "").toLowerCase();
    if (key === "og:title" && attrs.content) title = attrs.content.slice(0, 180);
    if (!thumbnailUrl && ["og:image", "og:image:secure_url", "og:image:url"].includes(key) && attrs.content) {
      thumbnailUrl = validUrl(attrs.content, MEDIA_HOSTS)?.href;
    }
    if (["og:video", "og:video:url", "og:video:secure_url"].includes(key)) add("auto", attrs.content);
  }

  const fields = /"(playable_url_quality_hd|browser_native_hd_url|hd_src|playable_url|browser_native_sd_url|sd_src|og:video(?::url|:secure_url)?)"\s*:\s*"((?:\\.|[^"\\])*)"/gi;
  for (const match of html.matchAll(fields)) {
    const field = match[1].toLowerCase();
    const quality = field.includes("hd") || field === "hd_src" ? "hd" : field.includes("sd") || field === "sd_src" ? "sd" : "auto";
    add(quality, unescapeJsonString(match[2]));
  }
  return { title, thumbnailUrl, candidates };
}

async function readVideoPage(response) {
  if (!response.ok || !/text\/html|application\/xhtml\+xml/i.test(response.headers.get("content-type") || "")) return null;
  return resolveCandidates(await readLimited(response, PAGE_LIMIT));
}

async function resolveVideo(request, env, ctx) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: "Send a JSON body containing a Facebook video URL." }, 400);
  }
  const { url: pageUrl, error: linkError, code: linkCode } = parseFacebookLink(payload?.url);
  if (!pageUrl) return json({ error: linkError, code: linkCode }, 400);

  try {
    const headers = {
      "user-agent": "Mozilla/5.0 (compatible; FBVideoSaver/1.0)",
      accept: "text/html,application/xhtml+xml",
    };
    const isShareLink = SHARE_HOSTS.includes(pageUrl.hostname) && /^\/share\/[vr]\/[a-z0-9]+\/?$/i.test(pageUrl.pathname);
    const result = isShareLink
      ? await fetchShareVideoPage(pageUrl, headers, env.RESOLVER_HEALTH)
      : { page: await readVideoPage(await fetchPublicVideoPage(pageUrl, headers)) };
    if (!result.page) {
      return json({ error: "Facebook did not provide a public video page. Check that the video is public and still available.", code: "public_page_unavailable" }, 422);
    }
    const { title, thumbnailUrl, candidates } = result.page;
    const hd = candidates.hd[0];
    const sd = candidates.sd[0];
    const automatic = candidates.auto[0];
    const requested = ["auto", "sd", "hd"].includes(payload.quality) ? payload.quality : "auto";
    const chosen = requested === "hd" ? (hd ? [hd, "HD"] : sd ? [sd, "SD"] : automatic ? [automatic, "Available"] : null)
      : requested === "sd" ? (sd ? [sd, "SD"] : hd ? [hd, "HD"] : automatic ? [automatic, "Available"] : null)
      : (hd ? [hd, "HD"] : sd ? [sd, "SD"] : automatic ? [automatic, "Available"] : null);
    if (!chosen) return json({ error: "This video is not directly accessible. It may be private, restricted, or Facebook may have changed its video page.", code: "no_downloadable_stream" }, 422);

    const downloadUrl = new URL("/api/download", request.url);
    downloadUrl.searchParams.set("media", chosen[0]);
    downloadUrl.searchParams.set("quality", chosen[1].toLowerCase());
    if (result.canonical && globalThis.caches?.default) {
      const entry = new Response(result.canonical.href, { headers: { "cache-control": `public, max-age=${SHARE_CACHE_TTL}` } });
      ctx.waitUntil(caches.default.put(result.cacheKey, entry).catch(() => {}));
    }
    const qualities = [];
    for (const [key, media, label] of [["hd", hd, "HD"], ["sd", sd, "SD"]]) {
      if (!media) continue;
      const link = new URL("/api/download", request.url);
      link.searchParams.set("media", media);
      link.searchParams.set("quality", key);
      qualities.push({ quality: label, downloadUrl: link.pathname + link.search });
    }
    if (!qualities.length) qualities.push({ quality: chosen[1], downloadUrl: downloadUrl.pathname + downloadUrl.search });
    const output = json({ title, thumbnailUrl, quality: chosen[1], downloadUrl: downloadUrl.pathname + downloadUrl.search, qualities });
    if (result.cacheStatus) output.headers.set("x-share-cache", result.cacheStatus);
    return output;
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not reach Facebook right now.";
    if (["facebook_login_required", "redirect_loop"].includes(error?.code)) {
      return json({ error: message, code: error.code }, 422);
    }
    return json({ error: message, code: "resolver_failure" }, 502);
  }
}

async function incrementDownloadCount(env, ctx) {
  if (!env.DOWNLOAD_COUNT) return;
  // One immutable key per served request avoids lost increments from concurrent KV read-modify-write.
  // This counts successful media responses, not verified completed client downloads.
  ctx.waitUntil(env.DOWNLOAD_COUNT.put("download_event:" + crypto.randomUUID(), "1").catch(() => {}));
}

async function getDownloadRequestCount(env) {
  if (!env.DOWNLOAD_COUNT) throw new Error("Download counter storage unavailable");
  // Include the legacy aggregate from before switching to unique event keys.
  const legacy = Math.max(0, Number(await env.DOWNLOAD_COUNT.get("successful_download_requests")) || 0);
  let count = HISTORICAL_DOWNLOAD_CLICKS + legacy;
  let cursor;
  do {
    const page = await env.DOWNLOAD_COUNT.list({ prefix: "download_event:", limit: 1000, ...(cursor ? { cursor } : {}) });
    count += page.keys.length;
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return count;
}

async function downloadVideo(request, env, ctx) {
  if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Use GET to download a video." }, 405);
  const incoming = new URL(request.url);
  const mediaUrl = validUrl(incoming.searchParams.get("media") || "", MEDIA_HOSTS);
  if (!mediaUrl) return json({ error: "The video download link is invalid or expired. Resolve the Facebook link again." }, 400);

  try {
    const headers = new Headers({
      "user-agent": "Mozilla/5.0 (compatible; FBVideoSaver/1.0)",
      referer: "https://www.facebook.com/",
    });
    const range = request.headers.get("range");
    if (range) headers.set("range", range);
    const response = await fetchFollowingAllowedRedirects(mediaUrl, MEDIA_HOSTS, headers);
    if (!response.ok || !response.body) return json({ error: "Facebook could not serve this video. Resolve the link again and retry." }, 502);
    const contentType = response.headers.get("content-type") || "video/mp4";
    if (!contentType.toLowerCase().startsWith("video/") && !/application\/octet-stream/i.test(contentType)) {
      return json({ error: "Facebook returned an unsupported media response." }, 502);
    }
    const outputHeaders = new Headers({
      "content-type": contentType,
      "content-disposition": 'attachment; filename="facebook-video.mp4"',
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "accept-ranges": "bytes",
    });
    for (const key of ["content-length", "content-range"]) {
      const value = response.headers.get(key);
      if (value) outputHeaders.set(key, value);
    }
    if (request.method === "GET" && !range) await incrementDownloadCount(env, ctx);
    return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers: outputHeaders });
  } catch {
    return json({ error: "The video download failed. The link may have expired; resolve it again and retry." }, 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (/^\/guides\/download-facebook-video-iphone(?:\/index\.html|\/)?$/.test(url.pathname)) {
      return Response.redirect(new URL("/#downloader", SITE_URL), 301);
    }
    if (/^\/guides\/save-facebook-reels-as-mp4(?:\/index\.html|\/)?$/.test(url.pathname)) {
      return Response.redirect(new URL("/#facebook-reels", SITE_URL), 301);
    }
    if (url.pathname.startsWith("/api/analytics/")) {
      const event = url.pathname.slice("/api/analytics/".length);
      const headers = { "cache-control": "no-store" };
      if (!DOWNLOAD_EVENTS.has(event)) return new Response(null, { status: 404, headers });
      if (request.method !== "POST") return new Response(null, { status: 405, headers });
      if (request.headers.get("origin") !== url.origin) {
        return new Response(null, { status: 403, headers });
      }
      try {
        const allowedReasons = DOWNLOAD_ERROR_REASONS[event];
        const reason = url.searchParams.get("reason");
        const blobs = allowedReasons ? [event, allowedReasons.has(reason) ? reason : "unknown"] : [event];
        env.DOWNLOAD_ANALYTICS.writeDataPoint({ indexes: ["download_funnel"], blobs });
        return new Response(null, { status: 204, headers });
      } catch {
        return new Response(null, { status: 503, headers });
      }
    }
    if (url.pathname === "/google887f191e931d2ac5.html") {
      return new Response("google-site-verification: google887f191e931d2ac5.html", {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.pathname === "/robots.txt") {
      return new Response(`User-agent: *\nDisallow: /api/\nSitemap: ${SITE_URL}sitemap.xml\n`, {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    if (url.pathname === "/sitemap.xml") {
      return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${SITE_URL}</loc></url><url><loc>${SITE_URL}guides/facebook-video-link-not-working/</loc></url><url><loc>${SITE_URL}facebook-to-mp3/</loc></url></urlset>\n`, {
        headers: { "content-type": "application/xml; charset=utf-8" },
      });
    }
    if (url.pathname === "/api/download-count") {
      if (request.method !== "GET") return json({ error: "Use GET." }, 405);
      try {
        const count = await getDownloadRequestCount(env);
        return new Response(JSON.stringify({ count, label: "Historical download clicks plus requests served since Dec 31, 2026" }), {
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=60", "x-content-type-options": "nosniff" },
        });
      } catch {
        return json({ error: "Counter temporarily unavailable." }, 503);
      }
    }
    if (url.pathname === "/api/resolve") {
      if (request.method !== "POST") return json({ error: "Use POST to resolve a Facebook video." }, 405);
      return resolveVideo(request, env, ctx);
    }
    if (url.pathname === "/api/download") return downloadVideo(request, env, ctx);
    return env.ASSETS.fetch(request);
  },
};
