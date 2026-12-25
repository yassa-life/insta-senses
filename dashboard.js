const PAGE_SIZE = 200;
const LISTS = {
  mutuals: "Follow each other",
  notFollowingBack: "Don’t follow you back",
  youDoNotFollowBack: "You don’t follow back",
  followers: "Followers",
  following: "Following",
  newFollowers: "New followers",
  lostFollowers: "Lost followers",
  newFollowing: "You followed",
  lostFollowing: "You unfollowed"
};
const CAN_UNFOLLOW = new Set(["notFollowingBack", "mutuals", "following", "newFollowing"]);
const state = { data: null, lists: {}, currentList: "mutuals", search: "", shown: PAGE_SIZE };
const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const formatDate = (timestamp) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(timestamp));
const plural = (count, word) => `${count.toLocaleString()} ${word}${count === 1 ? "" : "s"}`;
const escapeHtml = (value = "") => String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function renderChanges() {
  const changes = InstaStore.changesBetween(state.data.snapshots, Number($("#fromSnapshot").value), Number($("#toSnapshot").value));
  Object.assign(state.lists, changes);
  for (const [name, people] of Object.entries(changes)) {
    const gained = name.startsWith("new");
    const stat = $(`#${name}Stat`);
    stat.textContent = people.length ? `${gained ? "+" : "−"}${people.length.toLocaleString()}` : "0";
    stat.parentElement.className = people.length ? (gained ? "gain" : "loss") : "";
  }
  renderPeople();
}

function renderPeople() {
  $("#peopleTitle").textContent = LISTS[state.currentList];
  $("#filterRow").innerHTML = Object.entries(LISTS).map(([key, label]) =>
    `<button class="filter-chip" data-filter="${key}" aria-pressed="${key === state.currentList}">${label} ${state.lists[key].length.toLocaleString()}</button>`).join("");
  const list = state.lists[state.currentList].filter((p) => `${p.username} ${p.displayName}`.toLowerCase().includes(state.search));
  const canUnfollow = CAN_UNFOLLOW.has(state.currentList);
  $("#peopleList").innerHTML = list.length ? list.slice(0, state.shown).map((person) => {
    const username = escapeHtml(person.username);
    const initials = escapeHtml(person.username.slice(0, 2).toUpperCase());
    return `<article class="row person">
      ${person.avatar ? `<img class="avatar" src="${escapeHtml(person.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-initials="${initials}">` : `<div class="avatar" aria-hidden="true">${initials}</div>`}
      <div class="row-copy"><b>@${username}</b><span>${escapeHtml(person.displayName)}</span></div>
      <div class="row-actions">
        <a href="https://www.instagram.com/${encodeURIComponent(person.username)}/" target="_blank" rel="noreferrer" aria-label="View @${username} on Instagram">View profile</a>
        ${canUnfollow ? `<button class="text-button" data-unfollow="${username}" aria-label="Unfollow @${username}">Unfollow</button>` : ""}
      </div>
    </article>`;
  }).join("") : `<div class="empty"><b>${state.search ? "No matches" : "No accounts here"}</b>${state.search ? "Try another username or name" : /^(new|lost)/.test(state.currentList) ? "Nothing changed between the selected snapshots" : "Follow-back lists need both followers and following"}</div>`;
  const remaining = list.length - state.shown;
  $("#showMore").hidden = remaining <= 0;
  $("#showMore").textContent = `Show ${Math.min(remaining, PAGE_SIZE)} more of ${remaining.toLocaleString()}`;
  $("#peopleList").querySelectorAll("img.avatar").forEach((image) => {
    image.addEventListener("error", () => {
      const fallback = document.createElement("div");
      fallback.className = "avatar";
      fallback.textContent = image.dataset.initials;
      image.replaceWith(fallback);
    }, { once: true });
  });
}

function showView(name) {
  $$(".view").forEach((view) => view.classList.toggle("active", view.id === `${name}View`));
  $$(".nav-item").forEach((item) => {
    if (item.dataset.view === name) item.setAttribute("aria-current", "page");
    else item.removeAttribute("aria-current");
  });
}

function openList(name) {
  state.currentList = name;
  state.shown = PAGE_SIZE;
  renderPeople();
}

async function importInstagramFiles(files) {
  const grouped = { followers: [], following: [] };
  const backups = [];
  let archiveUsername = "";
  let archiveDate;
  let skipped = 0;
  const addExportFile = (name, text) => {
    const parsed = InstaImport.parseExportFile(name, text);
    if (parsed) grouped[parsed.type].push(...parsed.items);
    return Boolean(parsed);
  };
  for (const file of files) {
    try {
      if (/\.zip$/i.test(file.name) || file.type === "application/zip") {
        const entries = await InstaImport.readExportArchive(await file.arrayBuffer());
        if (!entries.length) { skipped += 1; continue; }
        const username = InstaImport.usernameFromArchiveName(file.name);
        const date = InstaImport.dateFromArchiveName(file.name);
        if (archiveDate !== undefined && (username !== archiveUsername || date !== archiveDate)) {
          throw new Error("These ZIPs are from different accounts or days. Import them one at a time.");
        }
        archiveUsername = username;
        archiveDate = date;
        entries.forEach((entry) => addExportFile(entry.name, entry.text));
        continue;
      }
      const text = await file.text();
      if (/\.json$/i.test(file.name)) {
        const json = JSON.parse(text);
        if (Array.isArray(json?.snapshots)) {
          backups.push(...json.snapshots.filter((snapshot) =>
            ["followers", "following"].includes(snapshot?.type) && Array.isArray(snapshot.items)
          ));
          continue;
        }
      }
      if (!addExportFile(file.name, text)) skipped += 1;
    } catch (error) {
      // Importing the rest without a broken list file would report its people as lost.
      if (/\.zip$/i.test(file.name) || file.type === "application/zip") throw error;
      if (InstaImport.classifyFile(file.name)) throw new Error(`${file.name} could not be read. Download the export again.`);
      skipped += 1;
    }
  }
  const types = Object.keys(grouped).filter((type) => grouped[type].length);
  if (!types.length && !backups.length) {
    throw new Error("No followers or following lists found. Select the ZIP Instagram sent you, or its followers_1 / following files.");
  }
  const importUsername = archiveUsername || state.data.profile?.username || "account";

  const existing = new Set((state.data.allSnapshots || state.data.snapshots).map((snapshot) =>
    [snapshot.profileUsername, snapshot.type, snapshot.createdAt, snapshot.items.length].join("|")
  ));
  let restored = 0;
  for (const snapshot of backups.sort((a, b) => a.createdAt - b.createdAt)) {
    const signature = [snapshot.profileUsername, snapshot.type, snapshot.createdAt, snapshot.items.length].join("|");
    if (existing.has(signature)) continue;
    const saved = await InstaStore.saveSnapshot({
      type: snapshot.type,
      profileUsername: snapshot.profileUsername || state.data.profile?.username || "account",
      items: snapshot.items,
      createdAt: snapshot.createdAt,
      partial: snapshot.partial === true,
      source: "backup-import"
    });
    if (saved) {
      restored += 1;
      existing.add(signature);
    }
  }
  for (const type of types) {
    await InstaStore.saveSnapshot({
      type,
      profileUsername: importUsername,
      items: grouped[type],
      createdAt: archiveDate,
      source: "instagram-export"
    });
  }
  const summaries = types.map((type) => `${InstaStore.normalize(grouped[type]).length.toLocaleString()} ${type}`);
  if (restored) summaries.push(`${restored} backup snapshot${restored === 1 ? "" : "s"}`);
  if (backups.length && !restored) summaries.push("no new backup snapshots");
  const notes = [];
  if (types.length === 1) {
    const missing = types[0] === "followers" ? "following" : "followers";
    notes.push(`No ${missing} list was included — add it for follow-back insights.`);
  }
  if (skipped) notes.push(`Skipped ${skipped} unrelated file${skipped === 1 ? "" : "s"}.`);
  return [`Imported ${summaries.join(" and ")}.`, ...notes].join(" ");
}

function renderOverlap(d) {
  const mutual = d.mutuals.length;
  $("#followersCount").textContent = d.currentFollowers.length.toLocaleString();
  $("#followingCount").textContent = d.currentFollowing.length.toLocaleString();
  $("#mutualStat").textContent = mutual.toLocaleString();
  $("#youNotBackStat").textContent = d.youDoNotFollowBack.length.toLocaleString();
  $("#notBackStat").textContent = d.notFollowingBack.length.toLocaleString();
  const hasBoth = Boolean(d.currentFollowers.length && d.currentFollowing.length);
  $("#overlapChart").hidden = !hasBoth;
  $(".overlap-key").hidden = !hasBoth;
  $("#overlapChart").style.gridTemplateColumns = [d.youDoNotFollowBack.length, mutual, d.notFollowingBack.length].map((size) => `minmax(0, ${size}fr)`).join(" ");
  const notes = [];
  for (const type of ["followers", "following"]) {
    const latest = InstaStore.comparable(d.snapshots, type)[0];
    if (!latest) notes.push(`Add your ${type} list to see who follows back.`);
    else if (latest.partial) notes.push(`Your ${type} list is only partly captured, so some of these numbers are too low or too high.`);
  }
  $("#partialNotice").hidden = !notes.length;
  $("#partialNotice").textContent = notes.join(" ");
}

function renderHistory(d) {
  $("#historyList").innerHTML = d.snapshots.length ? [...d.snapshots].sort((a, b) => b.createdAt - a.createdAt).map((snap) => `
    <article class="row"><div class="row-copy"><b>${snap.type === "followers" ? "Followers" : "Following"}${snap.partial ? ", partial" : ""}</b><span>${formatDate(snap.createdAt)}</span></div>
      <div class="row-actions">${plural(snap.items.length, "account")}<button class="text-button" data-delete="${escapeHtml(snap.id)}" aria-label="Delete ${snap.type} snapshot from ${formatDate(snap.createdAt)}">Delete</button></div>
    </article>`).join("") : `<div class="empty"><b>No snapshots yet</b>Import a file, or capture a list on Instagram</div>`;
}

async function init() {
  const d = state.data = await InstaStore.getDashboardData();
  const username = d.profile.username;
  Object.assign(state.lists, { mutuals: d.mutuals, notFollowingBack: d.notFollowingBack, youDoNotFollowBack: d.youDoNotFollowBack, followers: d.currentFollowers, following: d.currentFollowing });
  $("#heroUsername").textContent = username ? `@${username}` : "Your account";
  $("#captureDates").textContent = ["followers", "following"].map((type) => [type, InstaStore.comparable(d.snapshots, type)[0]])
    .filter(([, latest]) => latest).map(([type, latest]) => `${type} from ${formatDate(latest.createdAt)}`).join(", ").replace(/^f/, "F");
  const accounts = [...new Set([username, ...d.allSnapshots.map((snap) => snap.profileUsername)].filter(Boolean))].sort();
  $("#accountPicker").hidden = accounts.length < 2;
  $("#accountSelect").innerHTML = accounts.map((name) => `<option value="${escapeHtml(name)}">@${escapeHtml(name)}</option>`).join("");
  $("#accountSelect").value = username || "";
  $("#startCard").hidden = Boolean(d.snapshots.length);
  $("#insights").hidden = !d.snapshots.length;
  $("#openInstagram").hidden = !d.snapshots.length; // the start card has its own button
  $("#exportButton").disabled = !d.snapshots.length;

  const comparable = ["followers", "following"].flatMap((type) => InstaStore.comparable(d.snapshots, type));
  const options = [...new Set(comparable.map((snap) => snap.createdAt))].sort((a, b) => b - a)
    .map((time) => `<option value="${time}">${formatDate(time)}</option>`).join("");
  $("#fromSnapshot").innerHTML = $("#toSnapshot").innerHTML = options;
  const defaults = InstaStore.defaultRange(d.snapshots);
  if (defaults) {
    $("#fromSnapshot").value = defaults.from;
    $("#toSnapshot").value = defaults.to;
  }
  renderOverlap(d);
  renderChanges();
  renderHistory(d);
  renderSafety();
}

async function renderSafety() {
  const risk = await InstaStore.getRisk();
  const { perTenMinutes, perHour } = InstaStore.REQUEST_LIMITS;
  $("#safetyCard").dataset.level = risk.level;
  $("#safetyScore").textContent = risk.label.toLowerCase();
  $("#safetyAdvice").textContent = risk.advice;
  $("#safetyRequests").textContent = `${risk.last10m} of ${perTenMinutes}`;
  $("#safetyHour").textContent = `${risk.lastHour} of ${perHour}`;
  $("#safetyScans").textContent = risk.captures24;
  $("#safetyUnfollows").textContent = risk.unfollowsHour;
}

const openInstagram = () => window.open(`https://www.instagram.com/${state.data?.profile.username || ""}`, "_blank");

$$(".nav-item").forEach((button) => button.addEventListener("click", () => showView(button.dataset.view)));
$$("[data-goto]").forEach((button) => button.addEventListener("click", () => showView(button.dataset.goto)));
$$("[data-list]").forEach((button) => button.addEventListener("click", () => { openList(button.dataset.list); showView("people"); }));
$("#fromSnapshot").addEventListener("change", renderChanges);
$("#toSnapshot").addEventListener("change", renderChanges);
$("#accountSelect").addEventListener("change", async (event) => {
  await InstaStore.set({ profile: { ...state.data.profile, username: event.target.value } });
  init();
});
$("#searchInput").addEventListener("input", (event) => {
  state.search = event.target.value.trim().replace(/^@/, "").toLowerCase();
  state.shown = PAGE_SIZE;
  renderPeople();
});
$("#showMore").addEventListener("click", () => { state.shown += PAGE_SIZE; renderPeople(); });
$("#filterRow").addEventListener("click", (event) => {
  const key = event.target.closest("[data-filter]")?.dataset.filter;
  if (!key) return;
  openList(key);
  $(`[data-filter="${key}"]`).focus(); // the row was redrawn
});
$("#peopleList").addEventListener("click", async (event) => {
  const username = event.target.closest("[data-unfollow]")?.dataset.unfollow;
  if (!username || !window.confirm(`Open @${username} on Instagram to unfollow? You confirm it there.`)) return;
  await InstaStore.set({ pendingUnfollow: { username, createdAt: Date.now() } });
  InstaStore.recordEvents([{ kind: "unfollow", username }]).then(renderSafety);
  window.open(`https://www.instagram.com/${encodeURIComponent(username)}/`, "_blank");
});
$("#historyList").addEventListener("click", async (event) => {
  const id = event.target.closest("[data-delete]")?.dataset.delete;
  if (!id || !window.confirm("Delete this snapshot? This cannot be undone.")) return;
  await InstaStore.deleteSnapshot(id);
});
$("#openInstagram").addEventListener("click", openInstagram);
$("#startInstagram").addEventListener("click", openInstagram);
$("#importButton").addEventListener("click", () => $("#importInput").click());
$("#importInput").addEventListener("change", async (event) => {
  const help = $("#importHelp");
  const files = [...event.target.files];
  event.target.value = "";
  if (!files.length) return;
  help.className = "import-help";
  help.textContent = "Importing";
  try {
    help.textContent = await importInstagramFiles(files);
    help.classList.add("success");
  } catch (error) {
    help.textContent = error.message || "These files could not be imported.";
    help.classList.add("error");
  }
});
$("#exportButton").addEventListener("click", () => {
  const exportedAt = new Date();
  const payload = {
    format: "insta-senses-backup",
    version: 1,
    exportedAt: exportedAt.toISOString(),
    profile: state.data.profile,
    snapshots: state.data.snapshots
  };
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
  link.download = `insta-senses-${exportedAt.toISOString().slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 0);
});
// Redraws in place, so the open view, search and filter survive a new snapshot.
let refreshTimer;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.snapshots) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(init, 300);
});
showView(location.hash === "#history" ? "history" : "overview");
init();
