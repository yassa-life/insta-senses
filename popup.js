let activeTab;
let activeProfile;
let latestRisk = null;

const $ = (selector) => document.querySelector(selector);

const isInstagramUrl = (url = "") => /^https:\/\/(www\.)?instagram\.com\//i.test(url);

async function sendToTab(message) {
  if (!activeTab?.id) throw new Error("No active tab");
  return chrome.tabs.sendMessage(activeTab.id, message);
}

// The manifest content script is missing when the Instagram tab was opened before the
// extension was installed/reloaded. Inject it directly so no page refresh is needed.
async function injectContentScript() {
  await chrome.scripting.insertCSS({ target: { tabId: activeTab.id }, files: ["content.css"] }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId: activeTab.id }, files: ["store.js", "content.js"] });
}

async function pingInstagram() {
  try {
    const result = await sendToTab({ type: "PING_INSTAGRAM" });
    if (result?.ok) return result;
  } catch {
    // No content script listening yet; inject below.
  }
  if (!isInstagramUrl(activeTab?.url)) throw new Error("not-instagram");
  if (!chrome.scripting) throw Object.assign(new Error("inject-failed"), { detail: "chrome.scripting is unavailable — reload Insta Senses on the extensions page." });
  try {
    await injectContentScript();
  } catch (error) {
    const reason = String(error?.message || error);
    throw Object.assign(new Error(/permission|cannot access/i.test(reason) ? "no-access" : "inject-failed"), { detail: `Inject: ${reason}` });
  }
  try {
    const result = await sendToTab({ type: "PING_INSTAGRAM" });
    if (result?.ok) return result;
    throw new Error(`unexpected reply ${JSON.stringify(result)}`);
  } catch (error) {
    throw Object.assign(new Error("inject-failed"), { detail: `Ping after inject: ${error?.message || error}` });
  }
}

function renderRisk(risk) {
  latestRisk = risk;
  const card = $("#safetyCard");
  if (!risk || !card) return;
  card.dataset.level = risk.level || "low";
  $("#riskScore").textContent = `${risk.score}% ${risk.label || ""}`.trim();
  $("#riskFill").style.width = `${Math.max(8, risk.score || 0)}%`;
  $("#riskHelp").textContent = risk.advice;
}

async function init() {
  $("#version").textContent = `v${chrome.runtime.getManifest().version}`;
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const buttons = [...document.querySelectorAll("[data-capture]")];
  try { renderRisk(await InstaStore.getRisk()); } catch { /* popup still works without risk */ }
  try {
    const result = await pingInstagram();
    activeProfile = result.profileUsername;
    if (result.risk) renderRisk(result.risk);
    if (activeProfile) {
      $("#status").textContent = "Instagram ready";
      $("#status").classList.add("online");
      $("#profileName").textContent = `@${activeProfile}`;
      $("#profileHelp").textContent = latestRisk?.blocked
        ? "Scanning is paused until this account cools down."
        : "Choose a list, then use Auto-scroll or scroll it yourself.";
      const { profile = {} } = await InstaStore.get(["profile"]);
      await InstaStore.set({ profile: { ...profile, username: activeProfile } });
    } else {
      $("#status").textContent = "Open a profile";
      $("#profileName").textContent = "Open an Instagram profile";
      $("#profileHelp").textContent = "Go to your profile page, then choose the list you want to capture.";
    }
    buttons.forEach((button) => (button.disabled = !activeProfile || Boolean(latestRisk?.blocked)));
  } catch (error) {
    const reason = error?.message;
    const detail = $("#errorDetail");
    if (detail && reason !== "not-instagram") {
      detail.hidden = false;
      detail.textContent = `v${chrome.runtime.getManifest().version} · ${error?.detail || reason}`;
    }
    if (!isInstagramUrl(activeTab?.url) || reason === "not-instagram") {
      $("#status").textContent = "Open Instagram";
    } else if (reason === "no-access") {
      $("#status").textContent = "Needs access";
      $("#profileHelp").textContent = "Your browser is blocking Insta Senses on instagram.com. Open the extensions menu, set Insta Senses site access to “On instagram.com” (or “On all sites”), then reopen this popup.";
    } else {
      $("#status").textContent = "Reload page";
      $("#profileHelp").textContent = "Insta Senses could not connect to this tab. Refresh Instagram once, then reopen this popup.";
    }
    buttons.forEach((button) => (button.disabled = true));
  }
}

document.querySelectorAll("[data-capture]").forEach((button) => {
  button.addEventListener("click", async () => {
    const listType = button.dataset.capture;
    if (!activeProfile) return;
    if (latestRisk?.blocked) {
      $("#profileHelp").textContent = latestRisk.advice;
      return;
    }
    button.disabled = true;
    const original = button.querySelector("b").textContent;
    button.querySelector("b").textContent = "Starting…";
    try {
      const result = await sendToTab({ type: "START_CAPTURE", listType, profileUsername: activeProfile, openList: true });
      if (result?.risk) renderRisk(result.risk);
      if (!result?.ok) throw new Error(result?.error || "Could not start capture");
      window.close();
    } catch (error) {
      button.disabled = Boolean(latestRisk?.blocked);
      button.querySelector("b").textContent = original;
      $("#profileHelp").textContent = error?.message || "Reload Instagram once, then try again.";
      document.querySelectorAll("[data-capture]").forEach((item) => {
        item.disabled = !activeProfile || Boolean(latestRisk?.blocked);
      });
    }
  });
});

$("#dashboardButton").addEventListener("click", () => chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD" }));
$("#importGuideLink")?.addEventListener("click", (event) => {
  event.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html#history") });
});
init();
