(function () {
  // The popup may inject this script on demand. Skip if a live copy is already running;
  // a copy orphaned by an extension reload has lost chrome.runtime.id and is replaced.
  const contextAlive = () => { try { return Boolean(chrome.runtime?.id); } catch { return false; } };
  if (globalThis.__instaSenses?.alive?.()) return;
  globalThis.__instaSenses = { alive: contextAlive };

  let session = null;
  let observer = null;
  let panel = null;
  let scanTimer = null;
  let autoScrollTimer = null;
  let refreshQueued = false;
  let pendingEvents = [];
  let flushTimer = null;
  let activeWarning = null;
  let lastRateSignal = 0;
  let latestRisk = { score: 0, level: "low", label: "Low", advice: "Close to normal browsing", blocked: false, cooldownUntil: 0, nextSlotAt: 0, delayMs: 2600, jitterMs: 1400 };

  const text = (el) => (el?.textContent || "").trim();
  const usernamePattern = /^[a-zA-Z0-9._]{1,30}$/;
  const reservedPaths = new Set([
    "explore", "accounts", "direct", "reels", "reel", "stories", "p", "tv",
    "about", "legal", "privacy", "directory", "nametag", "lite", "emailsignup",
    "developer", "session", "challenge", "web", "graphql", "api", "static",
    "tagged", "saved", "highlights"
  ]);
  const throttlePattern = /try again later|we limit how often|too many requests|please wait a few minutes|temporarily blocked|action blocked/i;
  const checkpointPattern = /confirm (it.?s|it's) you|suspicious activity|help us confirm|enter the code we sent|we noticed unusual/i;

  const normalizePath = (pathname) => (pathname || "/").replace(/\/+$/, "") || "/";

  function detectProfile() {
    const match = normalizePath(location.pathname).match(/^\/([^/]+)(?:\/(followers|following))?$/);
    if (!match || reservedPaths.has(match[1].toLowerCase())) return null;
    return match[1];
  }

  // Count only requests that actually load a followers/following page. Instagram fires many
  // unrelated /graphql and /api/v1 calls (feed, presence, logging), and counting those
  // pushed the safety meter to "critical" within seconds of starting a capture.
  function looksLikeListApi(url) {
    if (/\/friendships\/[^/?#]+\/(followers|following)\b/i.test(url)) return true;
    if (!/\/graphql/i.test(url)) return false;
    let decoded = url;
    try { decoded = decodeURIComponent(url); } catch { /* keep raw url */ }
    return /edge_followed_by|edge_follow\b|"(followers|following)"/i.test(decoded);
  }

  function queueActivity(event) {
    pendingEvents.push(event);
    if (flushTimer) return;
    flushTimer = setTimeout(flushActivity, 1000);
  }

  async function flushActivity() {
    clearTimeout(flushTimer);
    flushTimer = null;
    const events = pendingEvents;
    pendingEvents = [];
    if (!events.length) return;
    try {
      latestRisk = await InstaStore.recordEvents(events);
      if (session && latestRisk.blocked) enterCooldown("volume");
      renderPanel();
    } catch {
      // Storage can fail if the extension was reloaded.
    }
  }

  function isProfileLink(link) {
    try {
      const parts = normalizePath(new URL(link.href, location.origin).pathname).split("/").filter(Boolean);
      return parts.length === 1 && usernamePattern.test(parts[0]) && !reservedPaths.has(parts[0].toLowerCase());
    } catch {
      return false;
    }
  }

  // Instagram keeps several (often hidden) role="dialog" nodes in the page. Use the one that
  // actually holds the followers/following list: the dialog with the most profile links.
  function findListDialog() {
    let best = null;
    let bestCount = 0;
    for (const dialog of document.querySelectorAll('[role="dialog"]')) {
      if (panel?.contains(dialog)) continue;
      const count = [...dialog.querySelectorAll("a[href]")].filter(isProfileLink).length;
      if (count > bestCount) {
        best = dialog;
        bestCount = count;
      }
    }
    return best;
  }

  // Only read the list being captured. Without this, opening the other list or a post's
  // comments mid-capture would mix those accounts into the snapshot.
  function onCapturedList() {
    const [owner, section] = normalizePath(location.pathname).split("/").filter(Boolean);
    return owner?.toLowerCase() === session.profileUsername.toLowerCase() && (!section || section === session.type);
  }

  // Instagram appends recommendations below short lists; those people are not in the list.
  // shortcut: English heading only, add translations if other languages report extra accounts
  function findSuggestions(root) {
    return [...root.querySelectorAll("span, h4, div")].find((el) => !el.childElementCount && /^suggest(ed|ions) for you$/i.test(text(el)));
  }

  function collectVisiblePeople() {
    const root = onCapturedList() && findListDialog();
    if (!root) return;
    const fresh = [...root.querySelectorAll("a[href]")].filter((link) => session.seen.get(link) !== link.href && isProfileLink(link));
    if (!fresh.length) return;
    const suggestions = findSuggestions(root);
    for (const link of fresh) {
      if (suggestions && suggestions.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING) {
        session.sawSuggestions = true;
        session.seen.set(link, link.href);
        continue;
      }
      const username = normalizePath(new URL(link.href, location.origin).pathname).slice(1);
      let row = link;
      for (let depth = 0; depth < 7 && row.parentElement && row !== root; depth += 1) {
        row = row.parentElement;
        if (row.querySelector("img") && row.querySelectorAll("a[href]").length <= 3) break;
      }
      const images = [...row.querySelectorAll("img")];
      const image = link.querySelector("img")
        || images.find((candidate) => (candidate.alt || "").toLowerCase().includes(username.toLowerCase()))
        || images[0];
      const displayName = [...row.querySelectorAll("span, div")]
        .filter((el) => !el.childElementCount && !el.closest("button, [role='button']"))
        .map(text)
        .find((label) => label.length < 80 && /[^\s·•]/.test(label) && label !== username && !/^(verified|follow|following|requested|remove|message)$/i.test(label)) || "";
      const avatar = image?.currentSrc || image?.src || "";
      const key = username.toLowerCase();
      const existing = session.people.get(key);
      session.people.set(key, {
        username,
        displayName: displayName || existing?.displayName || "",
        avatar: avatar || existing?.avatar || ""
      });
      if (avatar) session.seen.set(link, link.href);
    }
  }

  // The exact follower/following count from the profile header, or 0 when it is abbreviated.
  function readExpectedCount() {
    const link = findListLink(session.type, session.profileUsername);
    for (const node of link ? [link, ...link.querySelectorAll("span")] : []) {
      for (const label of [node.getAttribute("title"), text(node)]) {
        if (/^(\d+|\d{1,3}([.,\s]\d{3})+)$/.test(label || "")) return Number(label.replace(/\D/g, ""));
      }
    }
    return 0;
  }

  const isPartial = () => !session.reachedEnd && !(session.expected && session.people.size >= session.expected);

  function progressLabel() {
    const size = session.people.size.toLocaleString();
    return session.expected ? `${size} of ${session.expected.toLocaleString()}` : size;
  }

  function countdown(until) {
    const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    return seconds < 3600 ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}` : InstaStore.formatWait(seconds * 1000);
  }

  function statusText() {
    if (session.message) return session.message;
    if (session.cooldown) {
      const wait = countdown(latestRisk.cooldownUntil);
      if (session.cooldown === "checkpoint") return `Instagram wants a security check. Wait ${wait}`;
      if (session.cooldown === "throttle") return `Instagram asked you to slow down. Wait ${wait}`;
      const reason = session.cooldown === "rate" ? "Instagram is limiting this list" : "Too many list loads";
      return session.autoScroll ? `${reason}. Resumes in ${wait}` : `${reason}. Wait ${wait}`;
    }
    if (session.paused) return "Paused";
    if (!onCapturedList()) return `Reopen @${session.profileUsername}’s ${session.type} list to continue`;
    if (session.autoScroll) return session.autoStatus || "Auto-scrolling";
    return session.people.size ? "Scroll the list, or press Auto-scroll" : `Open the ${session.type} list to begin`;
  }

  function renderPanel() {
    if (!session || !panel) return;
    const put = (selector, value) => {
      const node = panel.querySelector(selector);
      if (node.textContent !== value) node.textContent = value;
    };
    put("[data-count]", session.people.size.toLocaleString());
    put("[data-total]", session.expected ? `of ${session.expected.toLocaleString()} accounts` : "accounts");
    put("[data-status]", statusText());
    put("[data-pace]", latestRisk.label);
    const progress = panel.querySelector("[data-progress]");
    progress.hidden = !session.expected;
    progress.max = session.expected || 1;
    progress.value = session.people.size;
    panel.dataset.level = session.cooldown ? "critical" : latestRisk.level;
    panel.querySelector("[data-export]").hidden = !session.cooldown && session.expected < 2000;
    const auto = panel.querySelector("[data-auto]");
    put("[data-auto]", session.autoScroll ? "Stop auto-scroll" : "Auto-scroll");
    auto.setAttribute("aria-pressed", String(session.autoScroll));
    auto.disabled = Boolean(session.cooldown) && !session.autoScroll;
    put("[data-pause]", session.paused ? "Resume" : "Pause");
    panel.querySelector("[data-finish]").disabled = session.saving || !session.people.size;
  }

  function refreshPanel() {
    if (!session || !panel) return;
    // Rows already on screen cost no request, so keep reading them during a cool-down.
    if (!session.paused && !session.saving) collectVisiblePeople();
    session.expected ||= readExpectedCount();
    if (session.cooldown && Date.now() >= latestRisk.cooldownUntil) leaveCooldown();
    renderPanel();
  }

  function queueRefresh() {
    if (refreshQueued) return;
    refreshQueued = true;
    setTimeout(() => {
      refreshQueued = false;
      refreshPanel();
    }, 180);
  }

  function cleanupCapture() {
    panel?.remove();
    observer?.disconnect();
    clearInterval(scanTimer);
    clearTimeout(autoScrollTimer);
    session = null;
    panel = null;
    observer = null;
    scanTimer = null;
    autoScrollTimer = null;
  }

  function snapshotPayload() {
    return {
      type: "CAPTURE_COMPLETE",
      listType: session.type,
      profileUsername: session.profileUsername,
      partial: isPartial(),
      items: [...session.people.values()]
    };
  }

  // Keeps the panel and everything collected until the snapshot is confirmed as stored.
  async function finishCapture() {
    if (!session || session.saving) return false;
    refreshPanel();
    if (!session.people.size) return false;
    const saved = session;
    const partial = isPartial();
    stopAutoScroll();
    session.saving = true;
    session.message = "Saving";
    renderPanel();
    let error = "";
    try {
      const result = await chrome.runtime.sendMessage(snapshotPayload());
      if (!result?.ok) error = `Not saved: ${result?.error || "no reply from the extension"}`;
    } catch {
      error = contextAlive() ? "Not saved. Try Save again" : "Insta Senses was updated. Refresh this page and capture again";
    }
    if (session !== saved) return !error;
    if (error) {
      session.saving = false;
      session.message = error;
      renderPanel();
      return false;
    }
    queueActivity({ kind: "capture", type: session.type, count: session.people.size });
    session.message = partial ? `Saved ${progressLabel()} as a partial list` : `Saved ${progressLabel()}`;
    renderPanel();
    setTimeout(() => { if (session === saved) cleanupCapture(); }, 2500);
    return true;
  }

  function cancelCapture() {
    if (session?.people.size > 50 && !session.saving && !window.confirm(`Discard the ${session.people.size.toLocaleString()} accounts collected so far?`)) return;
    cleanupCapture();
  }

  function pathsMatch(left, right) {
    return normalizePath(left).toLowerCase() === normalizePath(right).toLowerCase();
  }

  function findListLink(type, profileUsername) {
    const wantedPath = `/${profileUsername}/${type}`;
    return [...document.querySelectorAll("a[href]")].find((candidate) => {
      try { return pathsMatch(new URL(candidate.href, location.origin).pathname, wantedPath); } catch { return false; }
    });
  }

  function openInstagramList(type, profileUsername) {
    if (pathsMatch(location.pathname, `/${profileUsername}/${type}`) && findListDialog()) return;
    findListLink(type, profileUsername)?.click();
  }

  // ---- Auto-scroll -------------------------------------------------------
  // Scrolls Instagram's list dialog for the user, paced by InstaStore.nextSlotAt so list loads
  // stay a little under InstaStore.REQUEST_LIMITS.
  const AUTO_SCROLL_STALL_LIMIT = 8;

  function findListScroller() {
    const dialog = findListDialog();
    if (!dialog) return null;
    // The list's scroll box is a scrollable element inside the dialog that contains the rows.
    const candidates = [dialog, ...dialog.querySelectorAll("div, ul, section")].filter((el) => {
      if (el.scrollHeight <= el.clientHeight + 20 || el.clientHeight < 100) return false;
      const overflowY = getComputedStyle(el).overflowY;
      return overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay";
    });
    const withRows = candidates.filter((el) => [...el.querySelectorAll("a[href]")].some(isProfileLink));
    return (withRows.length ? withRows : candidates)
      .sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight))[0] || null;
  }

  function stopAutoScroll(message) {
    if (!session) return;
    session.autoScroll = false;
    session.message = message || "";
    clearTimeout(autoScrollTimer);
    renderPanel();
  }

  function scheduleAutoScroll(ms) {
    clearTimeout(autoScrollTimer);
    autoScrollTimer = setTimeout(runAutoScroll, ms);
  }

  // Nothing new loaded for a while: either the list ended or Instagram stopped answering.
  function finishAutoScroll() {
    if (session.expected && session.people.size < session.expected * 0.9 && !session.sawSuggestions) {
      stopAutoScroll(`Instagram stopped loading at ${progressLabel()}. Wait a few minutes, then press Auto-scroll to continue from here`);
      return;
    }
    session.reachedEnd = true;
    finishCapture();
  }

  function runAutoScroll() {
    if (!session?.autoScroll || session.paused || session.cooldown) return;
    refreshPanel();
    if (document.hidden) {
      // Instagram loads nothing in a background tab, which would look like the end of the list.
      session.autoStatus = "Waiting for this tab to be visible";
      scheduleAutoScroll(1500);
      return;
    }
    const scroller = onCapturedList() ? findListScroller() : null;
    if (!scroller) {
      // A list short enough to fit without scrolling is complete once it stops changing.
      if (onCapturedList() && findListDialog() && session.people.size) {
        session.stalled += 1;
        if (session.stalled >= AUTO_SCROLL_STALL_LIMIT) { finishAutoScroll(); return; }
      }
      session.autoStatus = "Waiting for the list";
      scheduleAutoScroll(1500);
      return;
    }
    const now = Date.now();
    session.scrollTimes = session.scrollTimes.filter((t) => now - t < 60 * 60 * 1000);
    const wait = Math.max(InstaStore.nextSlotAt(session.scrollTimes, now), latestRisk.nextSlotAt) - now;
    if (wait > 0) {
      session.autoStatus = `Keeping a safe pace. Next load in ${countdown(now + wait)}`;
      renderPanel();
      scheduleAutoScroll(Math.min(wait, 1000));
      return;
    }

    const beforeCount = session.people.size;
    const beforeHeight = scroller.scrollHeight;
    // Already at the bottom, scrolling there again does nothing; step back so the list notices.
    if (session.stalled) scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight - 400;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    session.scrollTimes.push(now);
    queueActivity({ kind: "scroll" });
    session.autoStatus = "Auto-scrolling";
    renderPanel();

    clearTimeout(autoScrollTimer);
    autoScrollTimer = setTimeout(() => {
      if (!session?.autoScroll || session.paused || session.cooldown) return;
      refreshPanel();
      const grew = session.people.size > beforeCount || (findListScroller()?.scrollHeight || 0) > beforeHeight;
      if (grew) {
        session.stalled = 0;
      } else {
        session.stalled += 1;
        // A scroll that loaded nothing did not cost a list request.
        session.scrollTimes.pop();
      }
      if (session.people.size && (session.sawSuggestions || session.stalled >= AUTO_SCROLL_STALL_LIMIT)) finishAutoScroll();
      else runAutoScroll();
    }, latestRisk.delayMs + Math.floor(Math.random() * latestRisk.jitterMs));
  }

  function toggleAutoScroll() {
    if (!session || session.saving) return;
    if (session.autoScroll) {
      stopAutoScroll();
      return;
    }
    if (session.cooldown) return;
    session.autoScroll = true;
    session.paused = false;
    session.message = "";
    session.autoStatus = "";
    session.stalled = 0;
    renderPanel();
    scheduleAutoScroll(300);
  }

  // Pauses in place. The list stays open and keeps its position, so continuing afterwards
  // does not load the first pages again.
  function enterCooldown(kind) {
    if (!session || session.saving) return;
    if (!session.cooldown || kind !== "volume") session.cooldown = kind;
    session.message = "";
    // Instagram warned the person directly, so continuing has to be their choice.
    if (kind === "throttle" || kind === "checkpoint") stopAutoScroll();
    clearTimeout(autoScrollTimer);
    renderPanel();
  }

  async function leaveCooldown() {
    const waiting = session;
    try { latestRisk = await InstaStore.getRisk(); } catch { return; }
    if (session !== waiting || !session.cooldown || latestRisk.blocked) return;
    session.cooldown = "";
    session.stalled = 0;
    renderPanel();
    if (session.autoScroll) scheduleAutoScroll(300);
  }

  function togglePause() {
    if (!session || session.saving) return;
    session.paused = !session.paused;
    session.message = "";
    renderPanel();
    if (!session.paused && session.autoScroll) scheduleAutoScroll(300);
  }

  function buildPanel() {
    panel = document.createElement("aside");
    panel.className = "is-capture-panel";
    panel.setAttribute("aria-label", "Insta Senses capture");
    panel.innerHTML = `
      <div class="is-head"><strong data-title></strong><button class="is-quiet" data-cancel>Cancel</button></div>
      <div class="is-count"><b data-count>0</b><span data-total>accounts</span></div>
      <progress data-progress aria-label="Accounts collected" hidden></progress>
      <p class="is-status" data-status role="status"></p>
      <div class="is-actions"><button class="is-primary" data-auto aria-pressed="false">Auto-scroll</button><button data-pause>Pause</button><button data-finish>Save</button></div>
      <p class="is-pace"><i aria-hidden="true"></i><span>Request pace: <b data-pace></b></span><button class="is-quiet" data-export hidden>Import Instagram’s export instead</button></p>`;
    panel.querySelector("[data-title]").textContent = `@${session.profileUsername} ${session.type}`;
    document.body.appendChild(panel);
    panel.querySelector("[data-finish]").addEventListener("click", finishCapture);
    panel.querySelector("[data-cancel]").addEventListener("click", cancelCapture);
    panel.querySelector("[data-pause]").addEventListener("click", togglePause);
    panel.querySelector("[data-auto]").addEventListener("click", toggleAutoScroll);
    panel.querySelector("[data-export]").addEventListener("click", () => {
      chrome.runtime?.sendMessage({ type: "OPEN_DASHBOARD", view: "history" });
    });
  }

  async function startCapture(type, profileUsername) {
    if (session?.people.size && !session.saving && !(await finishCapture())) throw new Error("Save or cancel the capture that is already open");
    cleanupCapture();
    session = {
      type, profileUsername, people: new Map(), seen: new WeakMap(), expected: 0, message: "",
      paused: false, cooldown: "", saving: false, reachedEnd: false, sawSuggestions: false,
      autoScroll: false, autoStatus: "", stalled: 0, scrollTimes: []
    };
    buildPanel();
    observer = new MutationObserver((mutations) => {
      if (mutations.some((mutation) => !panel?.contains(mutation.target))) queueRefresh();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    scanTimer = setInterval(refreshPanel, 800);
    // Read the count before opening the list; the dialog can cover or replace the header.
    session.expected = readExpectedCount();
    openInstagramList(type, profileUsername);
    refreshPanel();
  }

  function raiseSignal(type) {
    latestRisk = { ...latestRisk, blocked: true, cooldownUntil: Math.max(latestRisk.cooldownUntil, Date.now() + InstaStore.COOLDOWNS[type]) };
    enterCooldown(type);
    pendingEvents.push({ kind: "signal", type });
    flushActivity();
  }

  function inspectInstagramSignals() {
    // Instagram's warnings are short. Longer dialogs are lists and posts, whose names, captions
    // and comments can contain the same words and would lock capture for hours.
    const surfaces = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="alert"]')]
      .filter((node) => !panel?.contains(node));
    if (/^\/(challenge|accounts\/suspended)\b/i.test(location.pathname)) surfaces.push(document.querySelector("main"));
    // Instagram's bare "Please wait a few minutes" error page has no dialog at all.
    if (!panel) surfaces.push(document.body);
    const visible = surfaces.map(text).filter((value) => value.length < 400).join(" ");
    const warning = checkpointPattern.test(visible) ? "checkpoint" : throttlePattern.test(visible) ? "throttle" : null;
    if (warning && warning !== activeWarning) raiseSignal(warning);
    activeWarning = warning;
  }

  function watchForConfirmedUnfollow() {
    chrome.storage.local.get(["pendingUnfollow"], ({ pendingUnfollow }) => {
      if (!pendingUnfollow || Date.now() - pendingUnfollow.createdAt > 15 * 60 * 1000) {
        if (pendingUnfollow) chrome.storage.local.remove("pendingUnfollow");
        return;
      }
      const onProfile = () => location.pathname.split("/").filter(Boolean)[0]?.toLowerCase() === pendingUnfollow.username.toLowerCase();
      if (!onProfile()) return;

      let sawFollowing = false;
      let checks = 0;
      const checkState = () => {
        checks += 1;
        // Instagram changes pages without reloading; another profile's Follow button is not a confirmation.
        if (!onProfile()) { clearInterval(watcher); return; }
        const profileHeader = document.querySelector("main header, [role='main'] header");
        const buttonLabels = [...(profileHeader?.querySelectorAll("button, [role='button']") || [])]
          .map((button) => text(button).replace(/\s+/g, " "))
          .filter((label) => label.length < 40);
        if (buttonLabels.some((label) => /^(following|requested)\b/i.test(label))) sawFollowing = true;
        if (sawFollowing && buttonLabels.some((label) => /^follow( back)?$/i.test(label))) {
          clearInterval(watcher);
          try {
            chrome.runtime.sendMessage({ type: "UNFOLLOW_CONFIRMED", username: pendingUnfollow.username });
          } catch {
            chrome.storage.local.remove("pendingUnfollow");
          }
          return;
        }
        if (checks >= 900) clearInterval(watcher);
      };
      const watcher = setInterval(checkState, 1000);
      checkState();
    });
  }

  function startRequestWatch() {
    try {
      const recentUrls = new Map();
      const performanceObserver = new PerformanceObserver((list) => {
        const now = Date.now();
        for (const [url, seenAt] of recentUrls) if (now - seenAt > 30000) recentUrls.delete(url);
        for (const entry of list.getEntries()) {
          if (!looksLikeListApi(entry.name)) continue;
          // Buffered entries can be old, so record when the request happened, not when it was read.
          const t = performance.timeOrigin + entry.startTime;
          if (entry.responseStatus === 429 && now - t < 60000 && now - lastRateSignal > 60000) {
            lastRateSignal = now;
            raiseSignal("rate");
          }
          // The same page of a list fetched twice (retry/prefetch) is one load, not two.
          if (recentUrls.has(entry.name)) continue;
          recentUrls.set(entry.name, now);
          queueActivity({ kind: "request", t });
        }
      });
      performanceObserver.observe({ type: "resource", buffered: true });
    } catch {
      // PerformanceObserver is unavailable in some edge cases.
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "PING_INSTAGRAM") {
      sendResponse({ ok: true, profileUsername: detectProfile() });
      return;
    }
    if (message?.type === "START_CAPTURE") {
      (async () => {
        latestRisk = await InstaStore.getRisk();
        if (latestRisk.blocked) throw new Error(latestRisk.advice);
        await startCapture(message.listType, message.profileUsername);
      })().then(() => sendResponse({ ok: true }), (error) => sendResponse({ ok: false, error: error.message }));
      return true;
    }
  });

  // Refreshing or leaving the page would otherwise throw away everything collected.
  window.addEventListener("pagehide", () => {
    if (!session?.people.size || session.saving) return;
    try { chrome.runtime.sendMessage(snapshotPayload()); } catch { /* extension was reloaded */ }
    cleanupCapture();
  });

  startRequestWatch();
  inspectInstagramSignals();
  setInterval(inspectInstagramSignals, 4000);
  watchForConfirmedUnfollow();
  InstaStore.getRisk().then((risk) => { latestRisk = risk; }).catch(() => {});

})();
