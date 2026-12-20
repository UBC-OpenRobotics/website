/**
 * UBC Open Robotics — Embedded Application Form Backend (Google Apps Script)
 * Issue #68: https://github.com/UBC-OpenRobotics/website/issues/68
 *
 * Deploy as a Web App:
 *   - Execute as: Me (team Google account)
 *   - Who has access: Anyone
 *
 * Configure Script Properties (Project Settings -> Script Properties):
 *   FORM_ID           Required. Default Google Form ID (from /forms/d/<FORM_ID>/edit)
 *   SHEET_ID          Optional. Destination Google Sheet ID (defaults to the Form's linked Sheet)
 *   DRIVE_FOLDER_ID   Required for PDF uploads. Google Drive folder ID where PDFs are stored
 *   SITE_APPLY_URL    Optional. Defaults to "https://openrobotics.ca/apply/"
 *   ALLOWED_FORM_IDS  Optional. Comma-separated allowlist of additional Google Form IDs
 *   RESPONSE_SHEET    Optional. Sheet tab name for submissions (default: first sheet)
 *   DRAFTS_SHEET      Optional. Sheet tab name for saved drafts (default: "Drafts")
 *
 * See docs/application-form.md for the full setup guide.
 */

var CONFIG_DEFAULTS = {
  SITE_APPLY_URL: "https://openrobotics.ca/apply/",
  DRAFTS_SHEET: "Drafts",
  CACHE_TTL_SECONDS: 300,
  DRAFT_EXPIRY_DAYS: 30,
  MAX_PDF_SIZE_BYTES: 5 * 1024 * 1024, // 5 MB per file
  MIN_TOKEN_LENGTH: 24
};

// ============================================================
// Web App Entry Points
// ============================================================

function doGet(e) {
  try {
    var params = (e && e.parameter) || {};
    var action = (params.action || "schema").toLowerCase();

    if (action === "loaddraft") {
      return jsonResponse(handleLoadDraft(params));
    }

    if (action === "health") {
      return jsonResponse({ ok: true, status: "healthy", timestamp: new Date().toISOString() });
    }

    // Default action: return Google Form question schema
    var formId = resolveFormId(params.form || params.formId);
    var bypassCache = params.refresh === "1" || params.refresh === "true";
    var schema = getFormSchema(formId, bypassCache);
    return jsonResponse({ ok: true, schema: schema });
  } catch (err) {
    return jsonResponse({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      throw new Error("Missing POST request body.");
    }

    var payload;
    try {
      payload = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      throw new Error("Request body must be valid JSON (sent as text/plain to avoid CORS preflight).");
    }

    var action = String(payload.action || "submit").toLowerCase();

    if (action === "savedraft") {
      return jsonResponse(handleSaveDraft(payload));
    }

    if (action === "submit") {
      return jsonResponse(handleSubmit(payload));
    }

    throw new Error("Unsupported action: " + action);
  } catch (err) {
    return jsonResponse({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

// ============================================================
// Form Schema Extraction (FormApp)
// ============================================================

function getFormSchema(formId, bypassCache) {
  var cache = CacheService.getScriptCache();
  var cacheKey = "form_schema_v1_" + formId;

  if (!bypassCache) {
    var cached = cache.get(cacheKey);
    if (cached) {
      return JSON.parse(cached);
    }
  }

  var form = FormApp.openById(formId);
  var items = form.getItems();

  var pages = [
    {
      id: "page_0",
      title: "General Information",
      description: form.getDescription() || "",
      pageNavigationType: "CONTINUE",
      gotoPageId: null,
      items: []
    }
  ];

  // First pass: map Google Form PageBreakItem IDs -> stable page IDs
  var pageBreakIdToPageId = {};
  var pageCount = 1;
  for (var p = 0; p < items.length; p++) {
    if (items[p].getType() === FormApp.ItemType.PAGE_BREAK) {
      pageBreakIdToPageId[String(items[p].getId())] = "page_" + pageCount;
      pageCount++;
    }
  }

  var currentPage = pages[0];

  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    var type = item.getType();

    if (type === FormApp.ItemType.PAGE_BREAK) {
      var pb = item.asPageBreakItem();
      var navType = safeEnumName(pb.getPageNavigationType(), "CONTINUE");
      var goTo = pb.getGoToPage();
      currentPage.pageNavigationType = navType;
      currentPage.gotoPageId = goTo ? (pageBreakIdToPageId[String(goTo.getId())] || null) : null;

      var newPage = {
        id: pageBreakIdToPageId[String(item.getId())],
        title: pb.getTitle() || ("Section " + (pages.length + 1)),
        description: pb.getHelpText() || "",
        pageNavigationType: "CONTINUE",
        gotoPageId: null,
        items: []
      };
      pages.push(newPage);
      currentPage = newPage;
      continue;
    }

    var serialized = serializeFormItem(item, pageBreakIdToPageId);
    if (serialized) {
      currentPage.items.push(serialized);
    }
  }

  // If the first page has a section header as its very first item, keep it;
  // if there is only one page, leave its title as the form title.
  if (pages.length === 1 && !pages[0].title) {
    pages[0].title = form.getTitle() || "Application Form";
  }

  var schema = {
    formId: formId,
    title: form.getTitle() || "Application Form",
    description: form.getDescription() || "",
    collectsEmail: typeof form.collectsEmail === "function" ? form.collectsEmail() : false,
    pages: pages,
    cachedAt: new Date().toISOString()
  };

  try {
    var jsonStr = JSON.stringify(schema);
    if (jsonStr.length < 95000) {
      cache.put(cacheKey, jsonStr, CONFIG_DEFAULTS.CACHE_TTL_SECONDS);
    }
  } catch (cacheErr) {
    // Non-fatal: cache entry too large or unavailable
  }

  return schema;
}

function serializeFormItem(item, pageBreakIdToPageId) {
  var type = item.getType();
  var base = {
    id: String(item.getId()),
    title: item.getTitle() || "",
    helpText: item.getHelpText() || "",
    required: false
  };

  // Convention: execs can mark a normal Short Answer item with "[file:pdf]" in its help text
  // to render a PDF file upload dropzone without turning on Google Forms' sign-in-only upload item.
  var isPdfMarker = /\[file:pdf\]/i.test(base.helpText);

  if (type === FormApp.ItemType.FILE_UPLOAD) {
    base.type = "FILE_UPLOAD";
    base.accept = ".pdf";
    base.maxSizeMB = CONFIG_DEFAULTS.MAX_PDF_SIZE_BYTES / (1024 * 1024);
    try {
      // FileUploadItem does not always expose asFileUploadItem in older Apps Script runtimes
      base.required = typeof item.isRequired === "function" ? item.isRequired() : false;
    } catch (e) {
      base.required = false;
    }
    return base;
  }

  if (type === FormApp.ItemType.TEXT) {
    var textItem = item.asTextItem();
    base.required = textItem.isRequired();
    if (isPdfMarker) {
      base.type = "FILE_UPLOAD";
      base.helpText = base.helpText.replace(/\[file:pdf\]/ig, "").trim();
      base.accept = ".pdf";
      base.maxSizeMB = CONFIG_DEFAULTS.MAX_PDF_SIZE_BYTES / (1024 * 1024);
      return base;
    }
    base.type = "TEXT";
    base.inputType = /email/i.test(base.title) ? "email" : "text";
    return base;
  }

  if (type === FormApp.ItemType.PARAGRAPH_TEXT) {
    var paraItem = item.asParagraphTextItem();
    base.type = "PARAGRAPH_TEXT";
    base.required = paraItem.isRequired();
    return base;
  }

  if (type === FormApp.ItemType.MULTIPLE_CHOICE) {
    var mcItem = item.asMultipleChoiceItem();
    base.type = "MULTIPLE_CHOICE";
    base.required = mcItem.isRequired();
    base.hasOtherOption = mcItem.hasOtherOption();
    base.choices = serializeChoices(mcItem.getChoices(), pageBreakIdToPageId);
    return base;
  }

  if (type === FormApp.ItemType.CHECKBOX) {
    var cbItem = item.asCheckboxItem();
    base.type = "CHECKBOX";
    base.required = cbItem.isRequired();
    base.hasOtherOption = cbItem.hasOtherOption();
    base.choices = serializeChoices(cbItem.getChoices(), pageBreakIdToPageId);
    return base;
  }

  if (type === FormApp.ItemType.LIST) {
    var listItem = item.asListItem();
    base.type = "LIST";
    base.required = listItem.isRequired();
    base.choices = serializeChoices(listItem.getChoices(), pageBreakIdToPageId);
    return base;
  }

  if (type === FormApp.ItemType.SCALE) {
    var scaleItem = item.asScaleItem();
    base.type = "SCALE";
    base.required = scaleItem.isRequired();
    base.lowerBound = scaleItem.getLowerBound();
    base.upperBound = scaleItem.getUpperBound();
    base.leftLabel = scaleItem.getLeftLabel() || "";
    base.rightLabel = scaleItem.getRightLabel() || "";
    return base;
  }

  if (type === FormApp.ItemType.DATE) {
    var dateItem = item.asDateItem();
    base.type = "DATE";
    base.required = dateItem.isRequired();
    return base;
  }

  if (type === FormApp.ItemType.TIME) {
    var timeItem = item.asTimeItem();
    base.type = "TIME";
    base.required = timeItem.isRequired();
    return base;
  }

  if (type === FormApp.ItemType.SECTION_HEADER) {
    base.type = "SECTION_HEADER";
    return base;
  }

  // Unsupported decorative items (IMAGE, VIDEO, etc.) are safely skipped
  return null;
}

function serializeChoices(choices, pageBreakIdToPageId) {
  var result = [];
  for (var i = 0; i < choices.length; i++) {
    var c = choices[i];
    var navType = null;
    var gotoPageId = null;
    try {
      navType = safeEnumName(c.getPageNavigationType(), null);
      var target = c.getGotoPage();
      if (target) {
        gotoPageId = pageBreakIdToPageId[String(target.getId())] || null;
      }
    } catch (e) {
      // Checkbox choices do not support page navigation
    }
    result.push({
      value: c.getValue(),
      pageNavigationType: navType,
      gotoPageId: gotoPageId
    });
  }
  return result;
}

// ============================================================
// Submission Handling (Sheet + Drive PDF Upload)
// ============================================================

function handleSubmit(payload) {
  var formId = resolveFormId(payload.form || payload.formId);
  var schema = getFormSchema(formId, false);
  var answers = payload.answers || {};
  var files = payload.files || {};
  var position = String(payload.position || "").trim();
  var project = String(payload.project || "").trim();
  var draftToken = String(payload.draftToken || "").trim();

  var questionItems = flattenQuestionItems(schema);

  // Validate required questions (only for questions on visited pages if provided, else all pages)
  var visitedPageIds = Array.isArray(payload.visitedPageIds) ? payload.visitedPageIds : null;
  validateRequiredAnswers(schema, answers, files, visitedPageIds);

  // Extract applicant name for clean Drive filenames
  var applicantName = extractApplicantName(questionItems, answers);

  // Upload any attached PDFs to Google Drive before acquiring the Sheet lock
  var uploadedFileUrls = {};
  for (var i = 0; i < questionItems.length; i++) {
    var q = questionItems[i];
    if (q.type !== "FILE_UPLOAD") continue;
    var filePayload = files[q.id];
    if (filePayload && filePayload.dataBase64) {
      uploadedFileUrls[q.id] = savePdfToDrive(filePayload, applicantName, q.title);
    }
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(15000);

  try {
    var spreadsheet = getDestinationSpreadsheet(formId);
    var sheet = getResponseSheet(spreadsheet);

    // Ensure header row has Timestamp, Position, Project, and every question title in order
    var headers = ensureResponseHeaders(sheet, questionItems);

    var timestamp = new Date();
    var rowMap = {
      "Timestamp": timestamp,
      "Position": position,
      "Project": project
    };

    for (var j = 0; j < questionItems.length; j++) {
      var item = questionItems[j];
      var colName = item.title || ("Question " + item.id);
      if (item.type === "FILE_UPLOAD") {
        rowMap[colName] = uploadedFileUrls[item.id] || "";
      } else {
        rowMap[colName] = formatAnswerForSheet(answers[item.id]);
      }
    }

    var rowValues = [];
    for (var h = 0; h < headers.length; h++) {
      rowValues.push(rowMap.hasOwnProperty(headers[h]) ? rowMap[headers[h]] : "");
    }

    sheet.appendRow(rowValues);

    if (draftToken && draftToken.length >= CONFIG_DEFAULTS.MIN_TOKEN_LENGTH) {
      deleteDraftRowLocked(spreadsheet, draftToken);
    }

    return {
      ok: true,
      submissionId: Utilities.getUuid(),
      submittedAt: timestamp.toISOString()
    };
  } finally {
    lock.releaseLock();
  }
}

function savePdfToDrive(filePayload, applicantName, questionTitle) {
  var folderId = getProp("DRIVE_FOLDER_ID");
  if (!folderId) {
    throw new Error("Server misconfiguration: DRIVE_FOLDER_ID Script Property is not set.");
  }

  var originalName = String(filePayload.name || "upload.pdf").trim();
  if (!/\.pdf$/i.test(originalName)) {
    throw new Error("Only PDF files are allowed (" + originalName + ").");
  }

  var rawBase64 = String(filePayload.dataBase64 || "");
  // Strip optional data URI prefix
  var commaIdx = rawBase64.indexOf(",");
  if (commaIdx !== -1) {
    rawBase64 = rawBase64.slice(commaIdx + 1);
  }

  var bytes = Utilities.base64Decode(rawBase64);
  if (bytes.length === 0) {
    throw new Error("Uploaded PDF file is empty.");
  }
  if (bytes.length > CONFIG_DEFAULTS.MAX_PDF_SIZE_BYTES) {
    throw new Error("PDF exceeds maximum allowed size of " + (CONFIG_DEFAULTS.MAX_PDF_SIZE_BYTES / (1024 * 1024)) + " MB.");
  }

  // Verify %PDF- magic header (0x25 0x50 0x44 0x46 0x2D)
  if (
    bytes.length < 5 ||
    bytes[0] !== 37 || bytes[1] !== 80 || bytes[2] !== 68 || bytes[3] !== 70 || bytes[4] !== 45
  ) {
    throw new Error("Uploaded file is not a valid PDF document.");
  }

  var dateStamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone() || "UTC", "yyyy-MM-dd_HHmm");
  var safeApplicant = sanitizeFilename(applicantName || "Applicant");
  var safeField = sanitizeFilename(questionTitle || "Document");
  var fileName = dateStamp + "_" + safeApplicant + "_" + safeField + ".pdf";

  var blob = Utilities.newBlob(bytes, "application/pdf", fileName);
  var folder = DriveApp.getFolderById(folderId);
  var file = folder.createFile(blob);

  return file.getUrl();
}

// ============================================================
// Save & Continue Later (Drafts)
// ============================================================

function handleSaveDraft(payload) {
  var formId = resolveFormId(payload.form || payload.formId);
  var answers = payload.answers || {};
  var position = String(payload.position || "").trim();
  var project = String(payload.project || "").trim();
  var email = String(payload.email || "").trim();
  var currentPageIndex = Number(payload.currentPageIndex || 0);
  var sendEmail = Boolean(payload.sendEmail);
  var existingToken = String(payload.token || "").trim();

  var lock = LockService.getScriptLock();
  lock.waitLock(15000);

  var token;
  var updatedAt = new Date().toISOString();

  try {
    var spreadsheet = getDestinationSpreadsheet(formId);
    var draftsSheet = getOrCreateDraftsSheet(spreadsheet);
    var data = draftsSheet.getDataRange().getValues();

    var answersJson = JSON.stringify(answers);
    if (answersJson.length > 45000) {
      throw new Error("Draft answers exceed storage limit.");
    }

    var existingRowIndex = -1;
    if (existingToken && existingToken.length >= CONFIG_DEFAULTS.MIN_TOKEN_LENGTH) {
      for (var r = 1; r < data.length; r++) {
        if (String(data[r][0]) === existingToken) {
          existingRowIndex = r + 1;
          break;
        }
      }
    }

    if (existingRowIndex !== -1) {
      token = existingToken;
      draftsSheet.getRange(existingRowIndex, 1, 1, 8).setValues([
        [token, formId, position, project, email, currentPageIndex, answersJson, updatedAt]
      ]);
    } else {
      token = Utilities.getUuid() + "-" + Utilities.getUuid();
      draftsSheet.appendRow([token, formId, position, project, email, currentPageIndex, answersJson, updatedAt]);
    }
  } finally {
    lock.releaseLock();
  }

  var resumeUrl = buildResumeUrl(formId, position, project, token);
  var emailSent = false;
  var emailWarning = null;

  if (sendEmail && email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    try {
      var remainingQuota = MailApp.getRemainingDailyQuota();
      if (remainingQuota > 0) {
        var subject = "Your saved UBC Open Robotics application" + (position ? " (" + position + ")" : "");
        var body =
          "Hi,\n\n" +
          "You saved your UBC Open Robotics application" + (position ? " for " + position : "") + ".\n\n" +
          "Use this private link to pick up where you left off (valid for " + CONFIG_DEFAULTS.DRAFT_EXPIRY_DAYS + " days):\n" +
          resumeUrl + "\n\n" +
          "Note: Any PDF files will need to be re-attached before submitting.\n" +
          "Anyone with this link can view your draft, so please don't forward it.\n\n" +
          "— UBC Open Robotics";
        MailApp.sendEmail(email, subject, body);
        emailSent = true;
      } else {
        emailWarning = "Daily email quota reached, so we couldn't email the link. Copy the resume link shown below instead.";
      }
    } catch (mailErr) {
      emailWarning = "Draft saved, but emailing failed (" + mailErr.message + "). Copy the resume link shown below instead.";
    }
  }

  return {
    ok: true,
    token: token,
    resumeUrl: resumeUrl,
    emailSent: emailSent,
    emailWarning: emailWarning,
    updatedAt: updatedAt
  };
}

function handleLoadDraft(params) {
  var token = String(params.token || "").trim();
  if (!token || token.length < CONFIG_DEFAULTS.MIN_TOKEN_LENGTH) {
    throw new Error("Invalid or missing draft token.");
  }

  var formId = resolveFormId(params.form || params.formId);
  var spreadsheet = getDestinationSpreadsheet(formId);
  var draftsSheet = getOrCreateDraftsSheet(spreadsheet);
  var data = draftsSheet.getDataRange().getValues();

  var maxAgeMs = CONFIG_DEFAULTS.DRAFT_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
  var nowMs = Date.now();

  for (var r = 1; r < data.length; r++) {
    if (String(data[r][0]) === token) {
      var updatedAt = data[r][7];
      var updatedMs = updatedAt ? new Date(updatedAt).getTime() : nowMs;
      if (nowMs - updatedMs > maxAgeMs) {
        throw new Error("This draft link has expired.");
      }

      return {
        ok: true,
        draft: {
          token: token,
          formId: String(data[r][1] || formId),
          position: String(data[r][2] || ""),
          project: String(data[r][3] || ""),
          email: String(data[r][4] || ""),
          currentPageIndex: Number(data[r][5] || 0),
          answers: JSON.parse(String(data[r][6] || "{}")),
          updatedAt: updatedAt ? new Date(updatedAt).toISOString() : null
        }
      };
    }
  }

  throw new Error("Draft not found or already submitted.");
}

/**
 * Attach this function to a daily time-driven trigger in Apps Script
 * (Triggers -> Add Trigger -> cleanupExpiredDrafts -> Time-driven -> Day timer)
 * to automatically purge drafts older than 30 days.
 */
function cleanupExpiredDrafts() {
  var formId = resolveFormId(null);
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    var spreadsheet = getDestinationSpreadsheet(formId);
    var draftsSheet = getOrCreateDraftsSheet(spreadsheet);
    var data = draftsSheet.getDataRange().getValues();
    var cutoffMs = Date.now() - CONFIG_DEFAULTS.DRAFT_EXPIRY_DAYS * 24 * 60 * 60 * 1000;

    for (var r = data.length - 1; r >= 1; r--) {
      var updatedAt = data[r][7];
      var updatedMs = updatedAt ? new Date(updatedAt).getTime() : 0;
      if (updatedMs && updatedMs < cutoffMs) {
        draftsSheet.deleteRow(r + 1);
      }
    }
  } finally {
    lock.releaseLock();
  }
}

// ============================================================
// Helpers
// ============================================================

function resolveFormId(rawInput) {
  var defaultFormId = getProp("FORM_ID");
  var candidate = extractFormIdFromInput(rawInput);

  if (!candidate) {
    if (!defaultFormId) {
      throw new Error("Server misconfiguration: FORM_ID Script Property is not set.");
    }
    return defaultFormId;
  }

  if (candidate === defaultFormId) {
    return candidate;
  }

  var allowlistRaw = getProp("ALLOWED_FORM_IDS");
  if (allowlistRaw) {
    var allowed = allowlistRaw.split(",").map(function (s) { return s.trim(); });
    if (allowed.indexOf(candidate) !== -1) {
      return candidate;
    }
  }

  // Fallback to default form if the passed link was a public responder URL (/forms/d/e/...) or unregistered
  if (defaultFormId) {
    return defaultFormId;
  }

  throw new Error("Requested form ID is not allowed.");
}

function extractFormIdFromInput(raw) {
  if (!raw) return "";
  var str = String(raw).trim();
  if (!str) return "";

  // Ignore public responder URLs (/forms/d/e/1FAIpQL...) because FormApp.openById requires the edit Form ID
  if (/\/forms\/d\/e\//i.test(str)) {
    return "";
  }

  var urlMatch = str.match(/\/forms\/d\/([a-zA-Z0-9_-]{20,})/);
  if (urlMatch) {
    return urlMatch[1];
  }

  if (/^[a-zA-Z0-9_-]{20,}$/.test(str)) {
    return str;
  }

  return "";
}

function getDestinationSpreadsheet(formId) {
  var sheetId = getProp("SHEET_ID");
  if (sheetId) {
    return SpreadsheetApp.openById(sheetId);
  }
  var form = FormApp.openById(formId);
  var destId = form.getDestinationId();
  if (!destId) {
    throw new Error("No SHEET_ID Script Property set and the Google Form is not linked to a Google Sheet.");
  }
  return SpreadsheetApp.openById(destId);
}

function getResponseSheet(spreadsheet) {
  var tabName = getProp("RESPONSE_SHEET");
  if (tabName) {
    var named = spreadsheet.getSheetByName(tabName);
    if (named) return named;
    return spreadsheet.insertSheet(tabName);
  }
  var sheets = spreadsheet.getSheets();
  var draftsName = getProp("DRAFTS_SHEET") || CONFIG_DEFAULTS.DRAFTS_SHEET;
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName() !== draftsName) {
      return sheets[i];
    }
  }
  return spreadsheet.insertSheet("Responses");
}

function getOrCreateDraftsSheet(spreadsheet) {
  var draftsName = getProp("DRAFTS_SHEET") || CONFIG_DEFAULTS.DRAFTS_SHEET;
  var sheet = spreadsheet.getSheetByName(draftsName);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(draftsName);
    sheet.appendRow(["Token", "Form ID", "Position", "Project", "Email", "Current Page", "Answers JSON", "Updated At"]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function deleteDraftRowLocked(spreadsheet, token) {
  var draftsName = getProp("DRAFTS_SHEET") || CONFIG_DEFAULTS.DRAFTS_SHEET;
  var sheet = spreadsheet.getSheetByName(draftsName);
  if (!sheet) return;
  var data = sheet.getDataRange().getValues();
  for (var r = data.length - 1; r >= 1; r--) {
    if (String(data[r][0]) === token) {
      sheet.deleteRow(r + 1);
    }
  }
}

function ensureResponseHeaders(sheet, questionItems) {
  var expected = ["Timestamp", "Position", "Project"];
  for (var i = 0; i < questionItems.length; i++) {
    expected.push(questionItems[i].title || ("Question " + questionItems[i].id));
  }

  var lastCol = sheet.getLastColumn();
  if (sheet.getLastRow() === 0 || lastCol === 0) {
    sheet.getRange(1, 1, 1, expected.length).setValues([expected]);
    sheet.setFrozenRows(1);
    return expected;
  }

  var existing = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) {
    return String(h || "").trim();
  });

  var added = [];
  for (var j = 0; j < expected.length; j++) {
    if (existing.indexOf(expected[j]) === -1) {
      added.push(expected[j]);
    }
  }

  if (added.length > 0) {
    sheet.getRange(1, existing.length + 1, 1, added.length).setValues([added]);
    existing = existing.concat(added);
  }

  return existing;
}

function flattenQuestionItems(schema) {
  var out = [];
  for (var p = 0; p < schema.pages.length; p++) {
    var pageItems = schema.pages[p].items || [];
    for (var i = 0; i < pageItems.length; i++) {
      if (pageItems[i].type !== "SECTION_HEADER") {
        out.push(pageItems[i]);
      }
    }
  }
  return out;
}

function validateRequiredAnswers(schema, answers, files, visitedPageIds) {
  var missing = [];
  for (var p = 0; p < schema.pages.length; p++) {
    var page = schema.pages[p];
    if (visitedPageIds && visitedPageIds.indexOf(page.id) === -1) {
      continue;
    }
    var items = page.items || [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (!item.required || item.type === "SECTION_HEADER") continue;

      if (item.type === "FILE_UPLOAD") {
        var f = files[item.id];
        if (!f || !f.dataBase64) {
          missing.push(item.title || "File upload");
        }
      } else {
        var val = answers[item.id];
        var empty =
          val === undefined ||
          val === null ||
          (typeof val === "string" && val.trim() === "") ||
          (Array.isArray(val) && val.length === 0);
        if (empty) {
          missing.push(item.title || ("Question " + item.id));
        }
      }
    }
  }

  if (missing.length > 0) {
    throw new Error("Missing required fields: " + missing.join(", "));
  }
}

function extractApplicantName(questionItems, answers) {
  for (var i = 0; i < questionItems.length; i++) {
    if (/name/i.test(questionItems[i].title)) {
      var v = answers[questionItems[i].id];
      if (typeof v === "string" && v.trim()) {
        return v.trim();
      }
    }
  }
  return "Applicant";
}

function formatAnswerForSheet(val) {
  if (val === undefined || val === null) return "";
  if (Array.isArray(val)) return val.join(", ");
  return String(val);
}

function buildResumeUrl(formId, position, project, token) {
  var base = getProp("SITE_APPLY_URL") || CONFIG_DEFAULTS.SITE_APPLY_URL;
  var query = [];
  if (position) query.push("position=" + encodeURIComponent(position));
  if (project) query.push("project=" + encodeURIComponent(project));
  if (formId && formId !== getProp("FORM_ID")) query.push("form=" + encodeURIComponent(formId));
  query.push("draft=" + encodeURIComponent(token));
  return base + (base.indexOf("?") === -1 ? "?" : "&") + query.join("&");
}

function sanitizeFilename(name) {
  return String(name || "")
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48) || "file";
}

function safeEnumName(val, fallback) {
  if (!val) return fallback;
  return String(val);
}

function getProp(key) {
  return PropertiesService.getScriptProperties().getProperty(key) || "";
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Run this once inside the Apps Script editor to verify permissions & Script Properties.
 */
function testSetup() {
  var formId = resolveFormId(null);
  var schema = getFormSchema(formId, true);
  var ss = getDestinationSpreadsheet(formId);
  var folderId = getProp("DRIVE_FOLDER_ID");
  var folderName = folderId ? DriveApp.getFolderById(folderId).getName() : "(NOT SET)";

  Logger.log("Form: %s (%s pages)", schema.title, schema.pages.length);
  Logger.log("Spreadsheet: %s (%s)", ss.getName(), ss.getUrl());
  Logger.log("Drive folder: %s", folderName);
}
