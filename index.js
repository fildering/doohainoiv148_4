// index.js (hardened: force mbasic + guard unsupported-browser page + prevent writing warning text)
// Works with: GROUP_URLS, COOKIES_JSON, GOOGLE_CREDENTIALS, GOOGLE_SHEET_ID
// Optional: GOOGLE_SHEET_NAME, MAX_POSTS_PER_GROUP, SCROLL_LOOPS, SCROLL_PAUSE_MS, RUN_ON_START, CRON_SCHEDULE, TZ, N8N_WEBHOOK_URL

import puppeteer from "puppeteer";
import crypto from "crypto";
import cron from "node-cron";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function envBool(name, defaultVal = false) {
  const v = process.env[name];
  if (v == null) return defaultVal;
  const s = String(v).trim().toLowerCase();
  return ["1", "true", "yes", "y", "on"].includes(s);
}

function envInt(name, defaultVal) {
  const v = process.env[name];
  if (v == null || v === "") return defaultVal;
  const n = Number(v);
  return Number.isFinite(n) ? n : defaultVal;
}

function parseGroupUrls(raw) {
  if (!raw) return [];
  const s = String(raw).trim();

  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s);
      return Array.isArray(arr) ? arr.filter(Boolean) : [];
    } catch {}
  }

  if (s.includes("\n")) {
    return s
      .split("\n")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  if (s.includes(",")) {
    return s
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  }

  return [s];
}

function normalizeFbUrl(url) {
  // Force mbasic to reduce "Use Facebook app / browser not supported"
  try {
    const u = new URL(url);
    u.hostname = "mbasic.facebook.com";
    return u.toString();
  } catch {
    return String(url)
      .replace("www.facebook.com", "mbasic.facebook.com")
      .replace("m.facebook.com", "mbasic.facebook.com")
      .replace("facebook.com", "mbasic.facebook.com");
  }
}

async function applyCookies(page) {
  const raw = process.env.COOKIES_JSON;
  if (!raw) {
    console.log("⚠️ COOKIES_JSON not set");
    return false;
  }

  try {
    const cookies = JSON.parse(raw);
    if (!Array.isArray(cookies) || cookies.length === 0) {
      console.log("⚠️ COOKIES_JSON empty / not array");
      return false;
    }

    // ✅ ใช้ baseUrl ของ mbasic ให้แน่นอน
    const baseUrl = "https://mbasic.facebook.com/";

    // ไปโดเมนนี้ก่อน
    await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 90000 });

    // ✅ สำคัญ: ใส่ url ให้ทุก cookie เพื่อให้ Puppeteer ผูกโดเมนถูกจริง
    const cookiesWithUrl = cookies.map((c) => ({
      ...c,
      url: baseUrl,
    }));

    await page.setCookie(...cookiesWithUrl);

    // reload เพื่อให้ session ติด
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });

    // ✅ Debug ให้เห็นว่าติดจริงไหม
    const currentCookies = await page.cookies();
    const hasCU = currentCookies.some((c) => c.name === "c_user");
    const hasXS = currentCookies.some((c) => c.name === "xs");
    console.log(`🍪 Cookies applied (${cookies.length})`);
    console.log("🍪 Cookie count after set:", currentCookies.length);
    console.log("🍪 Has c_user/xs:", hasCU, hasXS);

    return true;
  } catch (e) {
    console.log("❌ Cookie parse/apply error:", e?.message || e);
    return false;
  }
}


async function isLoginOrCheckpoint(page) {
  const url = page.url();
  if (url.includes("/login") || url.includes("checkpoint") || url.includes("recover")) return true;

  const text = await page.evaluate(() => (document.body?.innerText || "").toLowerCase()).catch(() => "");
  return (
    text.includes("log in") ||
    text.includes("login") ||
    text.includes("เข้าสู่ระบบ") ||
    text.includes("checkpoint")
  );
}

async function isUnsupportedBrowserPage(page) {
  const txt = await page.evaluate(() => document.body?.innerText || "").catch(() => "");
  const t = txt.toLowerCase();
  return (
    t.includes("this browser is not supported") ||
    t.includes("use facebook app") ||
    t.includes("unsupported browser") ||
    t.includes("เบราว์เซอร์นี้ไม่รองรับ") ||
    t.includes("ใช้แอป") ||
    t.includes("ไม่รองรับ")
  );
}

function isUnsupportedText(text) {
  const t = String(text || "").toLowerCase();
  return (
    t.includes("this browser is not supported") ||
    t.includes("use facebook app") ||
    t.includes("unsupported browser") ||
    t.includes("safari") ||
    t.includes("chrome") ||
    t.includes("เบราว์เซอร์นี้ไม่รองรับ") ||
    t.includes("ใช้แอป")
  );
}

async function autoScroll(page, rounds, pauseMs) {
  for (let i = 0; i < rounds; i++) {
    console.log(`↕️ Scrolling ${i + 1}/${rounds}`);
    await page.evaluate(() => window.scrollBy(0, 1400));
    await sleep(pauseMs);
  }
}

/**
 * Extract posts (mbasic-friendly)
 * - Not heavy filtering
 * - Light dedupe
 * - Includes postUrl when possible
 */
async function extractPosts(page, limit = 10) {
  return page.evaluate((LIMIT) => {
    const clean = (t) =>
      (t || "")
        .replace(/\u00a0/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    const toAbs = (href) => {
      try {
        const u = new URL(href, location.origin);
        u.hostname = "www.facebook.com"; // readable canonical
        return u.toString();
      } catch {
        return "";
      }
    };

    // mbasic: post links often are /story.php?story_fbid=...&id=...
    const pickPostUrl = (root) => {
      const aTags = Array.from(root.querySelectorAll("a[href]"));
      const cand = aTags
        .map((a) => a.getAttribute("href") || "")
        .find((h) => {
          return (
            h.includes("/story.php") ||
            h.includes("story_fbid=") ||
            h.includes("/permalink.php") ||
            h.includes("fbid=") ||
            h.includes("/posts/") ||
            (h.includes("/groups/") && (h.includes("multi_permalinks") || h.includes("permalink") || h.includes("view") || h.includes("id=")))
          );
        });

      return cand ? toAbs(cand) : "";
    };

    // mbasic feed: content often inside tables/divs
    const body = document.body;

    // Try common containers first
    const candidates = Array.from(
      body.querySelectorAll("article, div[role='article'], div[data-ft], div[data-ad-preview='message'], table")
    );

    const els = candidates.length ? candidates : Array.from(document.querySelectorAll("div, table"));

    const out = [];
    const seen = new Set();

    for (const el of els) {
      const text = clean(el?.innerText || "");
      if (!text) continue;

      // skip obvious UI junk (leave small list)
      const lower = text.toLowerCase();
      if (
        lower === "chrome" ||
        lower === "safari" ||
        lower === "use facebook app" ||
        lower === "this browser is not supported"
      ) continue;

      const key = text.slice(0, 160);
      if (seen.has(key)) continue;
      seen.add(key);

      out.push({ text, postUrl: pickPostUrl(el) });
      if (out.length >= LIMIT) break;
    }

    return out;
  }, limit);
}

/**
 * A groupUrl | B group name | C postUrl | D Content | E auther | F likes | G comments | H scraped_at | I updated_at
 */
function parsePostToRow({ groupUrl, groupName, postText, postUrl, scrapedAtISO }) {
  const lines = String(postText || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

  const author = lines[0] || "";
  const content = String(postText || "").trim();

  // loose extraction only (optional)
  const likeMatch =
    content.match(/(\d[\d,\.]*)\s*(ถูกใจ|likes|like)/i) ||
    content.match(/ถูกใจ\s*(\d[\d,\.]*)/i);
  const commentMatch =
    content.match(/(\d[\d,\.]*)\s*(ความคิดเห็น|comments|comment)/i) ||
    content.match(/ความคิดเห็น\s*(\d[\d,\.]*)/i);

  const likes = likeMatch ? (likeMatch[1] || "").toString() : "";
  const comments = commentMatch ? (commentMatch[1] || "").toString() : "";

  return [groupUrl, groupName, postUrl || "", content, author, likes, comments, scrapedAtISO, scrapedAtISO];
}

/* Google Sheets JWT -> Access Token */
function base64url(input) {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function getGoogleAccessTokenFromServiceAccount(sa, scopes) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT" };
  const claimSet = {
    iss: sa.client_email,
    scope: scopes.join(" "),
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  };

  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claimSet))}`;

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign(sa.private_key);
  const jwt = `${unsigned}.${base64url(signature)}`;

  const body = new URLSearchParams();
  body.set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer");
  body.set("assertion", jwt);

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Google token error: ${res.status} ${t}`);
  }

  const json = await res.json();
  return json.access_token;
}

async function appendToSheet({ spreadsheetId, sheetName, accessToken, rows }) {
  const range = `${sheetName}!A:I`;

  const url =
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}` +
    `/values/${encodeURIComponent(range)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ values: rows }),
  });

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`Sheets append error: ${res.status} ${t}`);
  }

  return res.json();
}

/* Optional n8n webhook notify */
async function notifyWebhook(payload) {
  const url = process.env.N8N_WEBHOOK_URL;
  if (!url) return;

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const t = await res.text().catch(() => "");
      console.log("⚠️ Webhook notify failed:", res.status, t);
    } else {
      console.log("📣 Webhook notified");
    }
  } catch (e) {
    console.log("⚠️ Webhook notify error:", e?.message || e);
  }
}

async function scrapeGroup(page, rawUrl, maxPosts, scrollLoops, scrollPauseMs) {
  const groupUrl = normalizeFbUrl(rawUrl);
  console.log("🔎 Scraping:", groupUrl);

  await page.goto(groupUrl, { waitUntil: "domcontentloaded", timeout: 90000 });
  await sleep(1200);

  // If FB shows unsupported page, try a hard refresh once
  if (await isUnsupportedBrowserPage(page)) {
    console.log("⚠️ Unsupported browser/app wall detected -> reloading once");
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });
    await sleep(1200);
  }

  if (await isLoginOrCheckpoint(page)) {
    console.log("⛔ Login/Checkpoint detected:", page.url());
    return { ok: false, reason: "login_or_checkpoint", groupUrl, groupName: "", posts: [] };
  }

  // If still unsupported after reload, bail early (avoid writing garbage)
  if (await isUnsupportedBrowserPage(page)) {
    console.log("⛔ Still unsupported/app wall -> skip group to avoid garbage rows");
    return { ok: false, reason: "unsupported_browser_wall", groupUrl, groupName: "", posts: [] };
  }

  const title = await page.title().catch(() => "");
  const groupName = title ? title.replace(" | Facebook", "").trim() : "";

  const pageTextHead = await page
    .evaluate(() => (document.body?.innerText || "").slice(0, 1200))
    .catch(() => "");

  if (/เข้าร่วม|ขอเข้าร่วม|request to join|join group|คุณต้องเข้าร่วมกลุ่ม/i.test(pageTextHead)) {
    console.log("⛔ Looks like not a member / join required.");
    return { ok: false, reason: "not_member_or_join_required", groupUrl, groupName, posts: [] };
  }

  await autoScroll(page, scrollLoops, scrollPauseMs);

  let posts = await extractPosts(page, maxPosts);

  if (!posts.length) {
    await sleep(1200);
    await autoScroll(page, Math.max(3, Math.floor(scrollLoops / 2)), scrollPauseMs);
    posts = await extractPosts(page, maxPosts);
  }

  // final filter: prevent app-wall text being written
  posts = posts.filter((p) => !isUnsupportedText(p.text));

  console.log("📦 Posts found:", posts.length);
  return {
    ok: posts.length > 0,
    reason: posts.length ? "ok" : "no_posts_matched_selector",
    groupUrl,
    groupName,
    posts,
  };
}

async function runOnce() {
  const GROUP_URLS = parseGroupUrls(process.env.GROUP_URLS);
  if (!GROUP_URLS.length) {
    console.log("❌ GROUP_URLS empty");
    return;
  }

  const spreadsheetId = process.env.GOOGLE_SHEET_ID;
  const sheetName = process.env.GOOGLE_SHEET_NAME || "ชีต1";
  const maxPosts = envInt("MAX_POSTS_PER_GROUP", 10);
  const scrollLoops = envInt("SCROLL_LOOPS", 7);
  const scrollPauseMs = envInt("SCROLL_PAUSE_MS", 1200);

  if (!spreadsheetId) {
    console.log("❌ GOOGLE_SHEET_ID not set");
    return;
  }
  if (!process.env.GOOGLE_CREDENTIALS) {
    console.log("❌ GOOGLE_CREDENTIALS not set");
    return;
  }

  let sa;
  try {
    sa = JSON.parse(process.env.GOOGLE_CREDENTIALS);
  } catch (e) {
    console.log("❌ GOOGLE_CREDENTIALS must be valid JSON string");
    throw e;
  }

  console.log("🔐 Getting Google access token...");
  const accessToken = await getGoogleAccessTokenFromServiceAccount(sa, [
    "https://www.googleapis.com/auth/spreadsheets",
  ]);
  console.log("✅ Google token OK");

  const browser = await puppeteer.launch({
    headless: "new",
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
  });

  const page = await browser.newPage();

  // Desktop UA works better with mbasic
  await page.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36"
  );
  await page.setViewport({ width: 1366, height: 768 });
  await page.setExtraHTTPHeaders({
    "accept-language": "th-TH,th;q=0.9,en-US;q=0.8,en;q=0.7",
  });

  await applyCookies(page);

  const allRows = [];
  const summary = {
    okGroups: 0,
    failedGroups: 0,
    totalPosts: 0,
    reasons: {},
  };

  for (const url of GROUP_URLS) {
    try {
      const result = await scrapeGroup(page, url, maxPosts, scrollLoops, scrollPauseMs);

      console.log("=================================");
      console.log("URL:", url);
      console.log("STATUS:", result.ok ? "✅ OK" : `❌ ${result.reason}`);
      console.log("Group:", result.groupName || "(unknown)");
      console.log("Posts:", result.posts.length);
      console.log("=================================");

      summary.totalPosts += result.posts.length;
      if (result.ok) summary.okGroups += 1;
      else summary.failedGroups += 1;
      summary.reasons[result.reason] = (summary.reasons[result.reason] || 0) + 1;

      for (const p of result.posts) {
        // extra guard
        if (isUnsupportedText(p.text)) continue;

        const scrapedAtISO = new Date().toISOString();
        allRows.push(
          parsePostToRow({
            groupUrl: url,
            groupName: result.groupName || "",
            postText: p.text,
            postUrl: p.postUrl,
            scrapedAtISO,
          })
        );
      }
    } catch (e) {
      console.log("💥 Error scraping:", url, "|", e?.message || e);
      summary.failedGroups += 1;
      summary.reasons["runtime_error"] = (summary.reasons["runtime_error"] || 0) + 1;
    }
  }

  await browser.close();

  if (!allRows.length) {
    console.log("⚠️ No rows to append (no posts found).");
    await notifyWebhook({
      type: "fb_scrape_summary",
      at: new Date().toISOString(),
      appendedRows: 0,
      ...summary,
    });
    return;
  }

  console.log(`🧾 Appending ${allRows.length} rows to Google Sheet...`);
  const resp = await appendToSheet({
    spreadsheetId,
    sheetName,
    accessToken,
    rows: allRows,
  });

  console.log("✅ Appended to Sheet:", JSON.stringify(resp.updates || resp, null, 2));

  await notifyWebhook({
    type: "fb_scrape_summary",
    at: new Date().toISOString(),
    appendedRows: allRows.length,
    ...summary,
  });
}

async function bootstrap() {
  if (process.env.TZ) console.log("🕒 TZ =", process.env.TZ);

  const runOnStart = envBool("RUN_ON_START", true);
  const cronSchedule = (process.env.CRON_SCHEDULE || "").trim();

  if (runOnStart) {
    console.log("🚀 RUN_ON_START enabled -> running once now");
    await runOnce();
  } else {
    console.log("🛑 RUN_ON_START disabled -> not running immediately");
  }

  if (cronSchedule) {
    console.log("⏱️ CRON_SCHEDULE =", cronSchedule);
    cron.schedule(
      cronSchedule,
      async () => {
        console.log("⏱️ Cron tick -> running scrape");
        try {
          await runOnce();
        } catch (e) {
          console.log("💥 Cron run failed:", e?.message || e);
        }
      },
      { timezone: process.env.TZ || undefined }
    );
    console.log("✅ Cron scheduled");
  } else {
    console.log("ℹ️ CRON_SCHEDULE not set (no internal scheduler)");
  }
}

bootstrap().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
