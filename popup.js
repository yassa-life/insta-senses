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

const captureButtons = [...document.querySelectorAll("[data-capture]")];

function renderRisk(risk) {
  latestRisk = risk;
  $("#paceCard").dataset.level = risk.level;
  $("#riskScore").textContent = risk.label;
  $("#riskMeter").value = risk.score;
  $("#riskHelp").textContent = risk.advice;
  captureButtons.forEach((button) => (button.disabled = !activeProfile || risk.blocked));
}

function showMessage(title, help, detail = "") {
  $("#profileName").textContent = title;
  $("#profileHelp").textContent = help;
  $("#errorDetail").hidden = !detail;
  $("#errorDetail").textContent = detail;
}

async function init() {
  $("#version").textContent = `v${chrome.runtime.getManifest().version}`;
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  try {
    activeProfile = (await pingInstagram()).profileUsername;
    if (activeProfile) {
      showMessage(`@${activeProfile}`, "Choose a list to capture from this profile");
      // Names the first import. Later visits must not switch the insights to someone else's account.
      const { profile = {} } = await InstaStore.get(["profile"]);
      if (!profile.username) await InstaStore.set({ profile: { ...profile, username: activeProfile } });
    } else {
      showMessage("Open a profile", "Go to an Instagram profile page, then open this popup again");
    }
  } catch (error) {
    const detail = `v${chrome.runtime.getManifest().version} · ${error?.detail || error?.message}`;
    if (error?.message === "not-instagram") {
      showMessage("Open Instagram", "Go to an Instagram profile page, then open this popup again");
    } else if (error?.message === "no-access") {
      showMessage("Access is blocked", "Open the extensions menu and set Insta Senses site access to “On instagram.com”, then open this popup again", detail);
    } else {
      showMessage("Refresh Instagram", "Insta Senses could not connect to this tab. Refresh it, then open this popup again", detail);
    }
  }
  renderRisk(await InstaStore.getRisk());
  // Keeps the remaining wait current and unlocks the buttons when it ends.
  setInterval(async () => renderRisk(await InstaStore.getRisk()), 5000);
}

captureButtons.forEach((button) => {
  button.addEventListener("click", async () => {
    captureButtons.forEach((item) => (item.disabled = true));
    try {
      const result = await sendToTab({ type: "START_CAPTURE", listType: button.dataset.capture, profileUsername: activeProfile });
      if (!result?.ok) throw new Error(result?.error || "Could not start the capture");
      window.close();
    } catch (error) {
      $("#profileHelp").textContent = error.message;
      renderRisk(await InstaStore.getRisk());
    }
  });
});

$("#dashboardButton").addEventListener("click", () => chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD" }));
$("#importGuideLink").addEventListener("click", (event) => {
  event.preventDefault();
  chrome.runtime.sendMessage({ type: "OPEN_DASHBOARD", view: "history" });
});
init();
