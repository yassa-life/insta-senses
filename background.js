importScripts("store.js");

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "CAPTURE_COMPLETE") {
    InstaStore.saveSnapshot({
      type: message.listType,
      profileUsername: message.profileUsername,
      items: message.items,
      partial: message.partial === true
    }).then((snapshot) => sendResponse(snapshot ? { ok: true } : { ok: false, error: "Nothing was collected" }))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "UNFOLLOW_CONFIRMED" && message.username) {
    InstaStore.get(["snapshots", "profile"]).then(async ({ snapshots = [], profile = {} }) => {
      const activeUsername = InstaStore.normalizeUsername(profile.username);
      const accountSnapshots = snapshots.filter((snapshot) =>
        InstaStore.normalizeUsername(snapshot.profileUsername) === activeUsername
      );
      const latest = InstaStore.comparable(accountSnapshots, "following")[0];
      if (!latest) {
        await InstaStore.remove("pendingUnfollow");
        sendResponse({ ok: false, error: "No following snapshot exists" });
        return;
      }
      const username = InstaStore.normalizeUsername(message.username);
      const nextItems = latest.items.filter((person) => person.username.toLowerCase() !== username);
      if (nextItems.length !== latest.items.length) {
        await InstaStore.saveSnapshot({
          type: "following",
          profileUsername: latest.profileUsername || profile.username || "account",
          items: nextItems,
          partial: latest.partial === true,
          source: "confirmed-unfollow"
        });
      }
      await InstaStore.remove("pendingUnfollow");
      sendResponse({ ok: true, updated: nextItems.length !== latest.items.length });
    }).catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  if (message?.type === "OPEN_DASHBOARD") {
    chrome.tabs.create({ url: chrome.runtime.getURL(`dashboard.html${message.view === "history" ? "#history" : ""}`) });
    sendResponse({ ok: true });
  }
  return false;
});
