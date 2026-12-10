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
  let signalTimer = null;
  let refreshQueued = false;
  let pendingEvents = [];
  let flushTimer = null;
  let activeWarning = null;
  let latestRisk = { score: 0, level: "low", label: "Low", advice: "Measuring request volume…", blocked: false, waitMs: 0, delayMs: 2600, jitterMs: 1400 };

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
    flushTimer = null;
    const events = pendingEvents;
    pendingEvents = [];
    if (!events.length || typeof InstaStore === "undefined") return;
    try {
      latestRisk = await InstaStore.recordEvents(events);
      renderRiskMeter();
      if (session && latestRisk.blocked) enterCooldown(latestRisk.advice);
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

  function extractVisiblePeople() {
    const root = findListDialog();
    if (!root) return [];
    const found = new Map();
    root.querySelectorAll("a[href]").forEach((link) => {
      let path;
      try { path = new URL(link.href, location.origin).pathname; } catch { return; }
      const parts = normalizePath(path).split("/").filter(Boolean);
      if (parts.length !== 1) return;
      const username = parts[0];
      if (!usernamePattern.test(username || "")) return;
      if (reservedPaths.has(username.toLowerCase())) return;

      let row = link;
      for (let depth = 0; depth < 7 && row?.parentElement && row !== root; depth += 1) {
        row = row.parentElement;
        if (row.querySelector("img") && row.querySelectorAll("a[href]").length <= 3) break;
      }
      const images = [...(row?.querySelectorAll("img") || [])];
      const image = link.querySelector("img")
        || images.find((candidate) => (candidate.alt || "").toLowerCase().includes(username.toLowerCase()))
        || images[0];
      const labels = [...(row?.querySelectorAll("span, div") || [])]
        .map(text)
        .filter((label) => label && label !== username && label.length < 80 && !/^(follow|following|requested|remove|message)$/i.test(label));
      const displayName = labels.sort((a, b) => a.length - b.length)[0] || "";
      found.set(username.toLowerCase(), {
        username,
        displayName,
        avatar: image?.currentSrc || image?.src || image?.getAttribute("src") || ""
      });
    });
    return [...found.values()];
  }

  function renderRiskMeter() {
    if (!panel) return;
    const meter = panel.querySelector("[data-risk]");
    if (!meter) return;
    const score = latestRisk.score || 0;
    meter.dataset.level = latestRisk.level || "low";
    const scoreNode = panel.querySelector("[data-risk-score]");
    const fill = panel.querySelector("[data-risk-fill]");
    const note = panel.querySelector("[data-risk-note]");
    if (scoreNode) scoreNode.textContent = `${score}% ${latestRisk.label || ""}`.trim();
    if (fill) fill.style.width = `${score}%`;
    if (note) {
      note.textContent = latestRisk.blocked
        ? latestRisk.advice
        : latestRisk.level === "high"
          ? `Safer pace · ${latestRisk.last60 || 0} list requests / min`
          : latestRisk.advice;
    }
  }

  function refreshPanel() {
    if (!session || !panel) return;
    if (!session.paused && !session.cooldown) {
      extractVisiblePeople().forEach((person) => {
        const key = person.username.toLowerCase();
        const existing = session.people.get(key) || {};
        session.people.set(key, {
          ...existing,
          ...person,
          displayName: person.displayName || existing.displayName || "",
          avatar: person.avatar || existing.avatar || ""
        });
      });
    }
    const count = String(session.people.size);
    const countNode = panel.querySelector("[data-count]");
    if (countNode && countNode.textContent !== count) countNode.textContent = count;
    const status = panel.querySelector("[data-status]");
    if (!status) return;
    const nextStatus = session.cooldown
      ? `Cool-down · safety risk ${latestRisk.score}%`
      : session.paused
        ? `Paused · ${session.people.size} collected`
        : session.autoScroll
          ? session.autoStatus || "Auto-scrolling…"
          : session.people.size
            ? "Scroll manually or press Auto-scroll, then save"
            : "Waiting for Instagram’s list…";
    if (status.textContent !== nextStatus) status.textContent = nextStatus;
    renderRiskMeter();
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

  function sendSnapshot(payload) {
    if (!payload?.items?.length) return;
    queueActivity({ kind: "capture", type: payload.listType, count: payload.items.length });
    flushActivity();
    try {
      chrome.runtime.sendMessage(payload);
    } catch {
      // Extension was reloaded while the Instagram tab stayed open.
    }
  }

  function takeSnapshotPayload() {
    if (!session) return null;
    refreshPanel();
    return {
      type: "CAPTURE_COMPLETE",
      listType: session.type,
      profileUsername: session.profileUsername,
      items: [...session.people.values()]
    };
  }

  function finishCapture() {
    const payload = takeSnapshotPayload();
    cleanupCapture();
    sendSnapshot(payload);
  }

  function cancelCapture() {
    cleanupCapture();
  }

  function pathsMatch(left, right) {
    return normalizePath(left).toLowerCase() === normalizePath(right).toLowerCase();
  }

  function openInstagramList(type, profileUsername) {
    const wantedPath = `/${profileUsername}/${type}`;
    if (pathsMatch(location.pathname, wantedPath) && findListDialog()) return true;
    const link = [...document.querySelectorAll("a[href]")].find((candidate) => {
      try { return pathsMatch(new URL(candidate.href, location.origin).pathname, wantedPath); } catch { return false; }
    });
    if (!link) return false;
    link.click();
    return true;
  }

  // ---- Auto-scroll -------------------------------------------------------
  // Scrolls Instagram's list dialog for the user, paced so the number of list loads
  // stays a little under InstaStore.REQUEST_LIMITS. That keeps it from ever tripping
  // the volume cool-down, at the cost of being slow on very large lists.
  const AUTO_SCROLL_HEADROOM = 2;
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

  // Returns how long to wait before the next scroll is within the request budget (0 = go now).
  function autoScrollBudgetWait() {
    const limits = (typeof InstaStore !== "undefined" && InstaStore.REQUEST_LIMITS) || { perMinute: 8, perTenMinutes: 25, perHour: 80 };
    const now = Date.now();
    session.scrollTimes = session.scrollTimes.filter((t) => now - t < 60 * 60 * 1000);
    const windows = [
      [60 * 1000, limits.perMinute, latestRisk.last60 || 0],
      [10 * 60 * 1000, limits.perTenMinutes, latestRisk.last10m || 0],
      [60 * 60 * 1000, limits.perHour, latestRisk.lastHour || 0]
    ];
    let wait = 0;
    for (const [ms, limit, observed] of windows) {
      const cap = limit - AUTO_SCROLL_HEADROOM;
      const own = session.scrollTimes.filter((t) => now - t < ms);
      if (Math.max(own.length, observed) < cap) continue;
      // Wait until our oldest scroll in this window ages out (or re-check shortly if the
      // pressure came from requests we did not make).
      const until = own.length >= cap ? own[own.length - cap] + ms - now : 15000;
      wait = Math.max(wait, until + 500);
    }
    return wait;
  }

  function setAutoStatus(message) {
    if (!session) return;
    session.autoStatus = message;
    const status = panel?.querySelector("[data-status]");
    if (status && status.textContent !== message && !session.paused && !session.cooldown) status.textContent = message;
  }

  function updateAutoButton() {
    const button = panel?.querySelector("[data-auto]");
    if (!button || !session) return;
    button.textContent = session.autoScroll ? "Stop auto" : "Auto-scroll";
    button.disabled = session.cooldown;
    button.setAttribute("aria-pressed", String(Boolean(session.autoScroll)));
  }

  function stopAutoScroll(message) {
    if (!session) return;
    session.autoScroll = false;
    clearTimeout(autoScrollTimer);
    autoScrollTimer = null;
    updateAutoButton();
    const status = panel?.querySelector("[data-status]");
    if (status && message) status.textContent = message;
  }

  function scheduleAutoScroll(ms) {
    clearTimeout(autoScrollTimer);
    autoScrollTimer = setTimeout(runAutoScroll, ms);
  }

  function runAutoScroll() {
    autoScrollTimer = null;
    if (!session?.autoScroll || session.paused || session.cooldown) return;
    if (latestRisk.blocked) {
      enterCooldown(latestRisk.advice);
      return;
    }
    refreshPanel();
    const scroller = findListScroller();
    if (!scroller) {
      setAutoStatus(`Open the ${session.type} list to start auto-scroll…`);
      scheduleAutoScroll(1500);
      return;
    }
    const budgetWait = autoScrollBudgetWait();
    if (budgetWait > 0) {
      setAutoStatus(`Pacing for safety · ${session.people.size} collected · next in ${Math.ceil(budgetWait / 1000)}s`);
      scheduleAutoScroll(Math.min(budgetWait, 5000));
      return;
    }

    const beforeCount = session.people.size;
    const beforeHeight = scroller.scrollHeight;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    session.scrollTimes.push(Date.now());
    queueActivity({ kind: "scroll" });
    setAutoStatus(`Auto-scrolling · ${beforeCount} collected`);

    const delay = (latestRisk.delayMs || 2600) + Math.floor(Math.random() * (latestRisk.jitterMs || 1400));
    autoScrollTimer = setTimeout(() => {
      autoScrollTimer = null;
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
      if (session.people.size > 0 && session.stalled >= AUTO_SCROLL_STALL_LIMIT) {
        stopAutoScroll(`Reached the end · ${session.people.size} collected · saving…`);
        setTimeout(finishCapture, 800);
        return;
      }
      runAutoScroll();
    }, delay);
  }

  function toggleAutoScroll() {
    if (!session || session.cooldown) return;
    if (session.autoScroll) {
      stopAutoScroll(`Auto-scroll stopped · ${session.people.size} collected`);
      return;
    }
    session.autoScroll = true;
    session.stalled = 0;
    if (session.paused) togglePause();
    updateAutoButton();
    setAutoStatus("Starting auto-scroll…");
    scheduleAutoScroll(300);
  }

  function enterCooldown(reason) {
    if (!session) return;
    session.paused = true;
    session.cooldown = true;
    stopAutoScroll();
    const button = panel?.querySelector("[data-pause]");
    if (button) {
      button.textContent = "Cool-down";
      button.disabled = true;
    }
    const status = panel?.querySelector("[data-status]");
    if (status) status.textContent = reason || `Cool-down · safety risk ${latestRisk.score}%`;
    renderRiskMeter();
  }

  function togglePause() {
    if (!session || session.cooldown) return;
    session.paused = !session.paused;
    const button = panel.querySelector("[data-pause]");
    button.textContent = session.paused ? "Resume" : "Pause";
    panel.querySelector("[data-status]").textContent = session.paused
      ? `Paused · ${session.people.size} collected`
      : session.autoScroll
        ? "Resuming auto-scroll…"
        : "Scroll manually or press Auto-scroll, then save";
    if (!session.paused && session.autoScroll) scheduleAutoScroll(300);
  }

  function buildPanel(title, statusText) {
    panel = document.createElement("aside");
    panel.className = "is-capture-panel";
    panel.setAttribute("aria-label", "Insta Senses capture");
    panel.innerHTML = `
      <div class="is-capture-main">
        <div class="is-capture-mark">IS</div>
        <div class="is-capture-copy"><strong>${title}</strong><span><b data-count>0</b> unique accounts seen</span><small data-status aria-live="polite">${statusText}</small></div>
        <div class="is-capture-actions"><button class="is-auto" data-auto aria-pressed="false">Auto-scroll</button><button class="is-pause" data-pause>Pause</button><button class="is-cancel" data-cancel>Cancel</button><button data-finish>Save</button></div>
      </div>
      <div class="is-risk" data-risk data-level="low">
        <div class="is-risk-top"><span>Account-safety risk</span><b data-risk-score>0% Low</b></div>
        <div class="is-risk-bar"><i data-risk-fill></i></div>
        <small data-risk-note>Watching Instagram list requests from this tab…</small>
      </div>`;
    document.body.appendChild(panel);
    panel.querySelector("[data-finish]").addEventListener("click", finishCapture);
    panel.querySelector("[data-cancel]").addEventListener("click", cancelCapture);
    panel.querySelector("[data-pause]").addEventListener("click", togglePause);
    panel.querySelector("[data-auto]").addEventListener("click", toggleAutoScroll);
  }

  async function startCapture(type, profileUsername, shouldOpenList = false) {
    if (session) {
      const payload = takeSnapshotPayload();
      cleanupCapture();
      sendSnapshot(payload);
    }
    if (typeof InstaStore !== "undefined") {
      try { latestRisk = await InstaStore.getRisk(); } catch { /* keep last risk */ }
    }
    session = { type, profileUsername, people: new Map(), paused: false, cooldown: false, autoScroll: false, autoStatus: "", stalled: 0, scrollTimes: [] };
    buildPanel(`Capturing ${type}`, latestRisk.blocked ? "Scan paused for account safety" : "Opening Instagram’s list…");
    if (latestRisk.blocked) {
      enterCooldown(latestRisk.advice);
    }
    observer = new MutationObserver((mutations) => {
      if (mutations.some((mutation) => !panel?.contains(mutation.target))) queueRefresh();
    });
    observer.observe(document.body, { childList: true, subtree: true });
    scanTimer = setInterval(refreshPanel, 800);
    if (!latestRisk.blocked && shouldOpenList && !openInstagramList(type, profileUsername)) {
      panel.querySelector("[data-status]").textContent = `Click ${type} on the profile, then scroll`;
    }
    refreshPanel();
  }

  function inspectInstagramSignals() {
    // Only read Instagram's own warning surfaces. Scanning all of <main> matched post
    // captions/comments (e.g. "try again later") and wrongly locked capture for hours.
    const onCheckpointPage = /^\/(challenge|accounts\/suspended)\b/i.test(location.pathname);
    const surfaces = [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [role="alert"]')]
      .filter((node) => !panel?.contains(node))
      .map((node) => text(node).slice(0, 1500));
    if (onCheckpointPage) surfaces.push(text(document.querySelector("main")));
    const visible = `${document.title} ${surfaces.join(" ")}`.slice(0, 6000);
    if (checkpointPattern.test(visible)) {
      latestRisk = { ...latestRisk, score: Math.max(latestRisk.score, 92), level: "critical", label: "Critical", blocked: true, advice: "Instagram asked for a security check. Stop scanning and wait before loading more lists." };
      if (activeWarning !== "checkpoint") queueActivity({ kind: "signal", type: "checkpoint" });
      activeWarning = "checkpoint";
      if (session) enterCooldown(latestRisk.advice);
      return;
    }
    if (throttlePattern.test(visible)) {
      latestRisk = { ...latestRisk, score: Math.max(latestRisk.score, 80), level: "critical", label: "Critical", blocked: true, advice: "Instagram is throttling this account. Cool down before any more list requests." };
      if (activeWarning !== "throttle") queueActivity({ kind: "signal", type: "throttle" });
      activeWarning = "throttle";
      if (session) enterCooldown(latestRisk.advice);
      return;
    }
    activeWarning = null;
  }

  function watchForConfirmedUnfollow() {
    chrome.storage.local.get(["pendingUnfollow"], ({ pendingUnfollow }) => {
      if (!pendingUnfollow || Date.now() - pendingUnfollow.createdAt > 15 * 60 * 1000) {
        if (pendingUnfollow) chrome.storage.local.remove("pendingUnfollow");
        return;
      }
      const pageUsername = location.pathname.split("/").filter(Boolean)[0]?.toLowerCase();
      if (pageUsername !== pendingUnfollow.username.toLowerCase()) return;

      let sawFollowing = false;
      let checks = 0;
      const checkState = () => {
        checks += 1;
        const profileHeader = document.querySelector("main header, [role='main'] header");
        const buttonLabels = [...(profileHeader?.querySelectorAll("button, [role='button']") || [])]
          .map((button) => text(button).replace(/\s+/g, " "))
          .filter((label) => label.length < 40);
        if (buttonLabels.some((label) => /^(following|requested)\b/i.test(label))) sawFollowing = true;
        if (sawFollowing && buttonLabels.some((label) => /^follow$/i.test(label))) {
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
          // The same page of a list fetched twice (retry/prefetch) is one load, not two.
          if (recentUrls.has(entry.name)) continue;
          recentUrls.set(entry.name, now);
          queueActivity({ kind: "request", source: "network" });
        }
      });
      performanceObserver.observe({ type: "resource", buffered: true });
    } catch {
      // PerformanceObserver is unavailable in some edge cases.
    }
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message?.type === "PING_INSTAGRAM") {
      const reply = () => sendResponse({ ok: true, profileUsername: detectProfile(), risk: latestRisk });
      if (typeof InstaStore === "undefined") {
        reply();
        return;
      }
      InstaStore.getRisk().then((risk) => {
        latestRisk = risk;
        sendResponse({ ok: true, profileUsername: detectProfile(), risk });
      }).catch(reply);
      return true;
    }
    if (message?.type === "START_CAPTURE") {
      const profileUsername = message.profileUsername || detectProfile();
      if (!profileUsername) {
        sendResponse({ ok: false, error: "Open an Instagram profile first" });
        return;
      }
      const begin = async () => {
        if (typeof InstaStore !== "undefined") {
          try { latestRisk = await InstaStore.getRisk(); } catch { /* continue */ }
        }
        if (latestRisk.blocked) {
          await startCapture(message.listType, profileUsername, false);
          sendResponse({
            ok: false,
            error: latestRisk.advice,
            risk: latestRisk
          });
          return;
        }
        await startCapture(message.listType, profileUsername, message.openList === true);
        sendResponse({ ok: true, risk: latestRisk });
      };
      begin();
      return true;
    }
    if (message?.type === "STOP_CAPTURE") {
      finishCapture();
      sendResponse({ ok: true });
    }
  });

  startRequestWatch();
  inspectInstagramSignals();
  signalTimer = setInterval(inspectInstagramSignals, 4000);
  watchForConfirmedUnfollow();
  if (typeof InstaStore !== "undefined") {
    InstaStore.getRisk().then((risk) => { latestRisk = risk; }).catch(() => {});
  }

})();
