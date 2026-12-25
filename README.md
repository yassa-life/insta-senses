# Insta Senses

Privacy-first follower insights for Instagram, built as a lightweight Chrome and
Microsoft Edge extension.

Insta Senses captures the follower and following lists that Instagram already
shows in your browser, stores snapshots locally, and compares them over time.
It does not ask for your Instagram password, send automated follow requests, or
use a private Instagram API.

> [!IMPORTANT]
> Insta Senses is an independent project and is not affiliated with Instagram
> or Meta. Instagram can change its interface at any time, which may temporarily
> affect list detection.

## Highlights

- Compare any two snapshots to find new and lost followers.
- See mutual connections and accounts that do not follow back.
- Keep captures from different Instagram profiles separated.
- Import official Instagram JSON exports for large accounts.
- Back up and restore Insta Senses snapshots as JSON.
- Review people with search and relationship filters.
- Open profiles for manual review or unfollow confirmation.
- Pace auto-scroll under conservative request limits, and pause and resume in place when a limit is reached.
- Mark incomplete captures as partial so they never report people as lost.
- Keep all captured data in the browser's local extension storage.
- Use a responsive, keyboard-accessible dashboard with reduced-motion support.

## How it works

```text
Instagram list in the active tab
            |
            v
Content script reads visible account rows
            |
            v
Local extension storage saves a snapshot
            |
            v
Dashboard compares snapshots in the browser
```

The extension only collects accounts that Instagram has rendered in the open
followers or following dialog. During a live capture, you scroll the list
yourself or press **Auto-scroll** in the capture panel, and choose when to save. For a large account, importing the
official Instagram JSON export is faster and avoids loading the complete list
through Instagram's interface.

## Installation

### Chrome

1. Download or clone this repository.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Select **Load unpacked**.
5. Choose the repository folder containing `manifest.json`.
6. Pin **Insta Senses** from the extensions menu for easy access.

### Microsoft Edge

1. Download or clone this repository.
2. Open `edge://extensions`.
3. Enable **Developer mode**.
4. Select **Load unpacked**.
5. Choose the repository folder containing `manifest.json`.

After installing, open your Instagram profile in the same browser and select
the Insta Senses toolbar icon.

## Usage

### Capture followers or following

1. Open the Instagram profile you want to inspect.
2. Select the Insta Senses toolbar icon.
3. Choose **Capture followers** or **Capture following**.
4. Scroll the Instagram list yourself, or press **Auto-scroll** in the capture
   panel to have it scroll for you. Auto-scroll is paced to stay under the
   request ceilings, waits out volume pauses and continues from the same place,
   and saves automatically at the end of the list. Keep the tab visible while it
   runs. Press **Stop auto-scroll** to take over again.
5. Use **Save** when ready, or use **Pause** or **Cancel**. Saving before the end
   stores a *partial* list, which comparisons ignore when a full one exists.
6. Select **View insights** to open the dashboard.

Capturing both followers and following enables mutual and follow-back insights.

### Compare snapshots

The dashboard's **Overview** page lets you select a starting and ending
snapshot. It calculates:

- New followers
- Lost followers (partial captures are left out)
- Newly followed accounts
- Accounts you stopped following

Select any result card to review the matching people.

### Review relationships

The **People** page provides these filters:

- Mutuals
- Accounts that do not follow you back
- Accounts you do not follow back
- All captured followers
- All captured following

Use the search field to filter by username or captured display name. Profile
images are lazy-loaded from the URLs Instagram displayed during capture. Since
Instagram CDN URLs may expire, the dashboard falls back to account initials.

### Manual unfollow workflow

When an account is in a list you currently follow, Insta Senses can display an
**Unfollow** action. This action:

1. Opens the person's Instagram profile.
2. Leaves the final unfollow decision to you in Instagram.
3. Watches for the visible button to change from **Following** to **Follow**.
4. Creates an updated local following snapshot after confirmation.

The extension does not send hidden or bulk unfollow requests. Closing the page
or cancelling Instagram's confirmation leaves the stored snapshot unchanged.

## Import Instagram data

This is the safest way to use Insta Senses and the recommended one. Instagram
builds the export itself, so the extension sends no requests and automates
nothing — there is no ban or warning risk, and it covers lists of any size.

1. Open [Accounts Center → Export your information](https://accountscenter.instagram.com/info_and_permissions/dyi/)
   and choose **Create export → Export to device** for your Instagram account.
2. Under **Customize information**, select only **Followers and following**.
   Set **Date range** to **All time** and **Format** to **JSON** (HTML also works).
3. Download the ZIP when Instagram emails you that it is ready.
4. In Insta Senses, open **View insights → History → Import Instagram ZIP**
   (or the popup's *import Instagram's own export* link) and select the ZIP.
   No need to extract it.

The account name and export date are read from the ZIP's filename
(`instagram-<username>-<date>-…zip`), so an older export is filed under its own day.
You can also select the extracted `followers_*.json/html` and
`following.json/html` files directly.

Instagram may split followers across files such as `followers_1.json` and
`followers_2.json`. Insta Senses combines the selected files, removes
duplicate usernames, and creates one local snapshot for each relationship
type.

## Back up and restore

Open **History → Back up snapshots** to download a dated JSON backup for the
active Instagram profile. The backup contains:

- Format and schema version
- Export timestamp
- Active profile metadata
- Follower and following snapshots
- Captured usernames, display names, and avatar URLs

To restore it, choose **Import JSON** and select the Insta Senses backup.
Existing snapshots with the same profile, type, timestamp, and item count are
skipped to reduce accidental duplicates.

Keep backup files private: they contain the usernames present in your captured
lists.

## Privacy and account safety

### Data handling

- Snapshots stay in `chrome.storage.local` on the current browser profile.
- No analytics or telemetry service is included.
- No password, session token, cookie, or direct-message content is collected.
- No captured list is uploaded by the extension.
- Exporting a backup only creates a file on your device.

Uninstalling the extension may remove its local storage. Create a backup first
if you want to preserve your history.

### Scan boundaries

- The extension uses the Instagram page already open in your browser.
- It does not call a private or undocumented Instagram API.
- It does not automate follows, likes, comments, messages, or removals.
- The extension only scrolls a list automatically after you press **Auto-scroll**, and paces those scrolls below its own request ceilings.
- Request ceilings of 20 list loads per minute, 60 per 10 minutes and 150 per hour
  (well below the 200-per-11-minutes budget the open-source Instaloader tool uses)
  trigger a pause sized to the breach: 3 minutes, 15 minutes or 1 hour.
- If Instagram answers a list request with HTTP 429, capture waits 30 minutes, and
  30 minutes longer for each further 429 that day, then continues where it stopped.
- Visible Instagram warnings trigger longer cool-downs: 6 hours for a throttle
  message and 24 hours for a security check. These never resume on their own.
- There is no bypass for Instagram's own limits. The official export is the way to
  avoid them, because it loads no lists.
- Large lists are better handled through official JSON import.

The displayed risk percentage is a local heuristic based on observed request
volume, capture activity, unfollow opens, and visible throttle or checkpoint
messages. It cannot predict Instagram's private enforcement systems or
guarantee that an account will not be restricted. There is no safe automated
rate that Instagram publishes, so auto-scroll is deliberately slow and stays
opt-in; official JSON import remains the safest option for large lists.

## Browser permissions

| Permission | Why it is needed |
| --- | --- |
| `storage` | Saves snapshots, the active profile, and local activity signals. |
| `unlimitedStorage` | Lets large lists be stored without hitting the browser's 10 MB limit. |
| `scripting` | Connects to Instagram tabs that were open before the extension was loaded. |
| `tabs` | Finds the active Instagram tab and opens the insights dashboard. |
| `https://www.instagram.com/*` | Runs the capture interface on Instagram pages. |
| `https://instagram.com/*` | Supports Instagram URLs without the `www` prefix. |

The extension uses Manifest V3 and does not request broad access to unrelated
websites.

## Project structure

| File | Responsibility |
| --- | --- |
| `manifest.json` | Manifest V3 configuration and permissions |
| `popup.html`, `popup.css`, `popup.js` | Toolbar popup and scan controls |
| `content.js`, `content.css` | Instagram list detection and capture panel |
| `background.js` | Background message handling and dashboard opening |
| `store.js` | Storage, normalization, comparison, and risk assessment |
| `importer.js` | Reads Instagram's export ZIP, JSON and HTML files |
| `dashboard.html`, `dashboard.css`, `dashboard.js` | Insights, people, history, import, and backup UI |
| `tests/store.test.js` | Automated tests for core storage behavior |
| `icons/` | Extension icons |

## Development

### Requirements

- Chrome or Microsoft Edge
- Node.js 20 or newer for tests
- No runtime dependencies
- No build step

Clone the repository:

```powershell
git clone https://github.com/yassa-life/insta-senses.git
cd insta-senses
```

Run the automated tests:

```powershell
npm test
```

Check all JavaScript files for syntax errors:

```powershell
npm run check
```

If npm is unavailable but Node.js is installed, run the tests directly:

```powershell
node --test
```

After changing extension files:

1. Open the browser's extensions page.
2. Find Insta Senses.
3. Select **Reload**.
4. Refresh any Instagram tab that was already open.

### Testing checklist

Before publishing a change, verify:

- The popup detects an Instagram profile.
- Followers and following captures can start, pause, save, and cancel, both with manual scrolling and with Auto-scroll.
- Separate Instagram profiles do not share dashboard snapshots.
- Snapshot comparisons produce the expected added and removed accounts.
- Instagram export import accepts the ZIP, split follower files, and JSON or HTML formats.
- Insta Senses backups export and restore successfully.
- Search, filters, keyboard focus, and mobile layouts remain usable.
- All automated tests and syntax checks pass.

## Troubleshooting

### The popup says “Open Instagram”

Open an Instagram profile page in the active tab, then open the popup again.

### The scan is waiting for Instagram's list

Open the followers or following dialog manually. Instagram occasionally changes
its navigation or delays rendering the dialog.

### A capture stops or enters cool-down

The panel shows why and for how long. Leave the tab and list open: volume and HTTP 429
pauses continue from the same place, and auto-scroll restarts by itself. After an
Instagram warning, wait and then press **Auto-scroll** yourself. Closing the list means
starting from the top again. To skip the wait, import the official export instead.

### Auto-scroll says Instagram stopped loading

Instagram stopped sending accounts well before the count on the profile. Wait a few
minutes and press **Auto-scroll** to continue, or save what you have as a partial list.

### Old snapshots show people as lost who still follow

Versions before partial captures were tracked could store an incomplete list as a full
one. Delete it under **History**.

### Profile pictures show initials

Captured Instagram image URLs can expire. The stored username and relationship
data still work; only the old image is unavailable.

### Instagram JSON is not detected

Confirm that:

- The export included **Followers and following** (other categories are ignored).
- Extracted files keep Instagram's names: `followers_1.json`, `following.json`
  (or the `.html` equivalents).
- Very large full-account exports (over 4 GB, ZIP64) cannot be read as a ZIP;
  extract them and select the followers/following files instead.

### Account detection stopped working

Instagram may have changed its HTML structure. Review the selectors and row
extraction logic in `content.js`, then reload the unpacked extension.

## Current limitations

- Only account rows rendered by Instagram can be captured during a live scan.
- Private, blocked, unavailable, or deactivated accounts may not appear.
- Display names and avatar URLs depend on what Instagram renders.
- Avatar URLs are not downloaded permanently and may expire.
- Instagram interface changes can require selector updates.
- The extension is distributed as an unpacked development extension; it is not
  currently listed in a browser extension store.

## Contributing

Bug reports and focused pull requests are welcome. When reporting a capture
problem, include:

- Browser and version
- Extension version
- Whether the issue affects followers, following, or both
- The visible behavior and expected behavior
- Console errors with personal usernames or account data removed

Do not include Instagram passwords, cookies, session tokens, or exported
follower data in an issue.

## Disclaimer

Use this project responsibly and in accordance with Instagram's terms and
applicable rules. Insta Senses provides local organizational insights, not a
guarantee against account restrictions. You remain in control of every profile
review and relationship action.
