// Reads Instagram's official "Export your information" download (ZIP, JSON or HTML).
// Nothing here talks to Instagram: the files are produced by Instagram itself, so importing
// them carries no account risk. Works in the dashboard and in Node tests.
globalThis.InstaImport = (() => {
  const RESERVED = new Set(["_u", "accounts", "explore", "p", "reel", "reels", "stories"]);
  const usernamePattern = /^[a-z0-9._]{1,30}$/i;
  // followers_1.json, followers_2.html, following.json, plus browser-renamed copies like "following (1).json"
  const FILE_PATTERNS = [
    ["followers", /^followers(?:_\d+)?(?: ?\(\d+\))?\.(json|html)$/i],
    ["following", /^following(?: ?\(\d+\))?\.(json|html)$/i]
  ];

  const baseName = (path = "") => String(path).split(/[\\/]/).pop();

  function classifyFile(path) {
    const name = baseName(path);
    for (const [type, pattern] of FILE_PATTERNS) {
      const match = name.match(pattern);
      if (match) return { type, format: match[1].toLowerCase() };
    }
    return null;
  }

  // "instagram-yassa.life-2026-12-10-AbCdEf.zip" -> "yassa.life"
  function usernameFromArchiveName(filename = "") {
    const match = baseName(filename).match(/^instagram-([a-z0-9._]{1,30})-\d{4}-\d{2}-\d{2}/i);
    return match ? match[1].toLowerCase() : "";
  }

  // An old export must not be stored as today's list, or newer captures would compare against it
  // backwards. Returns noon of the export day, or null for today's and unnamed files.
  function dateFromArchiveName(filename = "", now = new Date()) {
    const match = baseName(filename).match(/^instagram-[a-z0-9._]{1,30}-(\d{4})-(\d{2})-(\d{2})/i);
    if (!match) return null;
    const noon = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12);
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return noon < today ? noon.getTime() : null;
  }

  function usernameFromHref(href = "") {
    try {
      const parts = new URL(href, "https://www.instagram.com").pathname.split("/").filter(Boolean);
      // Newer exports link to /_u/<username>
      const candidate = parts[0] === "_u" ? parts[1] : parts[0];
      return candidate && !RESERVED.has(candidate.toLowerCase()) && usernamePattern.test(candidate) ? candidate : "";
    } catch {
      return "";
    }
  }

  function usernameFromRow(row) {
    const entry = row?.string_list_data?.[0] || row;
    for (const value of [entry?.value, entry?.username, row?.title]) {
      const clean = String(value || "").trim().replace(/^@/, "");
      if (clean && usernamePattern.test(clean)) return clean;
    }
    return usernameFromHref(entry?.href || row?.href || "");
  }

  function rowsFromJson(json, type) {
    if (Array.isArray(json)) return json;
    const key = type === "followers" ? "relationships_followers" : "relationships_following";
    if (Array.isArray(json?.[key])) return json[key];
    // Fall back to the first array of relationship-looking rows.
    const firstArray = Object.values(json || {}).find((value) => Array.isArray(value));
    return firstArray || [];
  }

  function parseJson(text, type) {
    const json = JSON.parse(text);
    return rowsFromJson(json, type).map(usernameFromRow).filter(Boolean);
  }

  function parseHtml(text) {
    const names = [];
    const linkPattern = /<a\b[^>]*href="([^"]+)"[^>]*>/gi;
    let match;
    while ((match = linkPattern.exec(text))) {
      const href = match[1].replace(/&amp;/g, "&");
      if (!/instagram\.com\//i.test(href)) continue;
      const username = usernameFromHref(href);
      if (username) names.push(username);
    }
    return names;
  }

  // Returns { type, items } for a followers/following file, or null if the file is something else.
  function parseExportFile(path, text) {
    const kind = classifyFile(path);
    if (!kind) return null;
    const usernames = kind.format === "html" ? parseHtml(text) : parseJson(text, kind.type);
    return { type: kind.type, items: usernames.map((username) => ({ username, displayName: "", avatar: "" })) };
  }

  // ---- Minimal ZIP reader (stored + deflate), using the browser's DecompressionStream ----
  const SIG_EOCD = 0x06054b50;
  const SIG_CENTRAL = 0x02014b50;
  const SIG_LOCAL = 0x04034b50;

  function listZipEntries(buffer) {
    const view = new DataView(buffer);
    let eocd = -1;
    for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 22 - 0xffff); i -= 1) {
      if (view.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("This file is not a ZIP archive");
    const count = view.getUint16(eocd + 10, true);
    let offset = view.getUint32(eocd + 16, true);
    if (count === 0xffff || offset === 0xffffffff) {
      throw new Error("This export is too large to read as a ZIP. Extract it and select the followers/following files instead.");
    }
    const decoder = new TextDecoder();
    const entries = [];
    for (let i = 0; i < count; i += 1) {
      if (view.getUint32(offset, true) !== SIG_CENTRAL) throw new Error("The ZIP archive looks damaged");
      const method = view.getUint16(offset + 10, true);
      const compressedSize = view.getUint32(offset + 20, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const commentLength = view.getUint16(offset + 32, true);
      const localOffset = view.getUint32(offset + 42, true);
      const name = decoder.decode(new Uint8Array(buffer, offset + 46, nameLength));
      entries.push({ name, method, compressedSize, localOffset });
      offset += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  }

  async function readZipEntry(buffer, entry) {
    const view = new DataView(buffer);
    if (view.getUint32(entry.localOffset, true) !== SIG_LOCAL) throw new Error("The ZIP archive looks damaged");
    const start = entry.localOffset + 30 + view.getUint16(entry.localOffset + 26, true) + view.getUint16(entry.localOffset + 28, true);
    const data = new Uint8Array(buffer, start, entry.compressedSize);
    if (entry.method === 0) return new TextDecoder().decode(data);
    if (entry.method !== 8) throw new Error(`Unsupported compression in ${entry.name}`);
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Response(stream).text();
  }

  // Pulls just the followers/following files out of an Instagram export ZIP.
  async function readExportArchive(buffer) {
    const files = [];
    for (const entry of listZipEntries(buffer)) {
      if (!classifyFile(entry.name)) continue;
      files.push({ name: entry.name, text: await readZipEntry(buffer, entry) });
    }
    return files;
  }

  return { classifyFile, usernameFromArchiveName, dateFromArchiveName, usernameFromHref, usernameFromRow, parseExportFile, listZipEntries, readExportArchive };
})();
