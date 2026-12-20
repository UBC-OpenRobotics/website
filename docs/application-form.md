# Embedded Application Form Setup Guide (Issue #68)

The embedded application form at `/apply/` wraps an existing **Google Form** using a **Google Apps Script Web App**:

- **Executives edit questions in Google Forms** as usual (no web developer needed).
- **`doGet`** reads the form's questions, sections (`PAGE_BREAK`), and choice branching (`getGotoPage`) via `FormApp` and returns JSON (cached for 5 minutes via `CacheService`).
- **`doPost`** validates submissions, uploads **PDF-only** files to a Google Drive folder, and appends a row to the linked Google Sheet (protected with `LockService`).
- **Save & Continue:** Answers autosave in `localStorage` automatically, and applicants can optionally generate/email a private 30-day resume link stored in a `Drafts` tab of the Sheet.

---

## Files in This Feature

| File | Purpose |
|---|---|
| `scripts/application-form/Code.gs` | Google Apps Script backend (`doGet`, `doPost`, PDF Drive uploads, drafts, cleanup trigger) |
| `_pages/apply.html` | Embedded `/apply/` page and Save & Continue modal |
| `assets/js/application-form.js` | Dynamic form renderer, section branching, PDF validation, autosave, and `text/plain` POST client |
| `assets/css/application-form.css` | Styling matching the Figma design (light & dark mode) |
| `_pages/join.html` | Routes "Apply Now" buttons to `/apply/` when configured |
| `_data/info.yml` | Stores `application-form-api-url` and `enable-embedded-application-form` |

---

## Testing Locally (Preview Mode)

Before deploying the Apps Script backend, you can test the full multi-step UI locally:

```powershell
bundle exec jekyll serve
```

Open **`http://localhost:4000/apply/`** (or **`http://localhost:4000/apply/?position=Firmware%20Developer&project=HETRA`**).
When `application-form-api-url` in `_data/info.yml` is empty (or `?demo=1` is in the URL), the page loads a sample 2-step form (*General Questions* → *Technical Questions*) so you can test validation, PDF drag-and-drop, `localStorage` autosave, and light/dark mode.

---

## Deploying the Google Apps Script Backend

### 1. Prepare Google Form, Sheet, and Drive Folder
Using the team Google account (`ubcopenrobotics@gmail.com`):
1. **Google Form:** Open your application Google Form in edit mode and copy its **Form ID** from the URL:
   `https://docs.google.com/forms/d/<FORM_ID>/edit`
   *(Note: use the `/d/<FORM_ID>/edit` ID, **not** the `/d/e/1FAIpQL...` public responder link.)*
2. **Google Sheet:** Either link the Form to a Google Sheet (*Responses → Link to Sheets*) or create a new Sheet and copy its **Sheet ID** from `/spreadsheets/d/<SHEET_ID>/edit`.
3. **Google Drive Folder:** Create a folder for uploaded resumes/PDFs (e.g., `Application Uploads`) and copy its **Folder ID** from `/drive/folders/<FOLDER_ID>`.

### 2. Create the Apps Script Project
1. Go to [script.google.com](https://script.google.com/) signed in as the team Google account.
2. Click **New project** and name it `UBC Open Robotics Application Form`.
3. Replace the contents of `Code.gs` with the contents of [`scripts/application-form/Code.gs`](../scripts/application-form/Code.gs).
4. Save (`Ctrl + S`).

### 3. Set Script Properties
In the Apps Script editor, go to **Project Settings (gear icon) → Script Properties → Add script property**:

| Property | Required | Example / Notes |
|---|---|---|
| `FORM_ID` | **Yes** | Default Google Form edit ID (`1AbC...`) |
| `DRIVE_FOLDER_ID` | **Yes** | Google Drive folder ID for uploaded PDFs |
| `SHEET_ID` | Optional | Destination Google Sheet ID (if omitted, uses the Form's linked Sheet) |
| `SITE_APPLY_URL` | Optional | Defaults to `https://openrobotics.ca/apply/` |
| `ALLOWED_FORM_IDS` | Optional | Comma-separated list of extra Form edit IDs if different positions use separate forms |
| `RESPONSE_SHEET` | Optional | Specific tab name for submissions (defaults to the first non-Drafts tab) |
| `DRAFTS_SHEET` | Optional | Tab name for saved drafts (defaults to `Drafts`) |

### 4. Authorize & Verify
1. In the toolbar, select the function **`testSetup`** and click **Run**.
2. Approve the Google permissions prompt for Forms, Sheets, Drive, and Mail.
3. Check the **Execution log** — it should print your Form title, page count, Spreadsheet name, and Drive folder name.

### 5. Deploy as a Web App
1. Click **Deploy → New deployment**.
2. Click the gear icon next to *Select type* → **Web app**.
3. Set:
   - **Execute as:** `Me`
   - **Who has access:** `Anyone`
4. Click **Deploy** and copy the **Web app URL** (`https://script.google.com/macros/s/.../exec`).

> **Important:** Whenever you edit `Code.gs` later, deploy a **new version** (*Deploy → Manage deployments → Edit → New version*), or the live URL will keep running the old code.

### 6. Set Up Automatic 30-Day Draft Cleanup
1. In the Apps Script sidebar, click **Triggers (clock icon) → Add Trigger**.
2. Choose function: **`cleanupExpiredDrafts`**.
3. Event source: **Time-driven** → **Day timer** (e.g., midnight to 1am).
4. Click **Save**.

### 7. Connect the Website
Paste your Web App URL into `_data/info.yml`:

```yaml
enable-embedded-application-form: true
application-form-api-url: "https://script.google.com/macros/s/YOUR_DEPLOYMENT_ID/exec"
```

Once `application-form-api-url` is set, every **Apply Now** button on `/join/` automatically directs applicants to `/apply/` with the position and project pre-attached!

---

## Authoring Tips for Team Executives

- **Multi-step pages (Back / Continue):** Add a **Section** (`Add section`) in Google Forms between General Questions and Technical Questions. Choice-based "Go to section based on answer" branching is also supported automatically.
- **PDF File Uploads without forcing Google Sign-In:** Google Forms' native File Upload item forces applicants to sign into Google if anyone opens the raw form. To avoid that (or if you prefer), you can either:
  - Add a standard **File upload** question in Google Forms (works without sign-in through `/apply/`), **or**
  - Add a normal **Short answer** question and include **`[file:pdf]`** in its description/help text — `/apply/` automatically renders it as a PDF-only drag-and-drop upload box, uploads the PDF to Drive, and puts the Drive link into that column in the Sheet.
- **Refreshing cached questions:** Questions are cached for 5 minutes for speed. To see edits immediately, append `&refresh=1` to the Apps Script `?action=schema` URL (or wait 5 minutes).
- **Multiple forms per position (optional):** Add a `Form ID` column to the Positions Google Sheet with each position's Google Form edit ID and list those IDs in `ALLOWED_FORM_IDS` in Script Properties.
