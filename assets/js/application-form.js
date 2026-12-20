/**
 * UBC Open Robotics — Embedded Application Form Client (Issue #68)
 *
 * Fetches dynamic Google Form schemas from a Google Apps Script Web App,
 * renders multi-section forms (with page branching), validates PDF-only uploads,
 * autosaves drafts to localStorage (+ optional email resume links via Apps Script),
 * and submits responses to Google Sheets + Drive via Content-Type: text/plain POST.
 */
(function () {
  "use strict";

  var MAX_PDF_BYTES = 5 * 1024 * 1024; // 5 MB default cap
  var STORAGE_PREFIX = "opbots_apply_draft_v1_";

  // Fallback sample schema used when application-form-api-url is not configured yet (or ?demo=1)
  var DEMO_SCHEMA = {
    formId: "demo",
    title: "UBC Open Robotics Application",
    description: "Tell us a bit about yourself and your technical interests.",
    pages: [
      {
        id: "page_0",
        title: "General Questions",
        description: "Basic information and resume upload.",
        pageNavigationType: "CONTINUE",
        gotoPageId: null,
        items: [
          {
            id: "demo_name",
            type: "TEXT",
            inputType: "text",
            title: "Name",
            helpText: "",
            required: true
          },
          {
            id: "demo_email",
            type: "TEXT",
            inputType: "email",
            title: "Email Address",
            helpText: "We'll use this to contact you about interviews.",
            required: true
          },
          {
            id: "demo_student_info",
            type: "TEXT",
            inputType: "text",
            title: "Student Info",
            helpText: "Faculty, major, and year standing (e.g., Electrical Engineering, Year 3).",
            required: true
          },
          {
            id: "demo_why_join",
            type: "TEXT",
            inputType: "text",
            title: "Why do you want to join?",
            helpText: "",
            required: true
          },
          {
            id: "demo_resume",
            type: "FILE_UPLOAD",
            title: "File upload",
            helpText: "Upload your resume or portfolio (PDF only, max 5 MB).",
            accept: ".pdf",
            maxSizeMB: 5,
            required: false
          }
        ]
      },
      {
        id: "page_1",
        title: "Technical Questions",
        description: "Help us learn about your skills and experience.",
        pageNavigationType: "SUBMIT",
        gotoPageId: null,
        items: [
          {
            id: "demo_tech_1",
            type: "PARAGRAPH_TEXT",
            title: "Technical question 1",
            helpText: "Describe a robotics, software, mechanical, or electrical project you have worked on.",
            required: true
          },
          {
            id: "demo_mc_1",
            type: "MULTIPLE_CHOICE",
            title: "Multiple choice question",
            helpText: "",
            required: true,
            hasOtherOption: false,
            choices: [
              { value: "Option A", pageNavigationType: null, gotoPageId: null },
              { value: "Option B", pageNavigationType: null, gotoPageId: null },
              { value: "Option C", pageNavigationType: null, gotoPageId: null }
            ]
          }
        ]
      }
    ]
  };

  // State
  var state = {
    apiUrl: "",
    demoMode: false,
    position: "",
    project: "",
    formParam: "",
    fallbackUrl: "",
    draftToken: "",
    schema: null,
    answers: {},
    files: {}, // itemId -> { name, size, mimeType, dataBase64 }
    currentPageIndex: 0,
    pageHistory: [0], // tracks visited page indices for accurate Back & branching
    isSubmitting: false
  };

  // DOM refs
  var els = {};

  function cacheDom() {
    els.positionBadges = document.getElementById("apply-position-badges");
    els.formTitle = document.getElementById("apply-form-title");
    els.formDescription = document.getElementById("apply-form-description");
    els.demoBanner = document.getElementById("apply-demo-banner");
    els.draftBanner = document.getElementById("apply-draft-banner");
    els.draftBannerText = document.getElementById("apply-draft-banner-text");
    els.clearDraftBtn = document.getElementById("apply-clear-draft-btn");
    els.progressWrap = document.getElementById("apply-progress-wrap");
    els.stepLabel = document.getElementById("apply-step-label");
    els.autosaveStatus = document.getElementById("apply-autosave-status");
    els.progressBar = document.getElementById("apply-progress-bar");
    els.loading = document.getElementById("apply-loading");
    els.errorWrap = document.getElementById("apply-error");
    els.errorMsg = document.getElementById("apply-error-message");
    els.retryBtn = document.getElementById("apply-retry-btn");
    els.fallbackLink = document.getElementById("apply-fallback-link");
    els.form = document.getElementById("apply-form");
    els.sectionHeader = document.getElementById("apply-section-header");
    els.sectionTitle = document.getElementById("apply-section-title");
    els.sectionDesc = document.getElementById("apply-section-desc");
    els.fields = document.getElementById("apply-fields");
    els.submitError = document.getElementById("apply-submit-error");
    els.backBtn = document.getElementById("apply-back-btn");
    els.saveBtn = document.getElementById("apply-save-btn");
    els.continueBtn = document.getElementById("apply-continue-btn");
    els.submitBtn = document.getElementById("apply-submit-btn");
    els.submitLabel = document.getElementById("apply-submit-label");
    els.submitSpinner = document.getElementById("apply-submit-spinner");
    els.successWrap = document.getElementById("apply-success");
    els.successMsg = document.getElementById("apply-success-message");
    // Save modal
    els.saveModal = document.getElementById("apply-save-modal");
    els.saveModalClose = document.getElementById("apply-save-modal-close");
    els.saveModalDone = document.getElementById("apply-save-modal-done");
    els.draftEmail = document.getElementById("apply-draft-email");
    els.saveModalStatus = document.getElementById("apply-save-modal-status");
    els.resumeLinkWrap = document.getElementById("apply-resume-link-wrap");
    els.resumeLinkInput = document.getElementById("apply-resume-link-input");
    els.copyLinkBtn = document.getElementById("apply-copy-link-btn");
    els.saveRemoteBtn = document.getElementById("apply-save-remote-btn");
  }

  function init() {
    cacheDom();
    var cfg = window.OPBOTS_APPLICATION_CONFIG || {};
    var params = new URLSearchParams(window.location.search);

    state.apiUrl = (cfg.apiUrl || "").trim();
    state.position = (params.get("position") || "").trim();
    state.project = (params.get("project") || "").trim();
    state.formParam = (params.get("form") || params.get("formId") || "").trim();
    state.fallbackUrl = (params.get("fallback") || "").trim();
    state.draftToken = (params.get("draft") || "").trim();
    state.demoMode = params.get("demo") === "1" || !state.apiUrl;

    renderPositionBadges();
    bindEvents();
    loadApplication();
  }

  function bindEvents() {
    els.retryBtn.addEventListener("click", function () {
      loadApplication();
    });

    els.backBtn.addEventListener("click", handleBack);
    els.continueBtn.addEventListener("click", handleContinue);
    els.form.addEventListener("submit", handleSubmit);

    els.saveBtn.addEventListener("click", openSaveModal);
    els.saveModalClose.addEventListener("click", closeSaveModal);
    els.saveModalDone.addEventListener("click", closeSaveModal);
    els.saveModal.addEventListener("click", function (e) {
      if (e.target === els.saveModal) closeSaveModal();
    });
    els.saveRemoteBtn.addEventListener("click", handleRemoteDraftSave);
    els.copyLinkBtn.addEventListener("click", handleCopyResumeLink);

    els.clearDraftBtn.addEventListener("click", function () {
      clearLocalDraft();
      state.answers = {};
      state.files = {};
      state.draftToken = "";
      state.currentPageIndex = 0;
      state.pageHistory = [0];
      els.draftBanner.classList.add("hidden");
      renderCurrentPage();
    });
  }

  function renderPositionBadges() {
    els.positionBadges.textContent = "";
    if (!state.position && !state.project) {
      els.positionBadges.classList.add("hidden");
      return;
    }
    if (state.position) {
      var posPill = document.createElement("span");
      posPill.className = "inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-200";
      posPill.textContent = "Position: " + state.position;
      els.positionBadges.appendChild(posPill);
    }
    if (state.project) {
      var projPill = document.createElement("span");
      projPill.className = "inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-gray-200 text-gray-800 dark:bg-gray-800 dark:text-gray-200";
      projPill.textContent = "Project: " + state.project;
      els.positionBadges.appendChild(projPill);
    }
    els.positionBadges.classList.remove("hidden");
  }

  // ============================================================
  // Loading Schema & Drafts
  // ============================================================

  function loadApplication() {
    els.loading.classList.remove("hidden");
    els.errorWrap.classList.add("hidden");
    els.form.classList.add("hidden");
    els.successWrap.classList.add("hidden");

    if (state.demoMode) {
      els.demoBanner.classList.remove("hidden");
      state.schema = JSON.parse(JSON.stringify(DEMO_SCHEMA));
      if (state.position) {
        state.schema.title = state.position + " Application";
      }
      finishLoad();
      return;
    }

    var url = state.apiUrl + (state.apiUrl.indexOf("?") === -1 ? "?" : "&") + "action=schema";
    if (state.formParam) {
      url += "&form=" + encodeURIComponent(state.formParam);
    }

    fetch(url, { method: "GET", redirect: "follow" })
      .then(function (res) {
        if (!res.ok) throw new Error("Server returned HTTP " + res.status);
        return res.json();
      })
      .then(function (data) {
        if (!data || !data.ok || !data.schema) {
          throw new Error((data && data.error) || "Invalid schema response from Apps Script.");
        }
        state.schema = data.schema;
        if (state.draftToken) {
          return loadRemoteDraft(state.draftToken);
        }
      })
      .then(function () {
        finishLoad();
      })
      .catch(function (err) {
        showLoadError(err && err.message ? err.message : "Could not reach the application backend.");
      });
  }

  function loadRemoteDraft(token) {
    var url = state.apiUrl + (state.apiUrl.indexOf("?") === -1 ? "?" : "&") +
      "action=loadDraft&token=" + encodeURIComponent(token);
    if (state.formParam) {
      url += "&form=" + encodeURIComponent(state.formParam);
    }

    return fetch(url, { method: "GET", redirect: "follow" })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data && data.ok && data.draft) {
          state.answers = data.draft.answers || {};
          if (data.draft.position && !state.position) {
            state.position = data.draft.position;
            renderPositionBadges();
          }
          if (data.draft.project && !state.project) {
            state.project = data.draft.project;
            renderPositionBadges();
          }
          if (data.draft.email) {
            els.draftEmail.value = data.draft.email;
          }
          var savedIdx = Number(data.draft.currentPageIndex || 0);
          if (savedIdx >= 0 && savedIdx < state.schema.pages.length) {
            state.currentPageIndex = savedIdx;
            state.pageHistory = [];
            for (var i = 0; i <= savedIdx; i++) state.pageHistory.push(i);
          }
          showDraftBanner("Loaded your saved draft from your link. Please re-attach any PDF files before submitting.");
        }
      })
      .catch(function () {
        // Non-fatal: fall back to localStorage draft if available
      });
  }

  function finishLoad() {
    els.loading.classList.add("hidden");
    els.formTitle.textContent = state.schema.title || "Application Form";

    if (state.schema.description) {
      els.formDescription.textContent = state.schema.description;
      els.formDescription.classList.remove("hidden");
    } else {
      els.formDescription.classList.add("hidden");
    }

    // Restore local autosave if no remote draft already populated answers
    if (Object.keys(state.answers).length === 0) {
      restoreLocalDraft();
    }

    els.form.classList.remove("hidden");
    renderCurrentPage();
  }

  function showLoadError(message) {
    els.loading.classList.add("hidden");
    els.errorMsg.textContent = message;
    var fallback = state.fallbackUrl || (/^https?:\/\//i.test(state.formParam) ? state.formParam : "");
    if (fallback) {
      els.fallbackLink.href = fallback;
      els.fallbackLink.classList.remove("hidden");
    } else {
      els.fallbackLink.classList.add("hidden");
    }
    els.errorWrap.classList.remove("hidden");
  }

  // ============================================================
  // Rendering Current Page & Fields
  // ============================================================

  function renderCurrentPage() {
    var pages = state.schema.pages || [];
    var page = pages[state.currentPageIndex];
    if (!page) return;

    // Progress bar
    if (pages.length > 1) {
      els.progressWrap.classList.remove("hidden");
      var pct = Math.round(((state.currentPageIndex + 1) / pages.length) * 100);
      els.progressBar.style.width = pct + "%";
      els.stepLabel.textContent =
        "Step " + (state.currentPageIndex + 1) + " of " + pages.length +
        (page.title ? " — " + page.title : "");
    } else {
      els.progressWrap.classList.add("hidden");
    }

    // Section heading (only show if multi-page and section has distinct title)
    if (pages.length > 1 && page.title) {
      els.sectionTitle.textContent = page.title;
      els.sectionDesc.textContent = page.description || "";
      els.sectionDesc.classList.toggle("hidden", !page.description);
      els.sectionHeader.classList.remove("hidden");
    } else {
      els.sectionHeader.classList.add("hidden");
    }

    // Clear previous fields & errors
    els.fields.textContent = "";
    hideSubmitError();

    var items = page.items || [];
    for (var i = 0; i < items.length; i++) {
      var node = buildFieldNode(items[i]);
      if (node) els.fields.appendChild(node);
    }

    updateNavigationButtons();
  }

  function updateNavigationButtons() {
    var isFirst = state.pageHistory.length <= 1;
    var nextStep = computeNextPageTarget();
    var isFinal = nextStep.type === "SUBMIT";

    els.backBtn.classList.toggle("hidden", isFirst);
    els.continueBtn.classList.toggle("hidden", isFinal);
    els.submitBtn.classList.toggle("hidden", !isFinal);
  }

  function buildFieldNode(item) {
    if (item.type === "SECTION_HEADER") {
      var headerBox = document.createElement("div");
      headerBox.className = "pt-4 border-t border-gray-200 dark:border-gray-800";
      var h3 = document.createElement("h3");
      h3.className = "text-2xl font-semibold text-gray-900 dark:text-white";
      h3.textContent = item.title;
      headerBox.appendChild(h3);
      if (item.helpText) {
        var hp = document.createElement("p");
        hp.className = "mt-1 text-sm text-gray-600 dark:text-gray-400";
        hp.textContent = item.helpText;
        headerBox.appendChild(hp);
      }
      return headerBox;
    }

    var group = document.createElement("div");
    group.className = "apply-field-group";
    group.setAttribute("data-item-id", item.id);

    // Label
    var label = document.createElement("label");
    label.className = "block text-lg md:text-xl font-normal text-gray-900 dark:text-gray-100 mb-2";
    label.htmlFor = "field_" + item.id;
    label.textContent = item.title;
    if (item.required) {
      var req = document.createElement("span");
      req.className = "text-red-500 ml-1";
      req.setAttribute("aria-hidden", "true");
      req.textContent = "*";
      label.appendChild(req);
    }
    group.appendChild(label);

    if (item.helpText) {
      var help = document.createElement("p");
      help.className = "text-xs md:text-sm text-gray-500 dark:text-gray-400 mb-3 -mt-1";
      help.textContent = item.helpText;
      group.appendChild(help);
    }

    var control = null;
    if (item.type === "TEXT" || item.type === "DATE" || item.type === "TIME") {
      control = buildTextInput(item);
    } else if (item.type === "PARAGRAPH_TEXT") {
      control = buildParagraphInput(item);
    } else if (item.type === "MULTIPLE_CHOICE") {
      control = buildChoiceGroup(item, "radio");
    } else if (item.type === "CHECKBOX") {
      control = buildChoiceGroup(item, "checkbox");
    } else if (item.type === "LIST") {
      control = buildSelectInput(item);
    } else if (item.type === "SCALE") {
      control = buildScaleInput(item);
    } else if (item.type === "FILE_UPLOAD") {
      control = buildFileUploadInput(item);
    }

    if (control) group.appendChild(control);

    var errEl = document.createElement("p");
    errEl.className = "apply-field-error hidden mt-2 text-xs font-medium text-red-500";
    errEl.setAttribute("role", "alert");
    group.appendChild(errEl);

    return group;
  }

  function buildTextInput(item) {
    var input = document.createElement("input");
    input.id = "field_" + item.id;
    input.className = "apply-input-line";
    if (item.type === "DATE") {
      input.type = "date";
    } else if (item.type === "TIME") {
      input.type = "time";
    } else {
      input.type = item.inputType === "email" ? "email" : "text";
      input.placeholder = "Insert answer here";
    }
    input.required = Boolean(item.required);
    input.value = state.answers[item.id] || "";

    input.addEventListener("input", function () {
      state.answers[item.id] = input.value;
      clearFieldError(item.id);
      saveLocalDraft();
    });
    return input;
  }

  function buildParagraphInput(item) {
    var ta = document.createElement("textarea");
    ta.id = "field_" + item.id;
    ta.className = "apply-textarea";
    ta.rows = 3;
    ta.placeholder = "Insert answer here";
    ta.required = Boolean(item.required);
    ta.value = state.answers[item.id] || "";

    ta.addEventListener("input", function () {
      state.answers[item.id] = ta.value;
      clearFieldError(item.id);
      saveLocalDraft();
    });
    return ta;
  }

  function buildChoiceGroup(item, mode) {
    var wrap = document.createElement("div");
    wrap.className = "space-y-1.5 mt-2 pl-2";
    var choices = item.choices || [];
    var currentVal = state.answers[item.id];
    var selectedArray = Array.isArray(currentVal) ? currentVal.slice() : [];

    function syncSelectedClasses() {
      var labels = wrap.querySelectorAll(".apply-choice-label");
      for (var k = 0; k < labels.length; k++) {
        var inp = labels[k].querySelector("input");
        labels[k].classList.toggle("is-selected", Boolean(inp && inp.checked));
      }
    }

    for (var i = 0; i < choices.length; i++) {
      (function (choice, idx) {
        var lbl = document.createElement("label");
        lbl.className = "apply-choice-label text-sm md:text-base";

        var input = document.createElement("input");
        input.type = mode;
        input.name = "field_" + item.id;
        input.id = "field_" + item.id + "_" + idx;
        input.value = choice.value;
        input.className = mode === "radio" ? "apply-radio" : "apply-checkbox";

        if (mode === "radio") {
          input.checked = currentVal === choice.value;
        } else {
          input.checked = selectedArray.indexOf(choice.value) !== -1;
        }

        input.addEventListener("change", function () {
          if (mode === "radio") {
            state.answers[item.id] = choice.value;
            updateNavigationButtons();
          } else {
            var arr = Array.isArray(state.answers[item.id]) ? state.answers[item.id].slice() : [];
            var pos = arr.indexOf(choice.value);
            if (input.checked && pos === -1) arr.push(choice.value);
            if (!input.checked && pos !== -1) arr.splice(pos, 1);
            state.answers[item.id] = arr;
          }
          syncSelectedClasses();
          clearFieldError(item.id);
          saveLocalDraft();
        });

        var text = document.createElement("span");
        text.textContent = choice.value;
        lbl.appendChild(input);
        lbl.appendChild(text);
        wrap.appendChild(lbl);
      })(choices[i], i);
    }

    if (item.hasOtherOption) {
      var otherRow = document.createElement("div");
      otherRow.className = "flex items-center gap-3 pt-1";
      var otherInput = document.createElement("input");
      otherInput.type = "text";
      otherInput.placeholder = "Other...";
      otherInput.className = "apply-input-line text-sm";

      if (mode === "radio" && typeof currentVal === "string" && currentVal && !choices.some(function (c) { return c.value === currentVal; })) {
        otherInput.value = currentVal;
      }

      otherInput.addEventListener("input", function () {
        var v = otherInput.value.trim();
        if (mode === "radio") {
          var radios = wrap.querySelectorAll('input[type="radio"]');
          for (var r = 0; r < radios.length; r++) radios[r].checked = false;
          state.answers[item.id] = v;
          syncSelectedClasses();
        } else {
          var baseArr = Array.isArray(state.answers[item.id])
            ? state.answers[item.id].filter(function (x) {
                return choices.some(function (c) { return c.value === x; });
              })
            : [];
          if (v) baseArr.push(v);
          state.answers[item.id] = baseArr;
        }
        clearFieldError(item.id);
        saveLocalDraft();
      });

      otherRow.appendChild(otherInput);
      wrap.appendChild(otherRow);
    }

    syncSelectedClasses();
    return wrap;
  }

  function buildSelectInput(item) {
    var select = document.createElement("select");
    select.id = "field_" + item.id;
    select.className = "apply-select";
    select.required = Boolean(item.required);

    var placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Select an option";
    select.appendChild(placeholder);

    var choices = item.choices || [];
    for (var i = 0; i < choices.length; i++) {
      var opt = document.createElement("option");
      opt.value = choices[i].value;
      opt.textContent = choices[i].value;
      if (state.answers[item.id] === choices[i].value) opt.selected = true;
      select.appendChild(opt);
    }

    select.addEventListener("change", function () {
      state.answers[item.id] = select.value;
      updateNavigationButtons();
      clearFieldError(item.id);
      saveLocalDraft();
    });
    return select;
  }

  function buildScaleInput(item) {
    var wrap = document.createElement("div");
    wrap.className = "flex flex-wrap items-center gap-4 mt-3";
    var low = Number(item.lowerBound != null ? item.lowerBound : 1);
    var high = Number(item.upperBound != null ? item.upperBound : 5);

    if (item.leftLabel) {
      var left = document.createElement("span");
      left.className = "text-xs text-gray-500 dark:text-gray-400";
      left.textContent = item.leftLabel;
      wrap.appendChild(left);
    }

    for (var n = low; n <= high; n++) {
      (function (val) {
        var lbl = document.createElement("label");
        lbl.className = "flex flex-col items-center gap-1 cursor-pointer text-sm";
        var num = document.createElement("span");
        num.textContent = String(val);
        var radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "field_" + item.id;
        radio.value = String(val);
        radio.className = "apply-radio";
        radio.checked = String(state.answers[item.id]) === String(val);
        radio.addEventListener("change", function () {
          state.answers[item.id] = String(val);
          clearFieldError(item.id);
          saveLocalDraft();
        });
        lbl.appendChild(num);
        lbl.appendChild(radio);
        wrap.appendChild(lbl);
      })(n);
    }

    if (item.rightLabel) {
      var right = document.createElement("span");
      right.className = "text-xs text-gray-500 dark:text-gray-400";
      right.textContent = item.rightLabel;
      wrap.appendChild(right);
    }

    return wrap;
  }

  function buildFileUploadInput(item) {
    var container = document.createElement("div");
    var maxBytes = (item.maxSizeMB || 5) * 1024 * 1024;

    var hiddenInput = document.createElement("input");
    hiddenInput.type = "file";
    hiddenInput.id = "field_" + item.id;
    hiddenInput.accept = ".pdf,application/pdf";
    hiddenInput.className = "hidden";

    var dropzone = document.createElement("div");
    dropzone.className = "apply-dropzone";
    dropzone.tabIndex = 0;
    dropzone.setAttribute("role", "button");
    dropzone.setAttribute("aria-label", "Browse PDF files or drag and drop here");

    var iconWrap = document.createElement("div");
    iconWrap.className = "text-gray-500 dark:text-gray-400 mb-2";
    iconWrap.innerHTML =
      '<svg class="w-11 h-11" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24">' +
      '<path stroke-linecap="round" stroke-linejoin="round" d="M12 16.5V9.75m0 0l3 3m-3-3l-3 3M6.75 19.5a4.5 4.5 0 01-1.41-8.775 5.25 5.25 0 0110.233-2.33 3 3 0 013.758 3.848A3.752 3.752 0 0118 19.5H6.75z" />' +
      "</svg>";

    var primaryText = document.createElement("p");
    primaryText.className = "text-base font-medium text-gray-700 dark:text-gray-300";
    primaryText.textContent = "Browse files";

    var subText = document.createElement("p");
    subText.className = "text-xs text-gray-500 dark:text-gray-400 mt-1";
    subText.textContent = "Drag and drop files here (PDF only, max " + (item.maxSizeMB || 5) + " MB)";

    var selectedBox = document.createElement("div");
    selectedBox.className = "hidden mt-4 flex items-center gap-3 px-4 py-2 rounded-md bg-gray-100 dark:bg-gray-800 border border-gray-200 dark:border-gray-700 text-sm";

    var fileNameSpan = document.createElement("span");
    fileNameSpan.className = "font-medium text-gray-900 dark:text-gray-100 truncate max-w-xs";

    var removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "text-xs font-semibold text-red-600 dark:text-red-400 hover:underline";
    removeBtn.textContent = "Remove";
    removeBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      delete state.files[item.id];
      hiddenInput.value = "";
      renderFileState();
    });

    selectedBox.appendChild(fileNameSpan);
    selectedBox.appendChild(removeBtn);

    dropzone.appendChild(iconWrap);
    dropzone.appendChild(primaryText);
    dropzone.appendChild(subText);
    dropzone.appendChild(selectedBox);

    function renderFileState() {
      var f = state.files[item.id];
      if (f) {
        fileNameSpan.textContent = f.name + " (" + formatBytes(f.size) + ")";
        selectedBox.classList.remove("hidden");
        primaryText.textContent = "Click or drop to replace PDF";
      } else {
        selectedBox.classList.add("hidden");
        primaryText.textContent = "Browse files";
      }
    }

    function processFile(file) {
      if (!file) return;
      clearFieldError(item.id);

      if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
        setFieldError(item.id, "Only PDF (.pdf) files are allowed.");
        return;
      }
      if (file.size === 0) {
        setFieldError(item.id, "The selected PDF file is empty.");
        return;
      }
      if (file.size > maxBytes) {
        setFieldError(item.id, "File is too large (" + formatBytes(file.size) + "). Maximum allowed size is " + (item.maxSizeMB || 5) + " MB.");
        return;
      }

      // Verify %PDF- header bytes before accepting
      var headerReader = new FileReader();
      headerReader.onload = function () {
        var bytes = new Uint8Array(headerReader.result);
        var isPdf =
          bytes.length >= 5 &&
          bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
        if (!isPdf) {
          setFieldError(item.id, "This file does not appear to be a valid PDF document.");
          return;
        }

        var dataReader = new FileReader();
        dataReader.onload = function () {
          state.files[item.id] = {
            name: file.name,
            size: file.size,
            mimeType: "application/pdf",
            dataBase64: dataReader.result
          };
          renderFileState();
        };
        dataReader.onerror = function () {
          setFieldError(item.id, "Could not read the selected file. Please try again.");
        };
        dataReader.readAsDataURL(file);
      };
      headerReader.readAsArrayBuffer(file.slice(0, 5));
    }

    dropzone.addEventListener("click", function () { hiddenInput.click(); });
    dropzone.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        hiddenInput.click();
      }
    });
    hiddenInput.addEventListener("change", function () {
      if (hiddenInput.files && hiddenInput.files[0]) {
        processFile(hiddenInput.files[0]);
      }
    });

    dropzone.addEventListener("dragover", function (e) {
      e.preventDefault();
      dropzone.classList.add("is-dragover");
    });
    dropzone.addEventListener("dragleave", function () {
      dropzone.classList.remove("is-dragover");
    });
    dropzone.addEventListener("drop", function (e) {
      e.preventDefault();
      dropzone.classList.remove("is-dragover");
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
        processFile(e.dataTransfer.files[0]);
      }
    });

    renderFileState();
    container.appendChild(hiddenInput);
    container.appendChild(dropzone);
    return container;
  }

  // ============================================================
  // Multi-Step Navigation & Section Branching
  // ============================================================

  function computeNextPageTarget() {
    var pages = state.schema.pages || [];
    var page = pages[state.currentPageIndex];
    if (!page) return { type: "SUBMIT" };

    // 1. Check choice-level branching on MULTIPLE_CHOICE / LIST items
    var items = page.items || [];
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if ((item.type === "MULTIPLE_CHOICE" || item.type === "LIST") && item.choices) {
        var selected = state.answers[item.id];
        if (!selected) continue;
        for (var c = 0; c < item.choices.length; c++) {
          var ch = item.choices[c];
          if (ch.value === selected && ch.pageNavigationType) {
            if (ch.pageNavigationType === "SUBMIT") return { type: "SUBMIT" };
            if (ch.pageNavigationType === "GO_TO_PAGE" && ch.gotoPageId) {
              var targetIdx = findPageIndexById(ch.gotoPageId);
              if (targetIdx !== -1) return { type: "PAGE", index: targetIdx };
            }
          }
        }
      }
    }

    // 2. Check page-level navigation
    if (page.pageNavigationType === "SUBMIT") {
      return { type: "SUBMIT" };
    }
    if (page.pageNavigationType === "GO_TO_PAGE" && page.gotoPageId) {
      var idx = findPageIndexById(page.gotoPageId);
      if (idx !== -1) return { type: "PAGE", index: idx };
    }

    // 3. Default sequential next page
    if (state.currentPageIndex + 1 < pages.length) {
      return { type: "PAGE", index: state.currentPageIndex + 1 };
    }
    return { type: "SUBMIT" };
  }

  function findPageIndexById(pageId) {
    var pages = state.schema.pages || [];
    for (var i = 0; i < pages.length; i++) {
      if (pages[i].id === pageId) return i;
    }
    return -1;
  }

  function handleBack() {
    if (state.pageHistory.length <= 1) return;
    state.pageHistory.pop();
    state.currentPageIndex = state.pageHistory[state.pageHistory.length - 1];
    saveLocalDraft();
    renderCurrentPage();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function handleContinue() {
    if (!validateCurrentPage()) return;
    var next = computeNextPageTarget();
    if (next.type === "PAGE") {
      state.currentPageIndex = next.index;
      state.pageHistory.push(next.index);
      saveLocalDraft();
      renderCurrentPage();
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  // ============================================================
  // Validation
  // ============================================================

  function validateCurrentPage() {
    var page = state.schema.pages[state.currentPageIndex];
    if (!page) return true;

    var firstErrorGroup = null;
    var items = page.items || [];

    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      if (item.type === "SECTION_HEADER") continue;

      clearFieldError(item.id);

      if (item.type === "FILE_UPLOAD") {
        if (item.required && !state.files[item.id]) {
          setFieldError(item.id, "Please upload a PDF file.");
          if (!firstErrorGroup) firstErrorGroup = getFieldGroup(item.id);
        }
        continue;
      }

      var val = state.answers[item.id];
      var isEmpty =
        val === undefined ||
        val === null ||
        (typeof val === "string" && val.trim() === "") ||
        (Array.isArray(val) && val.length === 0);

      if (item.required && isEmpty) {
        setFieldError(item.id, "This field is required.");
        if (!firstErrorGroup) firstErrorGroup = getFieldGroup(item.id);
        continue;
      }

      if (!isEmpty && item.type === "TEXT" && item.inputType === "email") {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(val).trim())) {
          setFieldError(item.id, "Please enter a valid email address.");
          if (!firstErrorGroup) firstErrorGroup = getFieldGroup(item.id);
        }
      }
    }

    if (firstErrorGroup) {
      firstErrorGroup.scrollIntoView({ behavior: "smooth", block: "center" });
      return false;
    }
    return true;
  }

  function getFieldGroup(itemId) {
    return els.fields.querySelector('[data-item-id="' + itemId + '"]');
  }

  function setFieldError(itemId, msg) {
    var group = getFieldGroup(itemId);
    if (!group) return;
    group.classList.add("has-error");
    var err = group.querySelector(".apply-field-error");
    if (err) {
      err.textContent = msg;
      err.classList.remove("hidden");
    }
  }

  function clearFieldError(itemId) {
    var group = getFieldGroup(itemId);
    if (!group) return;
    group.classList.remove("has-error");
    var err = group.querySelector(".apply-field-error");
    if (err) {
      err.textContent = "";
      err.classList.add("hidden");
    }
  }

  // ============================================================
  // Submission
  // ============================================================

  function handleSubmit(e) {
    e.preventDefault();
    if (state.isSubmitting) return;
    if (!validateCurrentPage()) return;

    hideSubmitError();

    if (state.demoMode) {
      clearLocalDraft();
      showSuccess("Preview submission succeeded! Once the Google Apps Script Web App URL is set in _data/info.yml, real submissions will be written to your linked Google Sheet and PDFs uploaded to Google Drive.");
      return;
    }

    setSubmitting(true);

    var visitedPageIds = state.pageHistory.map(function (idx) {
      return state.schema.pages[idx] ? state.schema.pages[idx].id : null;
    }).filter(Boolean);

    var payload = {
      action: "submit",
      formId: state.schema.formId,
      position: state.position,
      project: state.project,
      draftToken: state.draftToken || "",
      visitedPageIds: visitedPageIds,
      answers: state.answers,
      files: state.files
    };

    // Important: send as text/plain so Apps Script does not fail on CORS preflight
    fetch(state.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      redirect: "follow",
      body: JSON.stringify(payload)
    })
      .then(function (res) {
        if (!res.ok) throw new Error("Server returned HTTP " + res.status);
        return res.json();
      })
      .then(function (data) {
        if (!data || !data.ok) {
          throw new Error((data && data.error) || "Submission failed. Please try again.");
        }
        clearLocalDraft();
        showSuccess(
          "Thank you for applying" +
          (state.position ? " for " + state.position : "") +
          "! Your responses have been recorded and our team will be in touch."
        );
      })
      .catch(function (err) {
        showSubmitError(err && err.message ? err.message : "Could not submit your application. Please try again.");
      })
      .finally(function () {
        setSubmitting(false);
      });
  }

  function setSubmitting(active) {
    state.isSubmitting = active;
    els.submitBtn.disabled = active;
    els.backBtn.disabled = active;
    els.saveBtn.disabled = active;
    els.submitLabel.textContent = active ? "Submitting..." : "Submit";
    els.submitSpinner.classList.toggle("hidden", !active);
  }

  function showSubmitError(msg) {
    els.submitError.textContent = msg;
    els.submitError.classList.remove("hidden");
  }

  function hideSubmitError() {
    els.submitError.textContent = "";
    els.submitError.classList.add("hidden");
  }

  function showSuccess(msg) {
    els.form.classList.add("hidden");
    els.progressWrap.classList.add("hidden");
    els.draftBanner.classList.add("hidden");
    els.successMsg.textContent = msg;
    els.successWrap.classList.remove("hidden");
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  // ============================================================
  // Local Autosave & Remote Save-and-Email Drafts
  // ============================================================

  function getStorageKey() {
    var formKey = (state.schema && state.schema.formId) || state.formParam || "default";
    return STORAGE_PREFIX + formKey + "_" + (state.position || "general");
  }

  function saveLocalDraft() {
    try {
      var record = {
        answers: state.answers,
        currentPageIndex: state.currentPageIndex,
        pageHistory: state.pageHistory,
        draftToken: state.draftToken,
        updatedAt: new Date().toISOString()
      };
      localStorage.setItem(getStorageKey(), JSON.stringify(record));
      if (els.autosaveStatus) {
        els.autosaveStatus.textContent = "Saved locally";
      }
    } catch (e) {
      // Ignore storage quota or private-browsing errors
    }
  }

  function restoreLocalDraft() {
    try {
      var raw = localStorage.getItem(getStorageKey());
      if (!raw) return;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.answers || Object.keys(parsed.answers).length === 0) return;

      state.answers = parsed.answers;
      if (parsed.draftToken) state.draftToken = parsed.draftToken;
      if (typeof parsed.currentPageIndex === "number" && parsed.currentPageIndex < state.schema.pages.length) {
        state.currentPageIndex = parsed.currentPageIndex;
      }
      if (Array.isArray(parsed.pageHistory) && parsed.pageHistory.length > 0) {
        state.pageHistory = parsed.pageHistory;
      }
      showDraftBanner("Restored your saved answers from this browser.");
    } catch (e) {
      // Ignore malformed localStorage
    }
  }

  function clearLocalDraft() {
    try {
      localStorage.removeItem(getStorageKey());
    } catch (e) {}
  }

  function showDraftBanner(text) {
    els.draftBannerText.textContent = text;
    els.draftBanner.classList.remove("hidden");
  }

  function openSaveModal() {
    saveLocalDraft();
    els.saveModalStatus.classList.add("hidden");
    els.resumeLinkWrap.classList.add("hidden");

    // Pre-fill email if the user already entered one in the form
    if (!els.draftEmail.value) {
      var detectedEmail = findEmailInAnswers();
      if (detectedEmail) els.draftEmail.value = detectedEmail;
    }

    if (state.demoMode) {
      els.saveRemoteBtn.disabled = true;
      els.saveRemoteBtn.classList.add("opacity-50", "cursor-not-allowed");
      showSaveModalStatus(
        "Answers saved in this browser! Email resume links activate once the Apps Script Web App URL is configured.",
        "info"
      );
    } else {
      els.saveRemoteBtn.disabled = false;
      els.saveRemoteBtn.classList.remove("opacity-50", "cursor-not-allowed");
    }

    els.saveModal.classList.remove("hidden");
  }

  function closeSaveModal() {
    els.saveModal.classList.add("hidden");
  }

  function handleRemoteDraftSave() {
    if (state.demoMode) return;
    var email = els.draftEmail.value.trim();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showSaveModalStatus("Please enter a valid email address (or leave it blank to just generate a link).", "error");
      return;
    }

    els.saveRemoteBtn.disabled = true;
    els.saveRemoteBtn.textContent = "Saving...";

    var payload = {
      action: "saveDraft",
      formId: state.schema.formId,
      position: state.position,
      project: state.project,
      email: email,
      sendEmail: Boolean(email),
      token: state.draftToken || "",
      currentPageIndex: state.currentPageIndex,
      answers: state.answers
    };

    fetch(state.apiUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      redirect: "follow",
      body: JSON.stringify(payload)
    })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (!data || !data.ok) {
          throw new Error((data && data.error) || "Could not save draft.");
        }
        state.draftToken = data.token;
        saveLocalDraft();
        els.resumeLinkInput.value = data.resumeUrl;
        els.resumeLinkWrap.classList.remove("hidden");

        if (data.emailSent) {
          showSaveModalStatus("Draft saved and resume link emailed to " + email + ".", "success");
        } else if (data.emailWarning) {
          showSaveModalStatus(data.emailWarning, "info");
        } else {
          showSaveModalStatus("Draft saved! Copy the private link below to continue on any device.", "success");
        }
      })
      .catch(function (err) {
        showSaveModalStatus(err && err.message ? err.message : "Failed to save draft remotely.", "error");
      })
      .finally(function () {
        els.saveRemoteBtn.disabled = false;
        els.saveRemoteBtn.textContent = "Generate & Email Link";
      });
  }

  function handleCopyResumeLink() {
    var val = els.resumeLinkInput.value;
    if (!val) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(val).then(function () {
        els.copyLinkBtn.textContent = "Copied!";
        setTimeout(function () { els.copyLinkBtn.textContent = "Copy"; }, 1800);
      });
    } else {
      els.resumeLinkInput.select();
      document.execCommand("copy");
    }
  }

  function showSaveModalStatus(msg, kind) {
    els.saveModalStatus.textContent = msg;
    els.saveModalStatus.className = "text-sm mb-4 rounded-md px-3 py-2 ";
    if (kind === "error") {
      els.saveModalStatus.className += "bg-red-50 dark:bg-red-950/40 text-red-700 dark:text-red-300 border border-red-400/50";
    } else if (kind === "success") {
      els.saveModalStatus.className += "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-200 border border-emerald-400/50";
    } else {
      els.saveModalStatus.className += "bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-300";
    }
    els.saveModalStatus.classList.remove("hidden");
  }

  function findEmailInAnswers() {
    var pages = (state.schema && state.schema.pages) || [];
    for (var p = 0; p < pages.length; p++) {
      var items = pages[p].items || [];
      for (var i = 0; i < items.length; i++) {
        if (items[i].inputType === "email" || /email/i.test(items[i].title || "")) {
          var v = state.answers[items[i].id];
          if (typeof v === "string" && v.indexOf("@") !== -1) return v.trim();
        }
      }
    }
    return "";
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / (1024 * 1024)).toFixed(2) + " MB";
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
