const http = require("http");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 3055);
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_DIR = path.join(__dirname, "public");
const CACHE_TTL_MS = 60 * 1000;
const ERROR_TTL_MS = 15 * 1000;
const ALLOWED_QUALITIES = [480, 720, 1080];
const INFO_ARGS = [
  "--dump-single-json",
  "--no-warnings",
  "--no-check-formats",
  "--skip-download",
  "--no-playlist",
  "--extractor-retries",
  "1",
  "--socket-timeout",
  "10",
  "--force-ipv4",
];
const DEBUG_YTDLP = process.env.DEBUG_YTDLP === "1";
const LOG_PATH = process.env.LOG_PATH || path.join(__dirname, "logs", "videodownload-debug.log");

const downloadCache = new Map();
const infoCache = new Map();
let ytDlpCheckCache = { checkedAt: 0, result: { installed: false, version: null } };

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

const HAS_ARIA2 = (() => {
  try {
    const probe = spawnSync("aria2c", ["--version"], { stdio: "ignore" });
    return probe.status === 0;
  } catch {
    return false;
  }
})();

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error("Body too large"));
      }
    });
    req.on("end", () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function safeFilename(name, fallback = "video") {
  const base = String(name || fallback)
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 100)
    .replace(/^_+|_+$/g, "");
  return base || fallback;
}

function buildContentDisposition(filename) {
  const normalized = safeFilename(filename || "video.mp4", "video.mp4").replace(/"/g, "");
  const ascii = normalized || "video.mp4";
  const encoded = encodeURIComponent(ascii);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function isSupportedVideoUrl(input) {
  try {
    const parsed = new URL(input);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const tiktokHosts = ["tiktok.com", "vm.tiktok.com", "vt.tiktok.com"];

    const isTiktok = tiktokHosts.some((h) => host === h || host.endsWith(`.${h}`));

    if (!isTiktok) {
      return { valid: false, reason: "Only TikTok links are allowed." };
    }
    return { valid: true, platform: "tiktok" };
  } catch {
    return { valid: false, reason: "Invalid URL." };
  }
}

function getQualityFormatString(quality) {
  return `bv*[height<=${quality}][ext=mp4]+ba[ext=m4a]/bv*[height<=${quality}]+ba/b[height<=${quality}]/b`;
}

function qualityKey(url, quality) {
  return crypto.createHash("sha1").update(`${url}::${quality}`).digest("hex");
}

function parseQuality(input) {
  const q = Number(input);
  if (!ALLOWED_QUALITIES.includes(q)) {
    return null;
  }
  return q;
}

function checkYtDlp() {
  const now = Date.now();
  if (now - ytDlpCheckCache.checkedAt < 30_000) {
    return Promise.resolve(ytDlpCheckCache.result);
  }

  return new Promise((resolve) => {
    const proc = spawn("yt-dlp", ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    proc.stdout.on("data", (chunk) => {
      out += chunk.toString();
    });
    proc.on("error", () => {
      ytDlpCheckCache = { checkedAt: Date.now(), result: { installed: false, version: null } };
      resolve(ytDlpCheckCache.result);
    });
    proc.on("close", (code) => {
      ytDlpCheckCache = {
        checkedAt: Date.now(),
        result: { installed: code === 0, version: out.trim() || null },
      };
      resolve(ytDlpCheckCache.result);
    });
  });
}

function runYtDlp(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(stderr.trim() || stdout.trim() || "yt-dlp failed"));
      }
    });
  });
}

function debugLog(message) {
  if (!DEBUG_YTDLP) return;
  const line = `[${new Date().toISOString()}] ${message}\n`;
  fs.appendFile(LOG_PATH, line, () => {});
}

function resolveQualitiesFromMetadata(data) {
  const formats = Array.isArray(data.formats) ? data.formats : [];
  const heights = new Set();
  const maxDims = new Set();
  for (const f of formats) {
    if (f.vcodec === "none") continue;
    if (typeof f.height === "number") {
      heights.add(f.height);
      if (typeof f.width === "number") {
        maxDims.add(Math.max(f.width, f.height));
      }
      continue;
    }
    if (typeof f.resolution === "string") {
      const match = f.resolution.match(/\\b(\\d{3,4})x(\\d{3,4})\\b/);
      if (match) {
        const w = Number(match[1]);
        const h = Number(match[2]);
        if (Number.isFinite(h)) heights.add(h);
        if (Number.isFinite(w) && Number.isFinite(h)) maxDims.add(Math.max(w, h));
      }
    }
    if (typeof f.format === "string") {
      const match = f.format.match(/\\b(\\d{3,4})p\\b/i);
      if (match) heights.add(Number(match[1]));
    }
    if (typeof f.format_note === "string") {
      const match = f.format_note.match(/\\b(\\d{3,4})p\\b/i);
      if (match) heights.add(Number(match[1]));
    }
    if (typeof f.width === "number" && typeof f.height === "number") {
      maxDims.add(Math.max(f.width, f.height));
    }
  }
  if (typeof data.height === "number") heights.add(data.height);
  if (typeof data.width === "number" && typeof data.height === "number") {
    maxDims.add(Math.max(data.width, data.height));
  }

  const out = {};
  for (const q of ALLOWED_QUALITIES) {
    const heightOk = Array.from(heights).some((h) => Number.isFinite(h) && h >= q);
    const dimOk = Array.from(maxDims).some((d) => Number.isFinite(d) && d >= q);
    out[q] = heightOk || dimOk;
  }

  if (!out[480] && !out[720] && !out[1080]) {
    out[480] = true;
  }

  debugLog(
    `quality-detect heights=${JSON.stringify(
      Array.from(heights).filter((h) => Number.isFinite(h)).sort((a, b) => a - b)
    )}`
  );
  debugLog(
    `quality-detect maxDims=${JSON.stringify(
      Array.from(maxDims).filter((d) => Number.isFinite(d)).sort((a, b) => a - b)
    )}`
  );

  return out;
}

async function getVideoInfo(url, platform) {
  const cached = infoCache.get(url);
  if (cached && Date.now() - cached.createdAt < 5 * 60 * 1000) {
    return cached.data;
  }

  const { stdout, stderr } = await runYtDlp([
    ...INFO_ARGS,
    url,
  ]);
  debugLog(`info url=${url}`);
  if (stderr) debugLog(`info stderr=${stderr.trim().slice(0, 1000)}`);

  const data = JSON.parse(stdout);
  if (DEBUG_YTDLP) {
    try {
      const formats = Array.isArray(data.formats) ? data.formats : [];
      const heights = formats
        .map((f) => f.height)
        .filter((h) => Number.isFinite(h))
        .sort((a, b) => b - a)
        .slice(0, 10);
      const hiFormats = formats
        .filter((f) => Number.isFinite(f.height) && f.height >= 720)
        .slice(0, 5)
        .map((f) => ({
          id: f.format_id,
          height: f.height,
          width: f.width,
          ext: f.ext,
          v: f.vcodec,
          a: f.acodec,
          note: f.format_note,
        }));
      debugLog(`info formats=${formats.length} topHeights=${JSON.stringify(heights)}`);
      debugLog(`info hiFormats=${JSON.stringify(hiFormats)}`);
    } catch {
      // ignore debug failures
    }
  }
  const info = {
    platform,
    title: data.title || "Video",
    uploader: data.uploader || null,
    duration: data.duration || null,
    thumbnail: data.thumbnail || null,
    qualities: resolveQualitiesFromMetadata(data),
  };

  infoCache.set(url, { createdAt: Date.now(), data: info });
  return info;
}

async function removeEntryByKey(key) {
  const entry = downloadCache.get(key);
  if (!entry) return;

  if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
  downloadCache.delete(key);

  if (entry.tempDir) {
    try {
      await fsp.rm(entry.tempDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function scheduleRemoval(key, ttlMs) {
  const entry = downloadCache.get(key);
  if (!entry) return;
  if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer);
  entry.expiresAt = Date.now() + ttlMs;
  entry.cleanupTimer = setTimeout(() => {
    removeEntryByKey(key).catch(() => {});
  }, ttlMs);
}

function getEntry(url, quality) {
  const key = qualityKey(url, quality);
  const entry = downloadCache.get(key);
  if (!entry) return { key, entry: null };
  if (entry.expiresAt && Date.now() > entry.expiresAt) {
    removeEntryByKey(key).catch(() => {});
    return { key, entry: null };
  }
  return { key, entry };
}

async function startPrefetch(url, quality, info) {
  const { key, entry: existing } = getEntry(url, quality);
  if (existing && (existing.status === "preparing" || existing.status === "ready")) {
    return existing;
  }

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "videodownload-"));
  const outputTemplate = path.join(tempDir, "%(title).80B-%(id)s.%(ext)s");

  const entry = {
    key,
    url,
    quality,
    status: "preparing",
    tempDir,
    createdAt: Date.now(),
    expiresAt: null,
    filePath: null,
    fileName: null,
    fileSize: null,
    error: null,
    cleanupTimer: null,
    meta: info,
  };

  downloadCache.set(key, entry);

  (async () => {
    try {
      const args = [
        "--no-playlist",
        "--no-warnings",
        "--restrict-filenames",
        "--socket-timeout",
        "15",
        "--concurrent-fragments",
        "4",
        "--merge-output-format",
        "mp4",
        "-S",
        `res:${quality},vcodec:h264,acodec:m4a`,
        "--format",
        getQualityFormatString(quality),
        ...(HAS_ARIA2 ? ["--downloader", "aria2c"] : []),
        "--print",
        "widthxheight",
        "--print",
        "after_move:filepath",
        "-o",
        outputTemplate,
        url,
      ];

      const { stdout } = await runYtDlp(args);
      debugLog(`download url=${url} quality=${quality} args=${JSON.stringify(args)}`);
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      const filePath = lines.pop();
      const resolution = lines.pop() || null;

      if (!filePath || !fs.existsSync(filePath)) {
        throw new Error("Downloaded file not found.");
      }

      const stat = await fsp.stat(filePath);
      const ext = path.extname(filePath) || ".mp4";
      const safeTitle = safeFilename(info.title || "video");

      entry.filePath = filePath;
      entry.fileName = `${safeTitle}-${quality}p${ext}`;
      entry.fileSize = stat.size;
      entry.resolution = resolution;
      entry.status = "ready";
      entry.error = null;
      scheduleRemoval(key, CACHE_TTL_MS);
    } catch (err) {
      entry.status = "error";
      entry.error = err.message || "Download failed.";
      scheduleRemoval(key, ERROR_TTL_MS);
    }
  })();

  return entry;
}

function buildStatusResponse(entry) {
  const ttlSeconds = entry.expiresAt ? Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 1000)) : 0;
  return {
    ok: true,
    status: entry.status,
    quality: entry.quality,
    ttlSeconds,
    title: entry.meta?.title || "Video",
    uploader: entry.meta?.uploader || null,
    duration: entry.meta?.duration || null,
    thumbnail: entry.meta?.thumbnail || null,
    resolution: entry.resolution || null,
    error: entry.status === "error" ? entry.error : null,
  };
}

async function ensureReadyBinary(res) {
  const binary = await checkYtDlp();
  if (!binary.installed) {
    sendJson(res, 503, {
      ok: false,
      error: "Server dependency missing. Please contact support.",
    });
    return false;
  }
  return true;
}

async function handleInfo(res, payload) {
  const url = String(payload.url || "").trim();
  const link = isSupportedVideoUrl(url);
  if (!link.valid) {
    sendJson(res, 400, { ok: false, error: link.reason });
    return;
  }

  if (!(await ensureReadyBinary(res))) return;

  try {
    const info = await getVideoInfo(url, link.platform);
    sendJson(res, 200, { ok: true, ...info });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || "Failed to analyze this link." });
  }
}

async function handlePrepare(res, payload) {
  const url = String(payload.url || "").trim();
  const quality = parseQuality(payload.quality);

  const link = isSupportedVideoUrl(url);
  if (!link.valid) {
    sendJson(res, 400, { ok: false, error: link.reason });
    return;
  }

  if (!quality) {
    sendJson(res, 400, { ok: false, error: "Invalid quality option." });
    return;
  }

  if (!(await ensureReadyBinary(res))) return;

  try {
    const info = await getVideoInfo(url, link.platform);
    if (!info.qualities[quality]) {
      sendJson(res, 400, { ok: false, error: `${quality}p is not available for this video.` });
      return;
    }

    const entry = await startPrefetch(url, quality, info);
    sendJson(res, 200, buildStatusResponse(entry));
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || "Failed to prepare download." });
  }
}

async function handleStatus(res, requestUrl) {
  const url = (requestUrl.searchParams.get("url") || "").trim();
  const quality = parseQuality(requestUrl.searchParams.get("quality"));

  const link = isSupportedVideoUrl(url);
  if (!link.valid) {
    sendJson(res, 400, { ok: false, error: link.reason });
    return;
  }

  if (!quality) {
    sendJson(res, 400, { ok: false, error: "Invalid quality option." });
    return;
  }

  const { entry } = getEntry(url, quality);
  if (!entry) {
    sendJson(res, 404, { ok: false, error: "No active request for this quality." });
    return;
  }

  sendJson(res, 200, buildStatusResponse(entry));
}

async function handleDownload(res, requestUrl) {
  const url = (requestUrl.searchParams.get("url") || "").trim();
  const quality = parseQuality(requestUrl.searchParams.get("quality"));

  const link = isSupportedVideoUrl(url);
  if (!link.valid) {
    sendJson(res, 400, { ok: false, error: link.reason });
    return;
  }

  if (!quality) {
    sendJson(res, 400, { ok: false, error: "Invalid quality option." });
    return;
  }

  const { entry } = getEntry(url, quality);
  if (!entry) {
    sendJson(res, 404, { ok: false, error: "Video is not ready yet." });
    return;
  }

  if (entry.status === "preparing") {
    sendJson(res, 425, { ok: false, error: "Video is still getting ready." });
    return;
  }

  if (entry.status === "error") {
    sendJson(res, 500, { ok: false, error: entry.error || "Failed to prepare video." });
    return;
  }

  if (!entry.filePath || !fs.existsSync(entry.filePath)) {
    sendJson(res, 410, { ok: false, error: "This download expired. Please prepare again." });
    return;
  }

  try {
    const stats = fs.statSync(entry.filePath);
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": stats.size,
      "Content-Disposition": buildContentDisposition(entry.fileName || "video.mp4"),
    });
    fs.createReadStream(entry.filePath).pipe(res);
  } catch {
    sendJson(res, 500, { ok: false, error: "Failed to start download." });
  }
}

async function serveStatic(res, pathname) {
  const normalized = pathname === "/" ? "/index.html" : pathname;
  const fullPath = path.normalize(path.join(PUBLIC_DIR, normalized));

  if (!fullPath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { ok: false, error: "Forbidden" });
    return;
  }

  try {
    const stat = await fsp.stat(fullPath);
    if (!stat.isFile()) {
      sendJson(res, 404, { ok: false, error: "Not found" });
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Content-Length": stat.size,
    });
    fs.createReadStream(fullPath).pipe(res);
  } catch {
    sendJson(res, 404, { ok: false, error: "Not found" });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const requestUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);

    if (req.method === "GET" && requestUrl.pathname === "/api/health") {
      const binary = await checkYtDlp();
      sendJson(res, 200, { ok: true, ytDlp: binary, downloader: HAS_ARIA2 ? "aria2" : "yt-dlp" });
      return;
    }

    if (req.method === "POST" && requestUrl.pathname === "/api/info") {
      const payload = await parseBody(req);
      await handleInfo(res, payload);
      return;
    }

    if (req.method === "POST" && requestUrl.pathname === "/api/prepare") {
      const payload = await parseBody(req);
      await handlePrepare(res, payload);
      return;
    }

    if (req.method === "GET" && requestUrl.pathname === "/api/status") {
      await handleStatus(res, requestUrl);
      return;
    }

    if (req.method === "GET" && requestUrl.pathname === "/api/download") {
      await handleDownload(res, requestUrl);
      return;
    }

    if (req.method === "GET") {
      await serveStatic(res, requestUrl.pathname);
      return;
    }

    sendJson(res, 405, { ok: false, error: "Method not allowed" });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || "Internal server error." });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Server running on http://${HOST}:${PORT}`);
  console.log(`Download mode: ${HAS_ARIA2 ? "aria2 accelerated" : "standard yt-dlp"}`);
});

server.on("error", (err) => {
  console.error("Server failed to start:", err.message);
  process.exit(1);
});
