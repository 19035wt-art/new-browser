require("dotenv").config();
const express = require("express");
const dns = require("node:dns").promises;
const ipaddr = require("ipaddr.js");
const { Readable } = require("node:stream");
const path = require("node:path");
const cheerio = require("cheerio");
const { Ytdl, Quality, parseVideoId } = require("@distube/ytdl-core");
const youtube = new Ytdl({
  cookie: process.env.YOUTUBE_COOKIE || undefined
});

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static(path.join(__dirname, "public")));

const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 20;
const MEDIA_EXTENSIONS = /\.(mp4|m4v|webm|ogg|ogv|mov|avi|mkv|mp3|m4a|aac|wav|flac|opus|jpg|jpeg|png|gif|webp|avif|bmp|svg|heic|heif|ico|tif|tiff)$/i;
const IMAGE_EXTENSIONS = /\.(jpg|jpeg|png|gif|webp|avif|bmp|svg|heic|heif|ico|tif|tiff)$/i;
const AUDIO_EXTENSIONS = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac)$/i;

function mediaUrl(value, baseUrl) {
  try {
    const target = new URL(value, baseUrl);
    if (!["http:", "https:"].includes(target.protocol)) return "";
    return "/media?url=" + encodeURIComponent(target.href);
  } catch {
    return "";
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[character]));
}

// 公開IPアドレスか確認する
function isPublicIp(address) {
  try {
    return ipaddr.parse(address).range() === "unicast";
  } catch {
    return false;
  }
}

// ホスト名が公開IPアドレスに解決されることを確認する
async function resolvePublicHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, "");

  if (!host || host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("この接続先にはアクセスできません");
  }

  let records;

  if (ipaddr.isValid(host)) {
    records = [{ address: host }];
  } else {
    try {
      records = await dns.lookup(host, {
        all: true,
        verbatim: true
      });
    } catch (error) {
      if (process.env.STACKBLITZ_FETCH !== "1" || !host.includes(".")) {
        throw error;
      }

      return [];
    }
  }

  if (
    !records.length ||
    records.some(record => !isPublicIp(record.address))
  ) {
    throw new Error("公開インターネット上の接続先ではありません");
  }

  return records.map(record => record.address);
}

// URLの形式と接続先を検査する
async function validateUrl(value) {
  let url;

  try {
    url = new URL(value);
  } catch {
    throw new Error("URLが正しくありません");
  }

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("HTTPとHTTPSのみ対応しています");
  }

  if (url.username || url.password) {
    throw new Error("認証情報付きURLには対応していません");
  }

  if (url.port && !["80", "443"].includes(url.port)) {
    throw new Error("このポート番号には対応していません");
  }

  await resolvePublicHost(url.hostname);

  return { url };
}

function createRequestTimeout() {
  const controller = new AbortController();
  let timer;

  const reset = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  };

  reset();

  return {
    controller,
    reset,
    clear: () => clearTimeout(timer)
  };
}

async function requestOnce(url, requestHeaders = {}, maxBytes = MAX_BYTES) {
  const timeout = createRequestTimeout();

  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "ja,en-US;q=0.9,en;q=0.8",
        ...requestHeaders
      },
      redirect: "manual",
      signal: timeout.controller.signal
    });

    const chunks = [];
    let total = 0;

    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            throw new Error("ファイルが大きすぎます");
          }

          chunks.push(Buffer.from(value));
          timeout.reset();
        }
      } finally {
        reader.releaseLock();
      }
    }

    return {
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      data: Buffer.concat(chunks)
    };
  } catch (error) {
    if (timeout.controller.signal.aborted) {
      throw new Error("接続がタイムアウトしました");
    }
    throw error;
  } finally {
    timeout.clear();
  }
}

// リダイレクト先も毎回検査する
async function fetchPublic(value, requestHeaders = {}, maxBytes = MAX_BYTES) {
  let current = new URL(value);
  const visited = new Set();

  for (let count = 0; count <= MAX_REDIRECTS; count++) {
    const redirectKey = new URL(current.href);
    redirectKey.hash = "";

    if (visited.has(redirectKey.href)) {
      throw new Error("リダイレクト先が循環しています");
    }

    visited.add(redirectKey.href);

    const { url } = await validateUrl(current.href);
    const response = await requestOnce(url, requestHeaders, maxBytes);

    if (
      [301, 302, 303, 307, 308].includes(response.status) &&
      response.headers.location
    ) {
      current = new URL(response.headers.location, url);

      if (count === MAX_REDIRECTS) {
        throw new Error("リダイレクト先を確認できませんでした");
      }

      continue;
    }

    if (response.status < 200 || response.status >= 300) {
      throw new Error(`サイトから正常な応答がありません（HTTP ${response.status}）`);
    }

    return {
      data: response.data,
      type: response.headers["content-type"] || "",
      status: response.status,
      headers: response.headers,
      url
    };
  }

  throw new Error("ページを取得できませんでした");
}

// 外部URLをプロキシ用URLに変換
function resourceUrl(value, baseUrl) {
  if (!value) return "";

  const text = value.trim();

  if (
    !text ||
    text.startsWith("#") ||
    /^(data:|blob:|javascript:|mailto:|tel:)/i.test(text)
  ) {
    return value;
  }

  try {
    const target = new URL(text, baseUrl);

    if (!["http:", "https:"].includes(target.protocol)) {
      return "";
    }

    return "/resource?url=" + encodeURIComponent(target.href);
  } catch {
    return "";
  }
}

// ページ移動用URL
function pageUrl(value, baseUrl) {
  try {
    const target = new URL(value, baseUrl);

    if (!["http:", "https:"].includes(target.protocol)) {
      return "#";
    }

    return "/view?url=" + encodeURIComponent(target.href);
  } catch {
    return "#";
  }
}

// CSSのURLをプロキシ経由にする
function rewriteCss(css, baseUrl) {
  const imports = [];

  // @importを先に退避して、二重変換を防ぐ
  css = css.replace(
    /@import\s+(?:url\(\s*)?(['"]?)([^'")\s;]+)\1\s*\)?/gi,
    (whole, quote, value) => {
      const rewritten = resourceUrl(value, baseUrl);
      if (!rewritten) return "";

      const marker = `___CSS_IMPORT_${imports.length}___`;
      imports.push(`@import url("${rewritten}");`);
      return marker;
    }
  );

  // CSS内の画像・フォントなど
  css = css.replace(
    /url\(\s*(['"]?)(.*?)\1\s*\)/gi,
    (whole, quote, value) => {
      const rewritten = resourceUrl(value, baseUrl);
      return rewritten ? `url("${rewritten}")` : "url()";
    }
  );

  // @importを元に戻す
  imports.forEach((value, index) => {
    css = css.replace(`___CSS_IMPORT_${index}___`, value);
  });

  return css;
}

// srcset内のURLも変換
function rewriteSrcset(value, baseUrl) {
  return value
    .split(",")
    .map(part => {
      const pieces = part.trim().split(/\s+/);
      const rewritten = resourceUrl(pieces[0], baseUrl);

      if (!rewritten) return "";

      return [rewritten, ...pieces.slice(1)].join(" ");
    })
    .filter(Boolean)
    .join(", ");
}

// HTML内のURLを書き換える
function rewriteHtml(html, baseUrl, viewerAddress) {
  const $ = cheerio.load(html);

  if (viewerAddress) {
    $("head").prepend(
      `<meta name="viewer-address" content="${viewerAddress.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}">`
    );
  }

  // iframe以外の埋め込み要素を除去し、スクリプトは実行できるように保つ
  $("iframe, frame, object, embed, base").remove();
  $('meta[http-equiv="refresh" i]').remove();
  // 検索フォームなどをプロキシ経由で送信する
  $("[formaction]").removeAttr("formaction");
  $("[formmethod]").removeAttr("formmethod");
  $("form").each((_, element) => {
    const form = $(element);
    const action = form.attr("action") || baseUrl;
    const destination = new URL(action, baseUrl).href;

    form.attr("action", "/form/" + Buffer.from(destination).toString("base64url"));

    // 今回はGETフォームとして扱う
    form.attr("method", "get");
    form.removeAttr("target");
    form.removeAttr("enctype");
  });
  $("*").each((_, element) => {
    const el = $(element);

    if (el.attr("src")) {
      const source = el.attr("src");
      if (el.is("img, video, audio, source") || MEDIA_EXTENSIONS.test(source)) {
        el.attr("src", mediaUrl(source, baseUrl));
      } else {
        el.attr("src", resourceUrl(source, baseUrl));
      }
    }

    if (el.is("script") && el.attr("src") === "") {
      el.removeAttr("src");
    }

    if (el.attr("poster")) {
      el.attr("poster", resourceUrl(el.attr("poster"), baseUrl));
    }

    if (el.attr("srcset")) {
      el.attr("srcset", rewriteSrcset(el.attr("srcset"), baseUrl));
    }

    if (el.attr("style")) {
      el.attr("style", rewriteCss(el.attr("style"), baseUrl));
    }

    if (el.attr("href")) {
      const href = el.attr("href");
      const rel = (el.attr("rel") || "").toLowerCase();

      if (href.startsWith("#")) return;

      if (
        el.is("link") &&
        (rel.includes("stylesheet") ||
         rel.includes("icon") ||
         rel.includes("preload"))
      ) {
        el.attr("href", resourceUrl(href, baseUrl));
      } else if (el.is("a")) {
        let linkTarget = href;

        try {
          const resolved = new URL(href, baseUrl);
          const duckduckgoHosts = [
            "duckduckgo.com",
            "www.duckduckgo.com",
            "html.duckduckgo.com"
          ];

          if (duckduckgoHosts.includes(resolved.hostname.toLowerCase())) {
            const uddg = resolved.searchParams.get("uddg");
            if (uddg) linkTarget = uddg;

            const destination = resolved.pathname === "/l/" &&
              resolved.searchParams.get("uddg");
            if (destination) linkTarget = destination;
          }
        } catch {}

        el.attr("href", pageUrl(linkTarget, baseUrl));
        el.removeAttr("target");
      } else {
        el.removeAttr("href");
      }
    }

    el.removeAttr("target");
  });

  $("style").each((_, element) => {
    $(element).text(rewriteCss($(element).text(), baseUrl));
  });

  return $.html();
}

// ページ本体
app.get("/search", async (req, res) => {
  try {
    if (typeof req.query.q !== "string") {
      throw new Error("検索語を入力してください");
    }

    const query = req.query.q.trim();

    if (!query) {
      throw new Error("検索語を入力してください");
    }

    if (query.length > 200) {
      throw new Error("検索語が長すぎます");
    }

    const target = new URL("https://search.yahoo.co.jp/search");
    target.searchParams.set("p", query);
    target.searchParams.set("ei", "UTF-8");

    const result = await fetchPublic(target.href);

    if (!result.type.toLowerCase().includes("text/html")) {
      throw new Error("検索結果を取得できませんでした");
    }

    const $ = cheerio.load(result.data.toString("utf8"));
    const results = [];
    const seenUrls = new Set();
    const resultLinks = $('a.sw-Card__titleInner[href]');
    const legacyLinks = resultLinks.length
      ? null
      : $("#web > ol > li");

    if (resultLinks.length) {
      resultLinks.each((_, linkElement) => {
        const link = $(linkElement);
        const title = link.text().replace(/\s+/g, " ").trim();
        const href = link.attr("href");

        if (title && href) {
          try {
            const destination = new URL(href, result.url);
            if (
              ["http:", "https:"].includes(destination.protocol) &&
              destination.hostname !== "search.yahoo.co.jp" &&
              !seenUrls.has(destination.href)
            ) {
              seenUrls.add(destination.href);
              const card = link.closest("div");
              results.push({
                title,
                url: destination.href,
                description: card
                  .find('[class*="Summary"], [class*="description"], [class*="Description"]')
                  .first()
                  .text()
                  .replace(/\s+/g, " ")
                  .trim()
                  .slice(0, 500)
              });
            }
          } catch {
            // Skip malformed search result links.
          }
        }
      });
    } else if (legacyLinks) {
      legacyLinks.each((_, element) => {
        const item = $(element);
        const link = item.find("a[href]").first();
        const title = link.text().replace(/\s+/g, " ").trim();
        const href = link.attr("href");

        if (title && href) {
          try {
            const destination = new URL(href, result.url);
            if (
              ["http:", "https:"].includes(destination.protocol) &&
              destination.hostname !== "search.yahoo.co.jp" &&
              !seenUrls.has(destination.href)
            ) {
              seenUrls.add(destination.href);
              results.push({
                title,
                url: destination.href,
                description: item.children("div").first().text().trim()
              });
            }
          } catch {
            // Skip malformed search result links.
          }
        }
      });
    }

    const items = results.map(item => {
      const href = "/view?url=" + encodeURIComponent(item.url);
      return "<li><h2><a href=\"" + escapeHtml(href) + "\">" +
        escapeHtml(item.title) + "</a></h2>" +
        (item.description
          ? "<p>" + escapeHtml(item.description.slice(0, 500)) + "</p>"
          : "") +
        "<small>" + escapeHtml(item.url) + "</small></li>";
    }).join("");
    const html =
      "<!doctype html><html lang=\"ja\"><head><meta charset=\"utf-8\">" +
      "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
      "<meta name=\"viewer-address\" content=\"search:" + escapeHtml(query) + "\">" +
      "<title>" + escapeHtml(query) + " - 検索結果</title><style>" +
      "body{margin:0;background:#f7f8fa;color:#222;font:16px/1.6 Arial,sans-serif}" +
      "main{max-width:850px;margin:24px auto;padding:0 20px}h1{font-size:22px}" +
      "ol{padding-left:24px}li{margin:24px 0}h2{font-size:19px;margin:0}" +
      "a{color:#1458a6}p{margin:6px 0}small{color:#666;overflow-wrap:anywhere}" +
      "</style></head><body><main><h1>「" + escapeHtml(query) +
      "」の検索結果</h1>" +
      (items
        ? "<ol>" + items + "</ol>"
        : "<p>検索結果が見つかりませんでした。</p>") +
      "</main></body></html>";

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'; form-action 'self'; base-uri 'none'"
    );

    res.send(html);
  } catch (error) {
    res.status(400).send(
      "<!doctype html><meta charset='utf-8'><h2>検索できませんでした</h2><p>" +
      String(error.message).replace(/[&<>"']/g, c => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;",
        '"': "&quot;", "'": "&#39;"
      }[c])) +
      "</p>"
    );
  }
});

app.get("/view", async (req, res) => {
  try {
    if (typeof req.query.url !== "string") {
      throw new Error("URLを入力してください");
    }

    const requestedUrl = new URL(req.query.url);
    if (MEDIA_EXTENSIONS.test(requestedUrl.pathname)) {
      res.redirect("/media?url=" + encodeURIComponent(requestedUrl.href));
      return;
    }

    const result = await fetchPublic(req.query.url);
    const type = result.type.toLowerCase();
    const isVideo =
      type.startsWith("video/") ||
      /\.(mp4|m4v|webm|ogv|ogg|mov|avi|mkv)(?:[?#]|$)/i.test(result.url.href);
    const isAudio =
      type.startsWith("audio/") ||
      AUDIO_EXTENSIONS.test(result.url.href);
    const isImage =
      type.startsWith("image/") ||
      IMAGE_EXTENSIONS.test(result.url.href);

    if (isVideo) {
      const source = "/media?url=" + encodeURIComponent(result.url.href);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'none'; form-action 'self'; base-uri 'none'"
      );
      res.send(
        "<!doctype html><html lang=\"ja\"><head><meta charset=\"utf-8\">" +
        "<meta name=\"viewer-address\" content=\"" +
        result.url.href.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;") +
        "\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
        "<title>動画ビューア</title><style>html,body{margin:0;background:#111;height:100%;}" +
        "body{display:grid;place-items:center}.video{width:100%;height:100%;max-height:100vh}</style></head>" +
        "<body><video class=\"video\" controls autoplay playsinline preload=\"metadata\">" +
        "<source src=\"" + source.replace(/&/g, "&amp;").replace(/"/g, "&quot;") +
        "\" type=\"" + (type.split(";")[0] || "video/mp4").replace(/"/g, "") +
        "\">このブラウザは動画再生に対応していません。</video></body></html>"
      );
      return;
    }

    if (isAudio) {
      const source = "/media?url=" + encodeURIComponent(result.url.href);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'self' 'unsafe-inline'; media-src 'self'; object-src 'none'");
      res.send(
        "<!doctype html><html lang=\"ja\"><head><meta charset=\"utf-8\">" +
        "<meta name=\"viewer-address\" content=\"" + result.url.href.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;") +
        "\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
        "<title>音声ビューア</title><style>html,body{margin:0;background:#111;height:100%}body{display:grid;place-items:center}.audio{width:min(700px,90vw)}</style></head>" +
        "<body><audio class=\"audio\" controls autoplay preload=\"metadata\" src=\"" + source.replace(/&/g, "&amp;").replace(/"/g, "&quot;") +
        "\">このブラウザは音声再生に対応していません。</audio></body></html>"
      );
      return;
    }

    if (isImage) {
      res.setHeader("Content-Type", type.split(";")[0]);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(result.data);
      return;
    }

    if (!type.includes("text/html")) {
      throw new Error("HTMLページではありません");
    }

    const html = rewriteHtml(
      result.data.toString("utf8"),
      result.url.href,
      result.url.href
    );

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");

    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; frame-src 'none'; form-action 'self'; base-uri 'none'"
    );

    res.send(html);
  } catch (error) {
    res.status(400).send(
      "<!doctype html><meta charset='utf-8'><h2>ページを開けませんでした</h2><p>" +
      String(error.message).replace(/[&<>"']/g, c => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;",
        '"': "&quot;", "'": "&#39;"
      }[c])) +
      "</p>"
    );
  }
});

// 動画をRangeリクエスト付きでストリーミング再生
app.get("/media", async (req, res) => {
  if (typeof req.query.url !== "string") {
    res.status(400).type("text/plain").send("動画URLがありません");
    return;
  }

  let current;
  try {
    current = new URL(req.query.url);
  } catch {
    res.status(400).type("text/plain").send("動画URLが正しくありません");
    return;
  }

  try {
    for (let count = 0; count <= MAX_REDIRECTS; count++) {
      const { url } = await validateUrl(current.href);
      const timeout = createRequestTimeout();
      let upstream;

      try {
        const headers = {
          "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "Accept": "*",
          "Accept-Language": "ja,en-US;q=0.9,en;q=0.8"
        };
        if (req.headers.range) headers.Range = req.headers.range;

        upstream = await fetch(url, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: timeout.controller.signal
        });
      } catch (error) {
        timeout.clear();
        if (timeout.controller.signal.aborted) {
          throw new Error("接続がタイムアウトしました");
        }
        throw error;
      }

      if ([301, 302, 303, 307, 308].includes(upstream.status) && upstream.headers.get("location")) {
        await upstream.body?.cancel();
        timeout.clear();
        current = new URL(upstream.headers.get("location"), url);
        continue;
      }

      if (upstream.status < 200 || upstream.status >= 300) {
        await upstream.body?.cancel();
        timeout.clear();
        throw new Error("動画を取得できませんでした");
      }

      const type = String(upstream.headers.get("content-type") || "").toLowerCase();
      if (
        !type.startsWith("video/") &&
        !type.startsWith("audio/") &&
        !type.startsWith("image/") &&
        !type.startsWith("application/octet-stream")
      ) {
        await upstream.body?.cancel();
        timeout.clear();
        throw new Error("メディアファイルではありません");
      }

      res.status(upstream.status || 200);
      res.setHeader("Content-Type", type.split(";")[0] || "application/octet-stream");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Cache-Control", "public, max-age=300");
      if (upstream.headers.get("content-length")) {
        res.setHeader("Content-Length", upstream.headers.get("content-length"));
      }
      if (upstream.headers.get("content-range")) {
        res.setHeader("Content-Range", upstream.headers.get("content-range"));
      }
      if (!upstream.body) {
        timeout.clear();
        res.end();
        return;
      }

      const body = Readable.fromWeb(upstream.body);
      body.on("data", timeout.reset);
      body.on("end", timeout.clear);
      body.on("error", error => {
        timeout.clear();
        res.destroy(error);
      });
      res.on("close", () => {
        timeout.clear();
        timeout.controller.abort();
      });
      body.pipe(res);
      return;
    }

    throw new Error("リダイレクト先を確認できませんでした");
  } catch (error) {
    if (!res.headersSent) {
      res.status(400).type("text/plain").send(error.message || "動画を取得できませんでした");
    } else {
      res.destroy(error);
    }
  }
});

// 画像・CSS・フォントなど
app.get("/resource", async (req, res) => {
  try {
    if (typeof req.query.url !== "string") {
      throw new Error("リソースURLがありません");
    }

    const range = req.headers.range;
    const rangeHeaders = range ? { Range: range } : {};
    const result = await fetchPublic(
      req.query.url,
      rangeHeaders,
      range ? 50 * 1024 * 1024 : MAX_BYTES
    );
    const type = result.type.toLowerCase();

    const allowed =
      type.startsWith("image/") ||
      type.startsWith("video/") ||
      type.startsWith("audio/") ||
      type.includes("text/css") ||
      type.startsWith("font/") ||
      type.includes("application/font") ||
      type.includes("application/x-font") ||
      type.includes("javascript") ||
      type.includes("application/ecmascript") ||
      type.includes("text/ecmascript");

    if (!allowed) {
      throw new Error("このファイル形式には対応していません");
    }

    let output = result.data;

    if (type.includes("text/css")) {
      output = Buffer.from(
        rewriteCss(output.toString("utf8"), result.url.href)
      );
    }

    res.setHeader(
      "Content-Type",
      type.split(";")[0] || "application/octet-stream"
    );
    if (result.status === 206) {
      res.status(206);
      if (result.headers["content-range"]) {
        res.setHeader("Content-Range", result.headers["content-range"]);
      }
      if (result.headers["accept-ranges"]) {
        res.setHeader("Accept-Ranges", result.headers["accept-ranges"]);
      }
      if (result.headers["content-length"]) {
        res.setHeader("Content-Length", result.headers["content-length"]);
      }
    } else {
      res.setHeader("Accept-Ranges", "bytes");
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(output);
  } catch (error) {
    res.status(400).send(error.message || "取得できませんでした");
  }
});
app.get("/download", async (req, res) => {
  try {
    if (typeof req.query.url !== "string") {
      throw new Error("YouTube URLが必要です");
    }

    const target = new URL(req.query.url);
    const host = target.hostname.toLowerCase().replace(/^www\./, "");

    if (
      !["youtube.com", "m.youtube.com", "youtu.be", "music.youtube.com"].includes(host) &&
      !host.endsWith(".youtube.com")
    ) {
      throw new Error("YouTubeのURLのみダウンロードできます");
    }

    if (!parseVideoId(target.href)) {
      throw new Error("有効なYouTube動画URLではありません");
    }

    const info = await youtube.getInfo(target.href);
    const title = info.videoDetails.title
      .replace(/[\\/:*?"<>|]/g, "_")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120) || "youtube-video";

    res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(title)}.webm`);
    res.setHeader("Content-Type", "video/webm");
    res.setHeader("Cache-Control", "no-store");

    const stream = youtube.download(info, {
      quality: Quality.HighestVideo
    });

    stream.on("error", error => {
      console.error("YouTube download error:", error.message);
      if (!res.headersSent) {
        res.status(400).type("text/plain").send(error.message || "動画をダウンロードできませんでした");
      } else {
        res.destroy(error);
      }
    });

    stream.pipe(res);
  } catch (error) {
    const message = error.message || "動画をダウンロードできませんでした";
    const isBotCheck = /sign in|bot|robot/i.test(message);

    if (isBotCheck) {
      res.status(403).setHeader("Content-Type", "text/plain; charset=utf-8").send(
        "YouTubeのボット確認が発生しました。サーバー環境でYOUTUBE_COOKIEを設定してください。"
      );
      return;
    }

    res.status(400).setHeader("Content-Type", "text/plain; charset=utf-8").send(message);
  }
});

app.get(["/form", "/form/:destination"], async (req, res) => {
  try {
    const hasPathDestination = typeof req.params.destination === "string";
    const submittedUrls = req.query.url;
    const destinationUrl = hasPathDestination
      ? Buffer.from(req.params.destination, "base64url").toString("utf8")
      : Array.isArray(submittedUrls)
        ? submittedUrls[0]
        : submittedUrls;

    if (typeof destinationUrl !== "string") {
      throw new Error("送信先URLがありません");
    }

    const target = new URL(destinationUrl);

    // フォームの入力値を送信先URLに追加
    for (const [key, value] of Object.entries(req.query)) {
      if (value == null) continue;

      if (Array.isArray(value)) {
        const values = key === "url" && !hasPathDestination
          ? value.slice(1)
          : value;
        values.forEach(item => target.searchParams.append(key, String(item)));
      } else {
        if (key === "url" && !hasPathDestination) continue;
        target.searchParams.append(key, String(value));
      }
    }

    const result = await fetchPublic(target.href);

    if (!result.type.toLowerCase().includes("text/html")) {
      throw new Error("送信先がHTMLページではありません");
    }

    const html = rewriteHtml(
      result.data.toString("utf8"),
      result.url.href,
      target.href
    );

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; object-src 'none'; frame-src 'none'"
    );

    res.send(html);
  } catch (error) {
    res.status(400).send(
      "フォーム送信エラー: " + String(error.message)
    );
  }
});
app.get("/test", (req, res) => {
  res.send("NEW SERVER OK");
});

console.log("VIEWER SERVER VERSION 2");
console.log("REGISTERED ROUTES:", app.router.stack.map(r => r.route?.path).filter(Boolean));
app.listen(PORT, "0.0.0.0", () => {
  console.log("Web Viewer running on port " + PORT);
});