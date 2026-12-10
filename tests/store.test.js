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
  const burst = Array.from({ length: InstaStore.REQUEST_LIMITS.perMinute }, () => ({ kind: "request", t: now - 5_000 }));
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
