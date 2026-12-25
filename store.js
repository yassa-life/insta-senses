globalThis.InstaStore = (() => {
  // Without the lastError check a full disk or quota would look like a successful save.
  const storageCall = (method, argument) => new Promise((resolve, reject) => {
    chrome.storage.local[method](argument, (result) => {
      const error = chrome.runtime?.lastError;
      if (error) reject(new Error(error.message));
      else resolve(result);
    });
  });
  const get = (keys) => storageCall("get", keys);
  const set = (value) => storageCall("set", value);
  const remove = (keys) => storageCall("remove", keys);

  const normalizeUsername = (value = "") => String(value).trim().replace(/^@/, "").toLowerCase();

  const normalize = (items = []) => {
    const seen = new Set();
    return items
      .filter((item) => item?.username)
      .map((item) => ({
        username: normalizeUsername(item.username),
        displayName: String(item.displayName || "").trim(),
        avatar: String(item.avatar || "").trim()
      }))
      .filter((item) => item.username && !seen.has(item.username) && seen.add(item.username));
  };

  // Snapshots of one list that can be compared, newest first. A partial capture would report
  // everyone it did not reach as "lost", so it only counts when there is no full list at all.
  function comparable(snapshots, type) {
    const all = (snapshots || []).filter((s) => s.type === type).sort((a, b) => b.createdAt - a.createdAt);
    const full = all.filter((s) => !s.partial);
    return full.length ? full : all.slice(0, 1);
  }

  function changesBetween(snapshots, fromTime, toTime) {
    if (fromTime > toTime) [fromTime, toTime] = [toTime, fromTime];
    const change = (type) => {
      const list = comparable(snapshots, type);
      const to = list.find((s) => s.createdAt <= toTime);
      if (!to) return { added: [], removed: [] };
      // The two lists are captured at different times, so fall back to this list's oldest one.
      const from = list.find((s) => s.createdAt <= fromTime) || list.at(-1);
      return compare(to.items, from.items);
    };
    const followers = change("followers");
    const following = change("following");
    return {
      newFollowers: followers.added,
      lostFollowers: followers.removed,
      newFollowing: following.added,
      lostFollowing: following.removed
    };
  }

  // Default range: far enough back to include the previous capture of both lists.
  function defaultRange(snapshots) {
    const lists = ["followers", "following"].map((type) => comparable(snapshots, type)).filter((list) => list.length);
    if (!lists.length) return null;
    const previous = lists.filter((list) => list.length > 1).map((list) => list[1].createdAt);
    const to = Math.max(...lists.map((list) => list[0].createdAt));
    return { from: previous.length ? Math.min(...previous) : to, to };
  }

  async function deleteSnapshot(id) {
    const { snapshots = [] } = await get(["snapshots"]);
    await set({ snapshots: snapshots.filter((snapshot) => snapshot.id !== id) });
  }

  async function saveSnapshot(snapshot) {
    const items = normalize(snapshot.items);
    if (!items.length && snapshot.source !== "confirmed-unfollow") return null;
    const { snapshots = [], profile = {} } = await get(["snapshots", "profile"]);
    const profileUsername = normalizeUsername(snapshot.profileUsername || profile.username || "account");
    const requestedTime = Number(snapshot.createdAt);
    const next = {
      ...snapshot,
      id: crypto.randomUUID(),
      createdAt: Number.isFinite(requestedTime) && requestedTime > 0 ? requestedTime : Date.now(),
      profileUsername,
      items
    };
    const pruned = [...snapshots, next].sort((a, b) => b.createdAt - a.createdAt).slice(0, 80);
    const nextProfile = { ...profile, username: profileUsername };
    await set({ snapshots: pruned, profile: nextProfile });
    return next;
  }

  function compare(current = [], previous = []) {
    const currentMap = new Map(normalize(current).map((x) => [x.username, x]));
    const previousMap = new Map(normalize(previous).map((x) => [x.username, x]));
    return {
      added: [...currentMap.values()].filter((x) => !previousMap.has(x.username)),
      removed: [...previousMap.values()].filter((x) => !currentMap.has(x.username))
    };
  }

  async function getDashboardData() {
    const { snapshots = [], profile = {} } = await get(["snapshots", "profile"]);
    const activeUsername = normalizeUsername(profile.username);
    const accountSnapshots = activeUsername
      ? snapshots.filter((snapshot) => normalizeUsername(snapshot.profileUsername) === activeUsername)
      : snapshots;
    const followers = comparable(accountSnapshots, "followers")[0];
    const following = comparable(accountSnapshots, "following")[0];
    const currentFollowers = followers?.items || [];
    const currentFollowing = following?.items || [];
    // With only one list captured, everyone would look like a non-mutual.
    const hasBoth = Boolean(followers && following);
    const followerNames = new Set(currentFollowers.map((x) => x.username));
    const followingNames = new Set(currentFollowing.map((x) => x.username));
    return {
      profile,
      snapshots: accountSnapshots,
      allSnapshots: snapshots,
      followers,
      following,
      currentFollowers,
      currentFollowing,
      notFollowingBack: hasBoth ? currentFollowing.filter((x) => !followerNames.has(x.username)) : [],
      youDoNotFollowBack: hasBoth ? currentFollowers.filter((x) => !followingNames.has(x.username)) : [],
      mutuals: currentFollowing.filter((x) => followerNames.has(x.username))
    };
  }

  const DAY_MS = 24 * 60 * 60 * 1000;
  // Followers/following list loads we allow. For reference, the open-source Instaloader
  // tool allows 200 requests per query type per 11 minutes (and 199 per 30 minutes on the
  // app API) before Instagram answers "429 Too Many Requests"; these stay well below that.
  const REQUEST_LIMITS = Object.freeze({ perMinute: 20, perTenMinutes: 60, perHour: 150 });
  const WINDOWS = [
    [60 * 1000, REQUEST_LIMITS.perMinute],
    [10 * 60 * 1000, REQUEST_LIMITS.perTenMinutes],
    [60 * 60 * 1000, REQUEST_LIMITS.perHour]
  ];
  // Auto-scroll stops this many loads short of each limit so it never causes a pause itself.
  const PACE_HEADROOM = 2;
  // A short burst only needs a short pause; only sustained volume earns a long one.
  const COOLDOWNS = Object.freeze({
    minute: 3 * 60 * 1000,
    tenMinutes: 15 * 60 * 1000,
    hour: 60 * 60 * 1000,
    // HTTP 429 from the list itself. Multiplied by the number seen in the last day.
    rate: 30 * 60 * 1000,
    throttle: 6 * 60 * 60 * 1000,
    checkpoint: DAY_MS
  });
  // Bumped when the limits change, so cool-downs computed under old rules are dropped.
  const ACTIVITY_POLICY = 2;
  const emptyActivity = () => ({
    requests: [],
    scrolls: [],
    captures: [],
    unfollows: [],
    signals: [],
    cooldownUntil: 0,
    policy: ACTIVITY_POLICY
  });

  // Cool-down that Instagram's own warnings still justify (used when migrating old logs).
  function signalCooldownUntil(signals = []) {
    return signals.reduce((until, item) => {
      if (item.type === "throttle" || item.type === "rate") return Math.max(until, item.t + COOLDOWNS[item.type]);
      if (item.type === "checkpoint" || item.type === "challenge") return Math.max(until, item.t + COOLDOWNS.checkpoint);
      return until;
    }, 0);
  }

  function pruneActivity(log = emptyActivity(), now = Date.now()) {
    const keep = (items, limit) => (items || []).filter((item) => now - item.t < DAY_MS).slice(-limit);
    const signals = keep(log.signals, 40);
    const migrated = log.policy !== ACTIVITY_POLICY;
    return {
      requests: keep(log.requests, 600),
      scrolls: keep(log.scrolls, 400),
      captures: keep(log.captures, 40),
      unfollows: keep(log.unfollows, 80),
      signals,
      cooldownUntil: migrated ? signalCooldownUntil(signals) : Number(log.cooldownUntil) || 0,
      policy: ACTIVITY_POLICY
    };
  }

  function formatWait(ms) {
    const minutes = Math.max(1, Math.ceil(ms / 60000));
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
  }

  // When the next list load fits every window (0 = now). Absolute, so it cannot go stale
  // while a caller waits for it.
  function nextSlotAt(times, now = Date.now()) {
    return WINDOWS.reduce((at, [ms, limit]) => {
      const cap = limit - PACE_HEADROOM;
      const recent = times.filter((t) => now - t < ms).sort((a, b) => a - b);
      return recent.length < cap ? at : Math.max(at, recent[recent.length - cap] + ms);
    }, 0);
  }

  function assessRisk(log = emptyActivity(), now = Date.now()) {
    const data = pruneActivity(log, now);
    const countSince = (items, ms) => items.filter((item) => now - item.t < ms).length;
    const last60 = countSince(data.requests, 60 * 1000);
    const last10m = countSince(data.requests, 10 * 60 * 1000);
    const lastHour = countSince(data.requests, 60 * 60 * 1000);
    const scrolls10m = countSince(data.scrolls, 10 * 60 * 1000);
    const captures24 = data.captures.length;
    const unfollowsHour = countSince(data.unfollows, 60 * 60 * 1000);
    const recentThrottle = data.signals.some((item) => item.type === "throttle" && now - item.t < COOLDOWNS.throttle);
    const recentCheckpoint = data.signals.some((item) => (item.type === "checkpoint" || item.type === "challenge") && now - item.t < COOLDOWNS.checkpoint);
    // Longest window that is over its limit decides how long the pause lasts.
    const volumeWindow = lastHour >= REQUEST_LIMITS.perHour
      ? "hour"
      : last10m >= REQUEST_LIMITS.perTenMinutes
        ? "tenMinutes"
        : last60 >= REQUEST_LIMITS.perMinute
          ? "minute"
          : null;
    const volumeLimit = Boolean(volumeWindow);
    const cooling = data.cooldownUntil > now;

    // Volume score = how close the busiest window is to its limit (0–70).
    const usage = Math.max(
      last60 / REQUEST_LIMITS.perMinute,
      last10m / REQUEST_LIMITS.perTenMinutes,
      lastHour / REQUEST_LIMITS.perHour
    );
    let score = Math.min(70, usage * 70);
    score += Math.min(6, scrolls10m * 0.05);
    score += Math.min(8, captures24 * 2);
    score += Math.min(12, unfollowsHour * 4);
    if (recentThrottle) score += 38;
    if (recentCheckpoint) score += 50;
    // Only a real limit or an Instagram warning may pause a capture; a busy but allowed pace may not.
    if (!volumeLimit && !recentThrottle && !recentCheckpoint) score = Math.min(score, 74);
    if (volumeLimit) score = Math.max(score, 78);
    if (cooling) score = Math.max(score, 78);
    score = Math.min(100, Math.round(score));

    const level = score < 25 ? "low" : score < 50 ? "moderate" : score < 75 ? "high" : "critical";
    const delayMs = level === "low" ? 2600 : level === "moderate" ? 4500 : level === "high" ? 8000 : 12000;
    const jitterMs = level === "low" ? 1400 : level === "moderate" ? 1800 : 2500;
    const blocked = level === "critical" || cooling;
    const waitMs = Math.max(0, data.cooldownUntil - now);
    const advice = blocked
      ? `List loading is paused for ${formatWait(waitMs || COOLDOWNS[volumeWindow] || COOLDOWNS.minute)}. Collected accounts are kept.`
      : level === "high"
        ? "Close to the limit, so auto-scroll is running slower"
        : level === "moderate"
          ? "Activity is picking up, so auto-scroll is easing off"
          : "Close to normal browsing";

    return {
      score,
      level,
      label: level === "low" ? "Low" : level === "moderate" ? "Moderate" : level === "high" ? "High" : "Critical",
      last60,
      last10m,
      lastHour,
      captures24,
      unfollowsHour,
      delayMs,
      jitterMs,
      blocked,
      cooling,
      volumeLimit,
      volumeWindow,
      waitMs,
      cooldownUntil: data.cooldownUntil,
      nextSlotAt: nextSlotAt(data.requests.map((item) => item.t), now),
      advice
    };
  }

  async function loadActivity() {
    const { activityLog } = await get(["activityLog"]);
    return pruneActivity(activityLog);
  }

  async function recordEvents(events = []) {
    if (!events.length) return assessRisk(await loadActivity());
    const now = Date.now();
    const current = await loadActivity();
    for (const event of events) {
      const row = { t: event.t || now, ...event };
      // A re-injected content script reads the page's old requests again; same time = same request.
      if (event.kind === "request") { if (!current.requests.some((item) => item.t === row.t)) current.requests.push(row); }
      else if (event.kind === "scroll") current.scrolls.push(row);
      else if (event.kind === "capture") current.captures.push(row);
      else if (event.kind === "unfollow") current.unfollows.push(row);
      else if (event.kind === "signal") current.signals.push(row);
    }
    const risk = assessRisk(current, now);
    const sawCheckpoint = events.some((event) => event.kind === "signal" && (event.type === "checkpoint" || event.type === "challenge"));
    const sawThrottle = events.some((event) => event.kind === "signal" && event.type === "throttle");
    const cooldownMs = sawCheckpoint
      ? COOLDOWNS.checkpoint
      : sawThrottle
        ? COOLDOWNS.throttle
        : events.some((event) => event.kind === "signal" && event.type === "rate")
        ? COOLDOWNS.rate * current.signals.filter((item) => item.type === "rate").length
        // Only start a volume cool-down when it is not already running; otherwise every
        // event recorded during a cool-down would push the end time out again forever.
        : risk.level === "critical" && !risk.cooling
          ? COOLDOWNS[risk.volumeWindow] || COOLDOWNS.minute
          : 0;
    if (cooldownMs) current.cooldownUntil = Math.max(current.cooldownUntil, now + cooldownMs);
    await set({ activityLog: pruneActivity(current, now) });
    return assessRisk(current, now);
  }

  async function getRisk() {
    return assessRisk(await loadActivity());
  }

  return { get, set, remove, saveSnapshot, deleteSnapshot, compare, comparable, changesBetween, defaultRange, getDashboardData, normalize, normalizeUsername, assessRisk, recordEvents, getRisk, formatWait, nextSlotAt, REQUEST_LIMITS, COOLDOWNS };
})();
