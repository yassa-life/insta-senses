const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");

require("../importer.js");

// Builds a real ZIP (deflate for .json, stored for .html) like the one Instagram emails.
function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const raw = Buffer.from(content);
    const deflate = name.endsWith(".json");
    const data = deflate ? zlib.deflateRawSync(raw) : raw;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const zip = Buffer.concat([...locals, centralBuf, eocd]);
  return zip.buffer.slice(zip.byteOffset, zip.byteOffset + zip.length);
}

const followersJson = JSON.stringify([
  { title: "", media_list_data: [], string_list_data: [{ href: "https://www.instagram.com/alice", value: "alice", timestamp: 1 }] },
  { title: "", media_list_data: [], string_list_data: [{ href: "https://www.instagram.com/bob.b", value: "bob.b", timestamp: 2 }] }
]);
// Newer format: username in title, href uses /_u/
const followingJson = JSON.stringify({ relationships_following: [
  { title: "alice", string_list_data: [{ href: "https://www.instagram.com/_u/alice", timestamp: 1 }] },
  { title: "carol_c", string_list_data: [{ href: "https://www.instagram.com/_u/carol_c", timestamp: 2 }] },
  { string_list_data: [{ href: "https://www.instagram.com/_u/dave", timestamp: 3 }] }
] });

test("classifies only followers/following files", () => {
  assert.deepEqual(InstaImport.classifyFile("connections/followers_and_following/followers_1.json"), { type: "followers", format: "json" });
  assert.deepEqual(InstaImport.classifyFile("following (1).html"), { type: "following", format: "html" });
  for (const other of ["pending_follow_requests.json", "recently_unfollowed_profiles.json", "close_friends.json", "blocked_profiles.json", "followers_and_following"]) {
    assert.equal(InstaImport.classifyFile(other), null, other);
  }
});

test("reads usernames from old and new JSON formats, ignoring the /_u/ prefix", () => {
  assert.deepEqual(InstaImport.parseExportFile("followers_1.json", followersJson).items.map((x) => x.username), ["alice", "bob.b"]);
  assert.deepEqual(InstaImport.parseExportFile("following.json", followingJson).items.map((x) => x.username), ["alice", "carol_c", "dave"]);
});

test("reads usernames from the HTML export", () => {
  const html = `<html><body><div><a target="_blank" href="https://www.instagram.com/alice">alice</a></div>
    <div><a target="_blank" href="https://www.instagram.com/_u/bob.b">bob.b</a></div>
    <div><a href="https://help.instagram.com/">Help</a></div></body></html>`;
  assert.deepEqual(InstaImport.parseExportFile("followers_1.html", html).items.map((x) => x.username), ["alice", "bob.b"]);
});

test("reads followers and following straight out of the export ZIP", async () => {
  const zip = buildZip({
    "connections/followers_and_following/followers_1.json": followersJson,
    "connections/followers_and_following/following.json": followingJson,
    "connections/followers_and_following/pending_follow_requests.json": "[]",
    "connections/followers_and_following/followers_2.html": '<a href="https://www.instagram.com/erin">erin</a>',
    "start_here.html": "<html></html>"
  });
  const files = await InstaImport.readExportArchive(zip);
  assert.deepEqual(files.map((f) => f.name.split("/").pop()).sort(), ["followers_1.json", "followers_2.html", "following.json"]);
  const parsed = files.map((f) => InstaImport.parseExportFile(f.name, f.text));
  const followers = parsed.filter((p) => p.type === "followers").flatMap((p) => p.items.map((x) => x.username)).sort();
  assert.deepEqual(followers, ["alice", "bob.b", "erin"]);
});

test("takes the account name from Instagram's ZIP filename", () => {
  assert.equal(InstaImport.usernameFromArchiveName("instagram-yassa.life-2026-12-10-AbCd12.zip"), "yassa.life");
  assert.equal(InstaImport.usernameFromArchiveName("my-export.zip"), "");
});

test("rejects files that are not ZIP archives", () => {
  const notZip = new TextEncoder().encode("x".repeat(100)).buffer;
  assert.throws(() => InstaImport.listZipEntries(notZip), /not a ZIP/);
});

test("dates an old export by its filename, and today's by the import time", () => {
  const now = new Date(2026, 11, 24, 9);
  assert.equal(InstaImport.dateFromArchiveName("instagram-yassa.life-2026-12-10-AbCd12.zip", now), new Date(2026, 11, 10, 12).getTime());
  assert.equal(InstaImport.dateFromArchiveName("instagram-yassa.life-2026-12-24-AbCd12.zip", now), null);
  assert.equal(InstaImport.dateFromArchiveName("my-export.zip", now), null);
});
