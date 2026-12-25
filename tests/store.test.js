const test = require("node:test");
const assert = require("node:assert/strict");
const { webcrypto } = require("node:crypto");

global.crypto ??= webcrypto;

const storage = {};
global.chrome = {
  storage: {
    local: {
      get(keys, callback) {
        const names = Array.isArray(keys) ? keys : [keys];
        callback(Object.fromEntries(names.map((key) => [key, storage[key]])));
      },
      set(values, callback) {
        Object.assign(storage, values);
        callback?.();
      },
      remove(keys, callback) {
        for (const key of Array.isArray(keys) ? keys : [keys]) delete storage[key];
        callback?.();
      }
    }
  }
};

require("../store.js");

test.beforeEach(() => {
  for (const key of Object.keys(storage)) delete storage[key];
});

test("normalizes and deduplicates usernames", () => {
  assert.deepEqual(InstaStore.normalize([
    { username: " @Alice ", displayName: " Alice A. " },
    { username: "alice", displayName: "duplicate" },
    { username: "BOB" }
  ]), [
    { username: "alice", displayName: "Alice A.", avatar: "" },
    { username: "bob", displayName: "", avatar: "" }
  ]);
});

test("compares added and removed accounts", () => {
  const result = InstaStore.compare(
    [{ username: "alice" }, { username: "carol" }],
    [{ username: "alice" }, { username: "bob" }]
  );
  assert.deepEqual(result.added.map((person) => person.username), ["carol"]);
  assert.deepEqual(result.removed.map((person) => person.username), ["bob"]);
});

test("keeps dashboard snapshots isolated by active profile", async () => {
  await InstaStore.saveSnapshot({
    type: "followers",
    profileUsername: "alice",
    items: [{ username: "alice_fan" }]
  });
  await InstaStore.saveSnapshot({
    type: "followers",
    profileUsername: "bob",
    items: [{ username: "bob_fan" }]
  });

  const bob = await InstaStore.getDashboardData();
  assert.equal(bob.profile.username, "bob");
  assert.deepEqual(bob.currentFollowers.map((person) => person.username), ["bob_fan"]);
  assert.equal(bob.allSnapshots.length, 2);

  await InstaStore.set({ profile: { username: "alice" } });
  const alice = await InstaStore.getDashboardData();
  assert.deepEqual(alice.currentFollowers.map((person) => person.username), ["alice_fan"]);
});

test("restores a backup timestamp but always creates a fresh id", async () => {
  const createdAt = 1_700_000_000_000;
  const snapshot = await InstaStore.saveSnapshot({
    id: "untrusted-id",
    createdAt,
    type: "following",
    profileUsername: "alice",
    items: [{ username: "friend" }],
    source: "backup-import"
  });

  assert.equal(snapshot.createdAt, createdAt);
  assert.notEqual(snapshot.id, "untrusted-id");
});

test("blocks captures after critical Instagram safety signals", () => {
  const risk = InstaStore.assessRisk({
    requests: [],
    scrolls: [],
    captures: [],
    unfollows: [],
    signals: [
      { t: Date.now(), type: "throttle" },
      { t: Date.now(), type: "checkpoint" }
    ],
    cooldownUntil: 0
  });
  assert.equal(risk.blocked, true);
  assert.equal(risk.level, "critical");
});

test("blocks capture at the conservative ten-minute request ceiling", () => {
  const now = Date.now();
  const requests = Array.from({ length: InstaStore.REQUEST_LIMITS.perTenMinutes }, (_, index) => ({
    t: now - 90_000 - index * 1_000,
    kind: "request"
  }));
  const risk = InstaStore.assessRisk({
    requests,
    scrolls: [],
    captures: [],
    unfollows: [],
    signals: [],
    cooldownUntil: 0
  }, now);
  assert.equal(risk.volumeLimit, true);
  assert.equal(risk.blocked, true);
});

test("persists a long cooldown after an Instagram throttle signal", async () => {
  const before = Date.now();
  const risk = await InstaStore.recordEvents([{ kind: "signal", type: "throttle" }]);
  assert.equal(risk.blocked, true);
  assert.ok(risk.cooldownUntil >= before + 6 * 60 * 60 * 1000);
});

test("does not keep extending a volume cooldown while it is already running", async () => {
  const now = Date.now();
  const cooldownUntil = now + 10 * 60 * 1000;
  storage.activityLog = {
    requests: [],
    scrolls: [],
    captures: [],
    unfollows: [],
    signals: [],
    cooldownUntil,
    policy: 2
  };
  const risk = await InstaStore.recordEvents([{ kind: "unfollow", username: "someone" }]);
  assert.equal(risk.blocked, true);
  assert.equal(risk.cooldownUntil, cooldownUntil);
});

test("a short burst over the per-minute limit pauses for minutes, not an hour", async () => {
  const now = Date.now();
  const burst = Array.from({ length: InstaStore.REQUEST_LIMITS.perMinute }, (_, i) => ({ kind: "request", t: now - 5_000 - i }));
  const risk = await InstaStore.recordEvents(burst);
  assert.equal(risk.blocked, true);
  assert.equal(risk.volumeWindow, "minute");
  assert.ok(risk.cooldownUntil - now <= InstaStore.COOLDOWNS.minute + 1_000);
  assert.ok(risk.cooldownUntil - now < 10 * 60 * 1000);
});

test("normal capture pace (12 list loads in 2 minutes) is not blocked", () => {
  const now = Date.now();
  const requests = Array.from({ length: 12 }, (_, i) => ({ kind: "request", t: now - i * 10_000 }));
  const risk = InstaStore.assessRisk({ requests, scrolls: [], captures: [], unfollows: [], signals: [], cooldownUntil: 0, policy: 2 }, now);
  assert.equal(risk.blocked, false);
});

test("drops cool-downs set under the old limits but keeps Instagram warning cool-downs", async () => {
  const now = Date.now();
  storage.activityLog = { requests: [], scrolls: [], captures: [], unfollows: [], signals: [], cooldownUntil: now + 45 * 60 * 1000 };
  assert.equal((await InstaStore.getRisk()).blocked, false);
  storage.activityLog = { requests: [], scrolls: [], captures: [], unfollows: [], signals: [{ kind: "signal", type: "throttle", t: now - 60_000 }], cooldownUntil: now + 45 * 60 * 1000 };
  const risk = await InstaStore.getRisk();
  assert.equal(risk.blocked, true);
  assert.ok(risk.cooldownUntil > now + 5 * 60 * 60 * 1000);
});

const emptyLog = { requests: [], scrolls: [], captures: [], unfollows: [], signals: [], cooldownUntil: 0, policy: 2 };
const snap = (type, createdAt, names, extra = {}) => ({ type, createdAt, items: names.map((username) => ({ username })), ...extra });
const names = (people) => people.map((person) => person.username);

test("auto-scroll at full allowed pace never trips the pause by itself", () => {
  const now = Date.now();
  const busy = Array.from({ length: InstaStore.REQUEST_LIMITS.perTenMinutes - 2 }, (_, i) => ({ t: now - i * 10_000 }));
  const risk = InstaStore.assessRisk({ ...emptyLog, requests: busy, scrolls: busy, captures: busy.slice(0, 4) }, now);
  assert.equal(risk.blocked, false);
});

test("the next load slot is when the oldest load leaves the full window", () => {
  const now = 1_000_000_000;
  const cap = InstaStore.REQUEST_LIMITS.perMinute - 2;
  const times = Array.from({ length: cap }, (_, i) => now - 40_000 + i * 1_000);
  assert.equal(InstaStore.nextSlotAt(times.slice(1), now), 0);
  assert.equal(InstaStore.nextSlotAt(times, now), now + 20_000);
  assert.equal(InstaStore.nextSlotAt(times, now + 20_000), 0);
});

test("each HTTP 429 in a day backs off longer", async () => {
  const now = Date.now();
  const first = await InstaStore.recordEvents([{ kind: "signal", type: "rate" }]);
  assert.ok(Math.abs(first.cooldownUntil - now - InstaStore.COOLDOWNS.rate) < 1_000);
  const second = await InstaStore.recordEvents([{ kind: "signal", type: "rate" }]);
  assert.ok(Math.abs(second.cooldownUntil - now - 2 * InstaStore.COOLDOWNS.rate) < 1_000);
});

test("the same request read twice is counted once", async () => {
  const t = Date.now() - 1_000.25;
  await InstaStore.recordEvents([{ kind: "request", t }]);
  assert.equal((await InstaStore.recordEvents([{ kind: "request", t }])).last60, 1);
});

test("a partial capture never reports people as lost", () => {
  const snapshots = [snap("followers", 1, ["a", "b", "c"]), snap("followers", 2, ["a"], { partial: true })];
  assert.deepEqual(InstaStore.changesBetween(snapshots, 1, 2).lostFollowers, []);
  assert.equal(InstaStore.comparable(snapshots, "followers")[0].createdAt, 1);
  assert.equal(InstaStore.comparable([snapshots[1]], "followers")[0].createdAt, 2);
});

test("the default range shows changes in both lists when they were captured at different times", () => {
  const snapshots = [snap("followers", 1, ["a"]), snap("following", 2, ["x"]), snap("followers", 3, ["a", "b"]), snap("following", 4, ["y"])];
  const { from, to } = InstaStore.defaultRange(snapshots);
  const changes = InstaStore.changesBetween(snapshots, from, to);
  assert.deepEqual(names(changes.newFollowers), ["b"]);
  assert.deepEqual(names(changes.newFollowing), ["y"]);
  assert.deepEqual(names(changes.lostFollowing), ["x"]);
  assert.equal(InstaStore.defaultRange([]), null);
});

test("follow-back lists stay empty until both lists exist", async () => {
  await InstaStore.saveSnapshot({ type: "following", profileUsername: "alice", items: [{ username: "x" }] });
  assert.deepEqual((await InstaStore.getDashboardData()).notFollowingBack, []);
});

test("a failed write is reported instead of looking saved", async () => {
  const realSet = chrome.storage.local.set;
  chrome.storage.local.set = (_, callback) => {
    chrome.runtime = { lastError: { message: "QUOTA_BYTES quota exceeded" } };
    callback();
    delete chrome.runtime;
  };
  try {
    await assert.rejects(InstaStore.saveSnapshot({ type: "followers", profileUsername: "alice", items: [{ username: "x" }] }), /QUOTA/);
  } finally {
    chrome.storage.local.set = realSet;
  }
});

test("deletes only the chosen snapshot", async () => {
  const first = await InstaStore.saveSnapshot({ type: "followers", profileUsername: "alice", items: [{ username: "x" }] });
  const second = await InstaStore.saveSnapshot({ type: "followers", profileUsername: "alice", items: [{ username: "y" }] });
  await InstaStore.deleteSnapshot(first.id);
  assert.deepEqual(storage.snapshots.map((item) => item.id), [second.id]);
});
