(() => {
  "use strict";

  const SETTING_IDS = ["RL", "RH", "TH", "THI"];
  const DEFAULT_TASK = "all";
  const DATE_SORT_KEY = "submitted_at";
  const TASK_IDS = [
    "all",
    "binary_node_classification",
    "multiclass_node_classification",
    "node_regression",
  ];

  const state = {
    payload: null,
    datasetsById: new Map(),
    tasksById: new Map(),
    setting: "RL",
    task: DEFAULT_TASK,
    search: "",
    codeOnly: false,
    hideUnavailable: true,
    sortKey: DATE_SORT_KEY,
    sortDirection: "desc",
    dialogTrigger: null,
    dialogSubmissionId: null,
    queryCodeExplicit: false,
    loading: false,
    loaded: false,
  };

  const elements = {};
  let tableHintFrame = 0;
  let linkedColumnReveal = null;
  let queryReplaceTimer = 0;
  let pendingReplaceUrl = null;
  let lastQueryReplaceWrite = -Infinity;
  let tabGesture = null;

  function cacheElements() {
    elements.settingTabs = document.getElementById("setting-tabs");
    elements.taskTabs = document.getElementById("task-tabs");
    elements.taskGroup = elements.taskTabs.parentElement;
    elements.search = document.getElementById("model-search");
    elements.codeFilter = document.getElementById("code-filter");
    elements.hideUnavailable = document.getElementById("hide-na-filter");
    elements.filterFeedback = document.getElementById("filter-feedback");
    elements.filterStatus = document.getElementById("filter-status");
    elements.resetFilters = document.getElementById("reset-filters");
    elements.mobileDateSort = document.getElementById("mobile-date-sort");
    elements.panel = document.getElementById("leaderboard-panel");
    elements.controls = document.getElementById("leaderboard-controls");
    elements.fallback = document.getElementById("leaderboard-fallback");
    elements.resultSummary = document.getElementById("result-summary");
    elements.tableScroll = document.querySelector(".table-scroll");
    elements.tableHint = document.getElementById("table-scroll-hint");
    elements.resultFootnote = document.getElementById("result-footnote");
    elements.table = document.getElementById("leaderboard-table");
    elements.tableCaption = elements.table.querySelector("caption");
    elements.tableHead = document.getElementById("leaderboard-head");
    elements.tableBody = document.getElementById("leaderboard-body");
    elements.emptyState = document.getElementById("empty-state");
    elements.emptyTitle = elements.emptyState.querySelector("h3");
    elements.emptyCopy = elements.emptyState.querySelector("p");
    elements.emptyLink = elements.emptyState.querySelector("a");
    elements.loadError = document.getElementById("load-error");
    elements.demoNotice = document.getElementById("demo-data-notice");
    elements.dialog = document.getElementById("model-dialog");
    elements.dialogTitle = document.getElementById("dialog-title");
    elements.dialogContent = document.getElementById("dialog-content");
    elements.dialogClose = document.querySelector("[data-dialog-close]");
    elements.retry = document.getElementById("retry-load");
  }

  function createElement(tagName, className, text) {
    const element = document.createElement(tagName);
    if (className) {
      element.className = className;
    }
    if (text !== undefined && text !== null) {
      element.textContent = String(text);
    }
    return element;
  }

  function safeExternalUrl(value) {
    if (typeof value !== "string") {
      return null;
    }
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        return null;
      }
      return parsed.href;
    } catch (_error) {
      return null;
    }
  }

  function isSettingAvailable(dataset, setting) {
    return Boolean(
      dataset
      && Array.isArray(dataset.available_settings)
      && dataset.available_settings.includes(setting),
    );
  }

  function getResult(submission, setting, datasetId) {
    if (!submission || !Array.isArray(submission.results)) {
      return null;
    }
    return submission.results.find(
      (result) => result.setting === setting && result.dataset === datasetId,
    ) || null;
  }

  function effectiveHparamTrials(submission, result) {
    const value = result?.hparam_trials
      ?? (submission.schema_version === "1.0" ? submission.hparam_trials : null);
    return Number.isInteger(value) && value >= 0 ? value : null;
  }

  function summarizeHparamTrials(submission, datasets, setting) {
    const entries = datasets.filter((dataset) => isSettingAvailable(dataset, setting))
      .map((dataset) => ({ dataset, result: getResult(submission, setting, dataset.id) }))
      .filter(({ result }) => Number.isFinite(result?.value))
      .map(({ dataset, result }) => ({
        name: dataset.id,
        trials: effectiveHparamTrials(submission, result),
      }));
    const budgets = entries.map(({ trials }) => trials);
    const known = new Set(budgets.filter((value) => value !== null));
    const incomplete = budgets.some((value) => value === null);
    const label = known.size > 1 ? "Varies"
      : (incomplete || known.size === 0 ? "—" : String(known.values().next().value));
    const details = entries.length ? entries.map(({ name, trials }) =>
      `${name}: ${trials ?? "unknown"}`,
    ).join("; ") : "No reported results in this view";
    return { label, details, entries };
  }

  function reportedDeviation(result) {
    return Number.isFinite(result.std) && result.std >= 0 ? result.std : null;
  }

  function bestReportedResults(submissions, datasets, setting) {
    const best = new Map();
    for (const dataset of datasets) {
      if (!isSettingAvailable(dataset, setting)) continue;
      for (const submission of submissions) {
        const result = getResult(submission, setting, dataset.id);
        if (!Number.isFinite(result?.value)) continue;
        const current = best.get(dataset.id);
        if (!current || result.value > current.value || (
          result.value === current.value
          && (reportedDeviation(result) ?? -1) > (reportedDeviation(current) ?? -1)
        )) {
          best.set(dataset.id, result);
        }
      }
    }
    return best;
  }

  function bestReportedMeans(submissions, datasets, setting) {
    const results = bestReportedResults(submissions, datasets, setting);
    return new Map(Array.from(results, ([id, result]) => [id, result.value]));
  }

  function tiesHighestMean(result, best) {
    const deviation = reportedDeviation(result);
    const bestDeviation = reportedDeviation(best);
    if (deviation === null || bestDeviation === null) return false;

    const difference = best.value - result.value;
    const combinedDeviation = deviation + bestDeviation;
    if (difference <= combinedDeviation) return true;
    // Include touching intervals despite decimal roundoff. Bound the tolerance
    // by the interval width so large means cannot make tiny intervals tie.
    const meanTolerance = Number.EPSILON * Math.max(Math.abs(result.value), Math.abs(best.value), combinedDeviation);
    const intervalTolerance = Math.sqrt(Number.EPSILON) * combinedDeviation;
    return difference - combinedDeviation <= Math.min(meanTolerance, intervalTolerance);
  }

  function formatScaledValue(value, multiplier, decimals) {
    const scaled = value * multiplier;
    if (Number.isFinite(scaled)) return scaled.toFixed(decimals);

    // Keep an extreme finite coefficient or deviation readable after scaling by 100.
    const [significand, exponent] = value.toExponential(decimals).split("e");
    return `${significand}e+${Number(exponent) + 2}`;
  }

  function formatMetric(result, dataset) {
    if (!result || !dataset || !Number.isFinite(result.value)) {
      return "—";
    }

    const display = dataset.display || {};
    const decimals = Number.isInteger(display.decimals) ? display.decimals : 3;
    const multiplier = display.style === "percentage" ? 100 : 1;
    const value = formatScaledValue(result.value, multiplier, decimals);

    if (Number.isFinite(result.std)) {
      const std = formatScaledValue(result.std, multiplier, decimals);
      return `${value} ± ${std}`;
    }
    return value;
  }

  function submissionName(submission) {
    return `${submission.model_name || ""} ${submission.model_variant || ""}`.trim();
  }

  function isDemoSubmission(submission) {
    return Boolean(
      submission
      && typeof submission.id === "string"
      && submission.id.startsWith("demo-"),
    );
  }

  function hasDemoSubmissions(payload) {
    return Boolean(
      payload
      && Array.isArray(payload.submissions)
      && payload.submissions.some(isDemoSubmission),
    );
  }

  function compareModelNames(left, right) {
    return submissionName(left).localeCompare(submissionName(right), "en", {
      numeric: true,
      sensitivity: "base",
    });
  }

  function submissionDate(submission) {
    const date = submission.submitted_at;
    if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const timestamp = Date.parse(date);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date ? date : null;
  }

  function isGlobalSort(key) {
    return key === "model" || key === DATE_SORT_KEY;
  }

  function isDefaultSort() {
    return state.sortKey === DATE_SORT_KEY && state.sortDirection === "desc";
  }

  function resetSort() {
    state.sortKey = DATE_SORT_KEY;
    state.sortDirection = "desc";
  }

  function sortableValue(submission, key, setting, datasetsById) {
    if (key === DATE_SORT_KEY) {
      const date = submissionDate(submission);
      return { missing: date === null, value: date };
    }
    const dataset = datasetsById instanceof Map
      ? datasetsById.get(key)
      : datasetsById && datasetsById[key];

    if (!dataset || !isSettingAvailable(dataset, setting)) {
      return { missing: true, value: null };
    }
    const result = getResult(submission, setting, key);
    if (!result || !Number.isFinite(result.value)) {
      return { missing: true, value: null };
    }
    return { missing: false, value: result.value };
  }

  function compareRows(left, right, options = {}) {
    const key = options.key || "model";
    const direction = options.direction === "desc" ? "desc" : "asc";
    const setting = options.setting || state.setting;
    const datasetsById = options.datasetsById || state.datasetsById;

    if (key === "model") {
      const modelComparison = compareModelNames(left, right);
      return direction === "desc" ? -modelComparison : modelComparison;
    }

    const leftValue = sortableValue(left, key, setting, datasetsById);
    const rightValue = sortableValue(right, key, setting, datasetsById);

    // Missing and unavailable values sort last in both directions.
    if (leftValue.missing !== rightValue.missing) {
      return leftValue.missing ? 1 : -1;
    }
    if (!leftValue.missing && leftValue.value !== rightValue.value) {
      const comparison = leftValue.value < rightValue.value ? -1 : 1;
      return direction === "desc" ? -comparison : comparison;
    }
    return compareModelNames(left, right);
  }

  function readQueryState() {
    const params = new URLSearchParams(window.location.search);
    const setting = params.get("setting");
    const task = params.get("task");
    state.setting = SETTING_IDS.includes(setting) ? setting : "RL";
    state.task = TASK_IDS.includes(task) ? task : DEFAULT_TASK;
    state.search = (params.get("q") || "").slice(0, 200);
    state.queryCodeExplicit = ["0", "1"].includes(params.get("code"));
    state.codeOnly = state.queryCodeExplicit ? params.get("code") === "1" : Boolean(state.payload?.config?.default_filters?.only_models_with_code);
    state.hideUnavailable = params.get("hide_na") !== "0";
    const order = params.get("order");
    state.sortKey = (params.get("sort") || DATE_SORT_KEY).slice(0, 64);
    state.sortDirection = order === "asc" || order === "desc" ? order : (state.sortKey === DATE_SORT_KEY ? "desc" : "asc");
    const submission = params.get("submission");
    state.dialogSubmissionId = submission && /^[a-z0-9-]{1,128}$/.test(submission) ? submission : null;
  }

  function queryStateUrl() {
    const url = new URL(window.location.href);
    const defaultSort = isDefaultSort();
    url.searchParams.set("setting", state.setting);
    url.searchParams.set("task", state.task);
    for (const [key, value] of [["q", state.search.trim()], ["code", state.codeOnly ? "1" : "0"],
      ["hide_na", state.hideUnavailable ? null : "0"],
      ["sort", defaultSort ? null : state.sortKey],
      ["order", defaultSort ? null : state.sortDirection],
      ["submission", state.dialogSubmissionId]]) {
      if (value === null || value === "") url.searchParams.delete(key);
      else url.searchParams.set(key, value);
    }
    return url;
  }

  function cancelQueryReplace() {
    window.clearTimeout(queryReplaceTimer);
    queryReplaceTimer = 0;
    pendingReplaceUrl = null;
  }

  function flushQueryReplace() {
    const url = pendingReplaceUrl;
    cancelQueryReplace();
    if (url && url.href !== window.location.href) {
      window.history.replaceState(null, "", url);
      lastQueryReplaceWrite = performance.now();
    }
  }

  function scheduleQueryReplace() {
    pendingReplaceUrl = queryStateUrl();
    window.clearTimeout(queryReplaceTimer);
    // Filter immediately, but coalesce address updates during continuous input.
    // WebKit limits history writes; a held key must not stop table rendering.
    const delay = Math.max(0, 250 - (performance.now() - lastQueryReplaceWrite));
    if (delay === 0) flushQueryReplace();
    else queryReplaceTimer = window.setTimeout(flushQueryReplace, delay);
  }

  function writeQueryState(mode = "replace") {
    // Preserve the preceding search entry before a tab/dialog pushes a new one.
    flushQueryReplace();
    commitTabGesture();
    const url = queryStateUrl();
    const method = mode === "push" ? "pushState" : "replaceState";
    if (url.href !== window.location.href) window.history[method](null, "", url);
  }

  function commitTabGesture() {
    const gesture = tabGesture;
    tabGesture = null;
    if (gesture && gesture.url !== gesture.initialUrl && gesture.url !== window.location.href) {
      window.history.pushState(null, "", gesture.url);
    }
  }

  function setActiveTabs() {
    document.querySelectorAll("[data-setting]").forEach((button) => {
      const selected = button.dataset.setting === state.setting;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    document.querySelectorAll("[data-task]").forEach((button) => {
      const selected = button.dataset.task === state.task;
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
    });
    elements.panel.setAttribute(
      "aria-labelledby",
      `task-tab-${state.task} setting-tab-${state.setting}`,
    );
  }

  function taskDatasets() {
    if (!state.payload) {
      return [];
    }
    return state.payload.datasets.filter((dataset) => state.task === "all" || dataset.task === state.task);
  }

  function filteredSubmissions() {
    if (!state.payload) {
      return [];
    }
    const query = state.search.trim().toLocaleLowerCase("en");
    return state.payload.submissions.filter((submission) => {
      if (state.codeOnly && submission.code_availability !== "available") {
        return false;
      }
      if (!query) {
        return true;
      }
      return submissionName(submission).toLocaleLowerCase("en").includes(query);
    });
  }

  function setSort(key) {
    if (state.sortKey === key) {
      state.sortDirection = state.sortDirection === "asc" ? "desc" : "asc";
    } else {
      state.sortKey = key;
      state.sortDirection = key === "model" ? "asc" : "desc";
    }
    writeQueryState();
    renderTable();
  }

  function sortHeader(label, secondaryLabel, key) {
    const th = document.createElement("th");
    th.scope = "col";
    const active = state.sortKey === key;
    th.setAttribute(
      "aria-sort",
      active ? (state.sortDirection === "asc" ? "ascending" : "descending") : "none",
    );

    const button = createElement("button", "sort-button");
    button.type = "button";
    button.dataset.sortKey = key;
    button.disabled = !isGlobalSort(key) && !isSettingAvailable(state.datasetsById.get(key), state.setting);
    const directionText = active
      ? (state.sortDirection === "asc" ? "descending" : "ascending")
      : (key === "model" ? "ascending" : "descending");
    const visibleLabel = [label, secondaryLabel].filter(Boolean).join(" ");
    button.setAttribute("aria-label", button.disabled
      ? `${visibleLabel}: unavailable in ${state.setting}`
      : `${visibleLabel}: sort ${directionText}`);
    if (button.disabled) th.title = `This dataset does not support ${state.setting}.`;
    button.addEventListener("click", () => setSort(key));

    const labelContainer = createElement("span", "sort-label");
    labelContainer.append(createElement("span", isGlobalSort(key) ? null : "dataset-name", label));
    if (secondaryLabel) {
      labelContainer.append(document.createTextNode(" "));
      labelContainer.append(createElement("small", null, secondaryLabel));
    }
    const indicator = createElement(
      "span",
      "sort-indicator",
      active ? (state.sortDirection === "asc" ? "↑" : "↓") : "↕",
    );
    indicator.setAttribute("aria-hidden", "true");
    button.append(labelContainer, indicator);
    th.append(button);
    return th;
  }

  function renderTableHeader(datasets) {
    const focusedSort = elements.tableHead.contains(document.activeElement)
      ? document.activeElement.dataset.sortKey : null;
    elements.tableHead.replaceChildren();
    const row = document.createElement("tr");
    row.append(sortHeader("Model", "Name / variant", "model"));
    const dateHeader = sortHeader("Submission date", null, DATE_SORT_KEY);
    dateHeader.className = "metadata-column metadata-date";
    dateHeader.dataset.metadataColumn = "date";
    const hpoHeader = createElement("th", "metadata-column metadata-hpo", "# HPO trials");
    hpoHeader.scope = "col";
    hpoHeader.dataset.metadataColumn = "hpo";
    hpoHeader.title = "Reported hyperparameter optimization (HPO) trials in the selected setting and task";
    hpoHeader.setAttribute("aria-label", "# HPO trials (Hyperparameter Optimization)");
    row.append(dateHeader, hpoHeader);
    datasets.forEach((dataset) => {
      const task = state.tasksById.get(dataset.task);
      row.append(sortHeader(dataset.id, task ? task.metric_label : dataset.metric, dataset.id));
    });
    elements.tableHead.append(row);
    if (focusedSort) {
      const buttons = Array.from(elements.tableHead.querySelectorAll("[data-sort-key]"));
      const replacement = buttons.find((button) => button.dataset.sortKey === focusedSort);
      const focusTarget = replacement && !replacement.disabled
        ? replacement : buttons.find((button) => button.dataset.sortKey === "model");
      focusTarget?.focus({ preventScroll: true });
    }
  }

  function appendMiniBadge(container, text, className) {
    const badge = createElement("span", `mini-badge${className ? ` ${className}` : ""}`, text);
    container.append(badge);
  }

  function appendModelResource(container, label, candidate, submission) {
    const url = safeExternalUrl(candidate);
    if (!url) return;
    const link = createElement("a", "model-resource-link");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.setAttribute("aria-label", `${label} for ${submissionName(submission)} (opens in a new tab)`);
    const icon = createElement("span", null, "↗");
    icon.setAttribute("aria-hidden", "true");
    link.append(createElement("span", null, label), icon);
    container.append(link);
  }

  function renderModelCell(row, submission) {
    const cell = document.createElement("th");
    cell.scope = "row";
    cell.setAttribute("aria-label", submissionName(submission));
    const button = createElement("button", "model-button");
    button.type = "button";
    button.setAttribute("aria-label", `View details for ${submissionName(submission)}`);
    button.append(
      createElement("strong", null, submission.model_name),
      document.createTextNode(" "),
      createElement("span", null, submission.model_variant),
    );
    button.addEventListener("click", () => openDialog(submission, button));
    cell.append(button);

    const extras = createElement("div", "model-cell-extras");
    appendModelResource(extras, "Paper", submission.paper_url, submission);
    if (submission.code_availability === "available") {
      appendModelResource(extras, "Code", submission.training_code_url, submission);
    }
    const demo = isDemoSubmission(submission);
    if (demo) appendMiniBadge(extras, "Synthetic demo", "synthetic");
    if (submission.review?.status !== "approved") appendMiniBadge(extras, "Pending review");
    if (submission.method_type === "in_context") {
      appendMiniBadge(extras, "In-context");
    }
    if (extras.childElementCount) {
      cell.append(extras);
    }
    row.append(cell);
  }

  function renderMetadataCells(row, submission, datasets) {
    const dateCell = createElement("td", "metadata-column metadata-date");
    dateCell.dataset.metadataColumn = "date";
    const date = submissionDate(submission);
    if (date !== null) {
      const time = createElement("time", null, date);
      time.dateTime = date;
      dateCell.append(time);
    } else {
      dateCell.textContent = "—";
      dateCell.setAttribute("aria-label", "Submission date not provided");
    }
    row.append(dateCell);

    const budget = summarizeHparamTrials(submission, datasets, state.setting);
    const budgetCell = createElement("td", "metadata-column metadata-hpo", budget.label);
    budgetCell.dataset.metadataColumn = "hpo";
    budgetCell.title = budget.details;
    budgetCell.setAttribute("aria-label", `Hyperparameter trials for ${submissionName(submission)}: ${budget.label}. ${budget.details}`);
    row.append(budgetCell);
  }

  function renderResultCell(row, submission, dataset, bestResult) {
    const cell = document.createElement("td");
    const datasetLabel = dataset.id;

    // Availability takes precedence over the presence or absence of a submitted result.
    if (!isSettingAvailable(dataset, state.setting)) {
      cell.className = "metric-na";
      cell.dataset.state = "unavailable";
      cell.textContent = "N/A";
      cell.setAttribute(
        "aria-label",
        `${datasetLabel} is not available in the ${state.setting} setting`,
      );
      row.append(cell);
      return;
    }

    const result = getResult(submission, state.setting, dataset.id);
    if (!result || !Number.isFinite(result.value)) {
      cell.className = "metric-missing";
      cell.dataset.state = "missing";
      cell.textContent = "—";
      cell.setAttribute("aria-label", `No result submitted for ${datasetLabel}`);
      row.append(cell);
      return;
    }

    const hasHighestMean = result.value === bestResult?.value;
    const isBest = hasHighestMean || (bestResult !== undefined && tiesHighestMean(result, bestResult));
    const emphasis = hasHighestMean ? ". Highest reported mean in this view"
      : isBest ? ". Tied with the highest reported mean in this view" : "";
    cell.className = `metric-value${isBest ? " metric-best" : ""}`;
    cell.dataset.state = "value";
    cell.dataset.best = String(isBest);
    cell.textContent = formatMetric(result, dataset);
    const runs = result.num_runs ?? submission.num_runs;
    const trials = effectiveHparamTrials(submission, result);
    const evidence = `Runs: ${runs ?? "unknown"}; hyperparameter trials: ${trials ?? "unknown"}`;
    cell.title = `Canonical value: ${result.value}${Number.isFinite(result.std) ? `; sample standard deviation: ${result.std}` : ""}; ${evidence}`;
    cell.setAttribute("aria-label", `${datasetLabel}: ${cell.textContent}. ${evidence}${emphasis}`);
    row.append(cell);
  }

  function updateEmptyState(submissionCount, matchingCount, sliceCount) {
    const hasAnySubmissions = Boolean(state.payload && state.payload.submissions.length);
    const isEmpty = submissionCount === 0;
    elements.tableScroll.hidden = isEmpty;
    elements.resultFootnote.hidden = isEmpty;
    elements.emptyState.hidden = !isEmpty;

    if (!isEmpty) {
      return;
    }

    if (hasAnySubmissions && sliceCount === 0) {
      elements.emptyTitle.textContent = "No results for this setting and task yet";
      elements.emptyCopy.textContent = "Other views have submissions. Submit a result for this experimental setting and task family.";
      elements.emptyLink.hidden = false;
    } else if (hasAnySubmissions && matchingCount > 0) {
      elements.emptyTitle.textContent = "Matching models have no results in this view";
      elements.emptyCopy.textContent = "Choose another setting or task, or change the model filters to see available results.";
      elements.emptyLink.hidden = false;
    } else if (hasAnySubmissions) {
      elements.emptyTitle.textContent = "No models match these filters";
      elements.emptyCopy.textContent = "Try a different model name or turn off the code availability filter.";
      elements.emptyLink.hidden = true;
    } else {
      elements.emptyTitle.textContent = "No results yet";
      elements.emptyCopy.textContent = "Be the first to submit results for GraphLand. Maintainers can add standard open baselines when authoritative results become available.";
      elements.emptyLink.hidden = false;
    }
  }

  function updateFilterFeedback(sliceSubmissions, visibleCount) {
    const query = state.search.trim();
    const hasFilters = Boolean(query || state.codeOnly);
    const parts = [];
    if (query) parts.push(`Search: “${query}”`);
    if (state.codeOnly) {
      const matchingSlice = sliceSubmissions.filter((submission) => !query
        || submissionName(submission).toLocaleLowerCase("en").includes(query.toLocaleLowerCase("en")));
      if (matchingSlice.length && matchingSlice.every((submission) => submission.code_availability === "available")) {
        parts.push(matchingSlice.length === 1
          ? "Code filter on · the matching model has code"
          : `Code filter on · all ${matchingSlice.length} matching models have code`);
      } else if (matchingSlice.length === 1) {
        parts.push("Code filter on · the matching model has no available code");
      } else if (matchingSlice.length) {
        parts.push(`Code filter on · ${visibleCount} of ${matchingSlice.length} matching models have code`);
      } else {
        parts.push("Code filter on");
      }
    }
    if (!hasFilters && document.activeElement === elements.resetFilters) {
      elements.search.focus({ preventScroll: true });
    }
    elements.filterStatus.textContent = parts.join(" · ");
    elements.resetFilters.hidden = !hasFilters;
    elements.filterFeedback.classList.toggle("has-filters", hasFilters);
  }

  function scheduleTableHint() {
    if (tableHintFrame) return;
    tableHintFrame = window.requestAnimationFrame(() => {
      tableHintFrame = 0;
      const scroll = elements.tableScroll;
      linkedColumnReveal?.();
      // A large-text header must not take most of a short table viewport.
      // Keep horizontal pinning, but let this header scroll vertically.
      scroll.classList.toggle("free-table-header", scroll.clientHeight > 0
        && elements.tableHead.getBoundingClientRect().height > scroll.clientHeight / 2);
      const remaining = scroll.scrollWidth - scroll.clientWidth - scroll.scrollLeft;
      const show = state.loaded && !state.loading && !scroll.hidden
        && elements.tableBody.rows.length > 0 && scroll.clientWidth > 0 && remaining > 1;
      elements.tableHint.hidden = !show;
      if (show) scroll.setAttribute("aria-describedby", "table-scroll-hint");
      else scroll.removeAttribute("aria-describedby");
    });
  }

  function bindTableHint() {
    const viewport = elements.tableScroll;
    viewport.addEventListener("scroll", scheduleTableHint, { passive: true });
    window.addEventListener("resize", scheduleTableHint);
    if (typeof ResizeObserver === "function") {
      elements.tableSizeObserver = new ResizeObserver(scheduleTableHint);
      elements.tableSizeObserver.observe(viewport);
      elements.tableSizeObserver.observe(elements.table);
      elements.tableSizeObserver.observe(elements.tableHead);
    }

    // Native resizing can clamp scrollLeft and then restore the old dimensions
    // before ResizeObserver runs. Only reader input relinquishes the linked column.
    const release = () => { linkedColumnReveal = null; };
    viewport.addEventListener("wheel", (event) => {
      if (event.deltaX || (event.shiftKey && event.deltaY)) release();
    }, { passive: true });
    viewport.addEventListener("keydown", (event) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) release();
    });
    viewport.addEventListener("focusin", (event) => {
      if (event.target !== viewport) release();
    });
    viewport.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "touch") release();
    }, { passive: true });
    let touchOrigin;
    viewport.addEventListener("touchstart", (event) => {
      touchOrigin = event.touches.length === 1 ? event.touches[0] : null;
    }, { passive: true });
    viewport.addEventListener("touchmove", (event) => {
      if (!touchOrigin || event.touches.length !== 1) return;
      const { clientX, clientY } = event.touches[0];
      if (Math.abs(clientX - touchOrigin.clientX) > Math.abs(clientY - touchOrigin.clientY)) release();
    }, { passive: true });
  }

  function revealLinkedSortColumn() {
    const key = state.sortKey;
    const viewport = elements.tableScroll;
    if (isGlobalSort(key) || viewport.hidden) return;
    const reveal = () => {
      if (linkedColumnReveal !== reveal || viewport.hidden) return;
      const button = Array.from(elements.tableHead.querySelectorAll("[data-sort-key]"))
        .find((candidate) => candidate.dataset.sortKey === key);
      if (!button || button.disabled) return;
      const bounds = viewport.getBoundingClientRect();
      const first = elements.tableHead.rows[0].cells[0].getBoundingClientRect();
      const cell = button.parentElement.getBoundingClientRect();
      const left = Math.max(bounds.left + viewport.clientLeft, first.right);
      const right = bounds.left + viewport.clientLeft + viewport.clientWidth;
      if (cell.left < left || cell.right > right) viewport.scrollLeft += cell.left - left;
    };
    linkedColumnReveal = reveal;
    // Percentage-sized table columns can settle one frame after their new
    // dataset count. Scroll only after that geometry reaches the viewport.
    const schedule = () => window.requestAnimationFrame(() => window.requestAnimationFrame(reveal));
    schedule();
    if (document.fonts) document.fonts.ready.then(schedule);
  }

  function renderTable() {
    linkedColumnReveal = null;
    if (!state.payload) {
      return;
    }

    const datasets = taskDatasets().filter((dataset) => !state.hideUnavailable
      || isSettingAvailable(dataset, state.setting));
    elements.table.style.setProperty("--dataset-count", String(datasets.length));
    if (!isGlobalSort(state.sortKey) && !datasets.some((dataset) => dataset.id === state.sortKey && isSettingAvailable(dataset, state.setting))) {
      resetSort();
      if (!tabGesture) writeQueryState();
    }
    const task = state.tasksById.get(state.task);
    const hasSliceResult = (submission) => datasets.some((dataset) => isSettingAvailable(dataset, state.setting)
      && Number.isFinite(getResult(submission, state.setting, dataset.id)?.value));
    const matching = filteredSubmissions();
    const sliceSubmissions = state.payload.submissions.filter(hasSliceResult);
    const sliceCount = sliceSubmissions.length;
    const submissions = matching.filter(hasSliceResult).sort((left, right) => compareRows(left, right, {
      key: state.sortKey,
      direction: state.sortDirection,
      setting: state.setting,
      datasetsById: state.datasetsById,
    }));
    const bestResults = bestReportedResults(submissions, datasets, state.setting);

    renderTableHeader(datasets);
    elements.tableBody.replaceChildren();
    submissions.forEach((submission) => {
      const row = document.createElement("tr");
      renderModelCell(row, submission);
      renderMetadataCells(row, submission, datasets);
      datasets.forEach((dataset) => renderResultCell(row, submission, dataset, bestResults.get(dataset.id)));
      elements.tableBody.append(row);
    });

    const modelLabel = submissions.length === 1 ? "model" : "models";
    elements.resultSummary.textContent = `${submissions.length} ${modelLabel} with results.`;
    elements.tableCaption.textContent = `${state.setting} ${task ? task.label : "All datasets"} leaderboard`;
    updateEmptyState(submissions.length, matching.length, sliceCount);
    updateFilterFeedback(sliceSubmissions, submissions.length);
    const hideDateSort = isDefaultSort();
    if (hideDateSort && document.activeElement === elements.mobileDateSort) {
      const target = elements.tableScroll.hidden ? elements.search : elements.tableScroll;
      target.focus({ preventScroll: true });
    }
    elements.mobileDateSort.hidden = hideDateSort;
    scheduleTableHint();
  }

  function render() {
    elements.search.value = state.search;
    elements.codeFilter.checked = state.codeOnly;
    elements.hideUnavailable.checked = state.hideUnavailable;
    setActiveTabs();
    renderTable();
    syncDialogWithUrl();
  }

  function activateSetting(setting, updateUrl = true) {
    if (setting === state.setting || !SETTING_IDS.includes(setting)) {
      return;
    }
    state.setting = setting;
    if (updateUrl) {
      writeQueryState("push");
    }
    render();
  }

  function activateTask(task, updateUrl = true) {
    if (task === state.task || !TASK_IDS.includes(task)) {
      return;
    }
    state.task = task;
    resetSort();
    if (updateUrl) {
      writeQueryState("push");
    }
    render();
  }

  function bindTablist(tablist, dataKey, activate) {
    tablist.addEventListener("click", (event) => {
      const tab = event.target.closest("[role='tab']");
      if (!tab || !tablist.contains(tab)) {
        return;
      }
      activate(tab.dataset[dataKey]);
    });

    tablist.addEventListener("keydown", (event) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
        return;
      }
      const tabs = Array.from(tablist.querySelectorAll("[role='tab']"));
      const current = tabs.indexOf(document.activeElement);
      if (current < 0) {
        return;
      }
      event.preventDefault();
      // Traversal cancels an old gesture. Ignore its remaining held-key repeats
      // until a fresh keydown, rather than rewriting the entry just visited.
      if (event.repeat && tabGesture?.tablist !== tablist) return;
      if (!event.repeat) {
        commitTabGesture();
        flushQueryReplace();
        const url = queryStateUrl().href;
        tabGesture = { tablist, initialUrl: url, url };
      }
      let next = current;
      if (event.key === "ArrowRight") {
        next = (current + 1) % tabs.length;
      } else if (event.key === "ArrowLeft") {
        next = (current - 1 + tabs.length) % tabs.length;
      } else if (event.key === "Home") {
        next = 0;
      } else if (event.key === "End") {
        next = tabs.length - 1;
      }
      tabs[next].focus();
      // Selection is immediate; key release saves only the final view. A full
      // cycle back to the starting view does not create a duplicate entry.
      activate(tabs[next].dataset[dataKey], false);
      tabGesture.url = queryStateUrl().href;
    });
    tablist.addEventListener("keyup", (event) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
          && tabGesture?.tablist === tablist) commitTabGesture();
    });
    tablist.addEventListener("focusout", (event) => {
      if (!tablist.contains(event.relatedTarget) && tabGesture?.tablist === tablist) commitTabGesture();
    });
  }

  function addBadge(container, label, variant) {
    const badge = createElement("span", `badge${variant ? ` ${variant}` : ""}`, label);
    container.append(badge);
  }

  function appendDetail(list, label, value, url) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    term.append(label);
    const description = document.createElement("dd");
    const safeUrl = safeExternalUrl(url);
    if (safeUrl) {
      const link = createElement("a", null, value || safeUrl);
      link.href = safeUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      description.append(link);
    } else {
      description.append(value === null || value === undefined || value === "" ? "Not provided" : value);
    }
    row.append(term, description);
    list.append(row);
  }

  function provenanceLabel(value) {
    return value === "maintainer_seeded" ? "Maintainer-added" : "Author submission";
  }

  function methodLabel(value) {
    return value === "in_context" ? "In-context learning" : "Trained";
  }

  function reviewStatusLabel(review) {
    return review && review.status === "approved" ? "Approved" : "Pending";
  }

  function issueUrl(submission) {
    const repository = state.payload && state.payload.config && state.payload.config.site
      ? safeExternalUrl(state.payload.config.site.repository_url)
      : null;
    if (!repository || !Number.isInteger(submission.source_issue)) {
      return null;
    }
    return `${repository.replace(/\/$/, "")}/issues/${submission.source_issue}`;
  }

  function openDialog(submission, trigger = null, updateUrl = true) {
    const demo = isDemoSubmission(submission);
    state.dialogTrigger = trigger || state.dialogTrigger;
    state.dialogSubmissionId = submission.id;
    elements.dialog.dataset.submissionId = submission.id;
    elements.dialog.dataset.view = `${state.setting}:${state.task}`;
    elements.dialogTitle.textContent = submission.model_name;
    elements.dialogContent.replaceChildren();

    const badges = createElement("div", "dialog-badges");
    if (demo) addBadge(badges, "Synthetic demo", "synthetic");
    if (submission.review?.status !== "approved") addBadge(badges, "Pending review");
    addBadge(
      badges,
      submission.code_availability === "available" ? "Code available" : "Code unavailable",
      submission.code_availability === "available" ? "positive" : "",
    );
    addBadge(badges, provenanceLabel(submission.provenance));
    if (demo) addBadge(badges, "Synthetic — no model was evaluated");
    if (submission.method_type === "in_context") {
      addBadge(badges, "In-context", "accent");
    }

    const lead = createElement("p", "dialog-lead", submission.model_variant);
    const details = createElement("dl", "detail-list");
    appendDetail(details, "Submission ID", submission.id);
    appendDetail(
      details,
      demo ? "Demo documentation" : "Paper",
      submission.paper_url,
      submission.paper_url,
    );
    appendDetail(
      details,
      "Code availability",
      submission.code_availability === "available" ? "Available" : "Unavailable",
    );
    appendDetail(
      details,
      "Training code",
      submission.code_availability === "available" ? submission.training_code_url : "Not published",
      submission.code_availability === "available" ? submission.training_code_url : null,
    );
    appendDetail(
      details,
      "Submitter",
      `@${submission.submitter_github}`,
      `https://github.com/${encodeURIComponent(submission.submitter_github)}`,
    );
    appendDetail(
      details,
      "Source issue",
      demo ? "Not applicable (synthetic demo)" : (Number.isInteger(submission.source_issue) ? `#${submission.source_issue}` : "Not applicable (maintainer-added)"),
      demo ? null : issueUrl(submission),
    );
    if (submission.schema_version === "2.0") {
      appendDetail(details, "Dataset release", submission.data_release);
      appendDetail(details, "Evaluator reference", submission.evaluator_ref);
    } else {
      appendDetail(details, "Legacy GraphLand reference", submission.graphland_ref);
    }
    appendDetail(details, "Method type", methodLabel(submission.method_type));
    const budgetSummary = summarizeHparamTrials(submission, taskDatasets(), state.setting);
    const budgetDetails = document.createDocumentFragment();
    budgetDetails.append(`${budgetSummary.label}. `);
    budgetSummary.entries.forEach(({ name, trials }, index) => {
      if (index) budgetDetails.append("; ");
      budgetDetails.append(createElement("span", "dataset-name", name), `: ${trials ?? "unknown"}`);
    });
    if (!budgetSummary.entries.length) budgetDetails.append(budgetSummary.details);
    appendDetail(details, "Hyperparameter trials in this view", budgetDetails);
    appendDetail(details, "Tuning protocol", submission.tuning_protocol);
    if (submission.schema_version === "1.0") {
      appendDetail(details, "Legacy hyperparameter trials", submission.hparam_trials);
      appendDetail(details, "Legacy runs / seeds", submission.num_runs);
    }
    appendDetail(details, "External data / pretraining", submission.external_data_pretraining);
    appendDetail(details, "Provenance", provenanceLabel(submission.provenance));
    if (!demo && submission.reproduction) {
      appendDetail(details, "Reproduction evidence", submission.reproduction.evidence_url, submission.reproduction.evidence_url);
      appendDetail(details, "Reproduction evaluator", submission.reproduction.evaluator_ref);
      appendDetail(details, "Reproduction author", submission.reproduction.reproduced_by);
      appendDetail(details, "Reproduction date", submission.reproduction.reproduced_at);
    }
    appendDetail(details, "Submission date", submission.submitted_at);
    appendDetail(details, "Notes", submission.notes);

    const review = submission.review || {};
    appendDetail(details, "Review status", reviewStatusLabel(review));
    appendDetail(
      details,
      "Reviewer",
      review.reviewer_github ? `@${review.reviewer_github}` : null,
      review.reviewer_github ? `https://github.com/${encodeURIComponent(review.reviewer_github)}` : null,
    );
    appendDetail(details, "Reviewed at", review.reviewed_at);
    appendDetail(details, "Review notes", review.notes);

    const resultDetails = createElement("dl", "detail-list");
    const resultHeading = createElement("h3", "result-details-heading", `Results in ${state.setting} · ${state.tasksById.get(state.task)?.label || "All datasets"}`);
    for (const dataset of taskDatasets()) {
      const result = getResult(submission, state.setting, dataset.id);
      if (!result || !isSettingAvailable(dataset, state.setting)) continue;
      const runs = result.num_runs ?? submission.num_runs;
      const trials = effectiveHparamTrials(submission, result);
      const metric = state.tasksById.get(dataset.task)?.metric_label || dataset.metric;
      const name = createElement("span", "dataset-name", dataset.id);
      appendDetail(resultDetails, name, `${metric}: ${formatMetric(result, dataset)} · ${runs ?? "unknown"} runs · hyperparameter trials: ${trials ?? "unknown"}`);
    }
    if (!resultDetails.childElementCount) appendDetail(resultDetails, "Coverage", "No results submitted in this view.");
    elements.dialogContent.append(badges, lead, details, resultHeading, resultDetails);
    if (!elements.dialog.open) {
      elements.dialog.showModal();
    }
    // A closed native dialog has no scroll layout; reset only after opening it.
    elements.dialog.querySelector('.dialog-shell').scrollTop = 0;
    if (updateUrl) writeQueryState("push");
  }

  function closeDialog(updateUrl = true) {
    state.dialogSubmissionId = null;
    if (elements.dialog.open) elements.dialog.close();
    if (updateUrl) writeQueryState("push");
  }

  function syncDialogWithUrl() {
    if (!state.payload) return;
    const submission = state.payload.submissions.find((entry) => entry.id === state.dialogSubmissionId);
    if (submission) {
      if (!elements.dialog.open || elements.dialog.dataset.submissionId !== submission.id || elements.dialog.dataset.view !== `${state.setting}:${state.task}`) openDialog(submission, null, false);
    } else {
      closeDialog(false);
    }
  }

  function bindDialog() {
    const viewport = elements.dialog.querySelector('.dialog-shell');
    const header = elements.dialog.querySelector('.dialog-header');
    viewport.addEventListener('focusin', (event) => {
      const target = event.target;
      if (header.contains(target)) return;
      window.requestAnimationFrame(() => {
        if (!elements.dialog.open || document.activeElement !== target || !target.matches(':focus-visible')) return;
        const bounds = viewport.getBoundingClientRect();
        const top = Math.max(bounds.top, header.getBoundingClientRect().bottom) + 6;
        const bottom = bounds.top + viewport.clientHeight - 6;
        const control = target.getBoundingClientRect();
        if (control.top < top) viewport.scrollTop += control.top - top;
        else if (control.bottom > bottom) viewport.scrollTop += control.bottom - bottom;
      });
    });
    elements.dialogClose.addEventListener("click", () => closeDialog());
    elements.dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeDialog();
    });
    elements.dialog.addEventListener("click", (event) => {
      if (event.target === elements.dialog) {
        closeDialog();
      }
    });
    elements.dialog.addEventListener("close", () => {
      if (elements.dialog.open) return;
      const active = document.activeElement;
      // A queued close event can arrive after navigation moved focus elsewhere.
      // Preserve that focus, including when history has already reopened a dialog.
      if (!active || active === document.body || elements.dialog.contains(active)) {
        if (state.dialogTrigger && document.contains(state.dialogTrigger)) {
          state.dialogTrigger.focus();
        } else {
          elements.panel.focus({ preventScroll: true });
        }
      }
      state.dialogTrigger = null;
    });
  }

  function bindControls() {
    bindTablist(elements.settingTabs, "setting", activateSetting);
    bindTablist(elements.taskTabs, "task", activateTask);
    elements.search.addEventListener("input", () => {
      state.search = elements.search.value;
      renderTable();
      scheduleQueryReplace();
    });
    elements.search.addEventListener("blur", flushQueryReplace);
    elements.search.addEventListener("change", flushQueryReplace);
    elements.codeFilter.addEventListener("change", () => {
      state.codeOnly = elements.codeFilter.checked;
      writeQueryState();
      renderTable();
    });
    elements.hideUnavailable.addEventListener("change", () => {
      state.hideUnavailable = elements.hideUnavailable.checked;
      writeQueryState();
      renderTable();
    });
    elements.resetFilters.addEventListener("click", () => {
      state.search = "";
      state.codeOnly = false;
      state.queryCodeExplicit = true;
      elements.search.focus({ preventScroll: true });
      writeQueryState("push");
      render();
    });
    elements.mobileDateSort.addEventListener("click", () => {
      resetSort();
      writeQueryState();
      renderTable();
    });
    window.addEventListener("popstate", () => {
      cancelQueryReplace();
      tabGesture = null;
      readQueryState();
      render();
      revealLinkedSortColumn();
    });
    window.addEventListener("blur", commitTabGesture);
    elements.retry.addEventListener("click", loadLeaderboard);
  }

  function applyConfiguredLinks() {
    const site = state.payload && state.payload.config ? state.payload.config.site : null;
    const submissionUrl = site ? safeExternalUrl(site.submission_url) : null;
    if (!submissionUrl) {
      return;
    }
    document.querySelectorAll("[data-submission-link]").forEach((link) => {
      link.href = submissionUrl;
    });
  }

  function validatePayload(payload) {
    return Boolean(
      payload
      && payload.config
      && Array.isArray(payload.config.settings)
      && Array.isArray(payload.config.task_families)
      && Array.isArray(payload.datasets)
      && Array.isArray(payload.submissions),
    );
  }

  async function loadData() {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch("data/leaderboard.json", {
        headers: { Accept: "application/json" }, signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Leaderboard data request failed with status ${response.status}`);
      const payload = await response.json();
      if (!validatePayload(payload)) throw new Error("Leaderboard data has an unexpected shape");
      return payload;
    } finally {
      window.clearTimeout(timeout);
    }
  }

  function setLoading(loading) {
    state.loading = loading;
    elements.panel.setAttribute("aria-busy", String(loading));
    elements.resultSummary.classList.toggle("visually-hidden", !loading);
    const taskGroupHadFocus = document.activeElement === elements.taskGroup;
    [...elements.settingTabs.querySelectorAll("button"), ...elements.taskTabs.querySelectorAll("button"),
      elements.search, elements.codeFilter, elements.hideUnavailable, elements.resetFilters, elements.mobileDateSort]
      .forEach((control) => { control.disabled = loading || !state.loaded; });
    // Keep the group reachable while its tabs are disabled, then move focus
    // to the selected tab if the reader is still on the group.
    elements.taskGroup.tabIndex = loading || !state.loaded ? 0 : -1;
    if (!loading && state.loaded && taskGroupHadFocus) {
      elements.taskTabs.querySelector('[aria-selected="true"]').focus({ preventScroll: true });
    }
    // Keep the retry target focused while its request is pending. The loading
    // guard in loadLeaderboard prevents duplicate pointer or keyboard requests.
    if (loading) elements.retry.setAttribute("aria-disabled", "true");
    else elements.retry.removeAttribute("aria-disabled");
    elements.retry.textContent = loading ? "Loading…" : "Retry loading";
    scheduleTableHint();
  }

  async function loadLeaderboard() {
    if (state.loading) return;
    setLoading(true);
    elements.resultSummary.textContent = "Loading leaderboard…";
    // A retry keeps its controls and download fallbacks in place until it
    // finishes, instead of removing the focused control during the request.
    try {
      state.payload = await loadData();
      state.datasetsById = new Map(state.payload.datasets.map((dataset) => [dataset.id, dataset]));
      state.tasksById = new Map(state.payload.config.task_families.map((task) => [task.id, task]));
      state.loaded = true;
      readQueryState();
      applyConfiguredLinks();
      elements.demoNotice.hidden = !hasDemoSubmissions(state.payload);
      const focusWasInError = elements.loadError.contains(document.activeElement);
      elements.loadError.hidden = true;
      render();
      revealLinkedSortColumn();
      // Only replace focus that would disappear with the old error region.
      // A user who moved elsewhere during the request keeps that location.
      if (focusWasInError) elements.panel.focus();
    } catch (error) {
      state.payload = null;
      state.loaded = false;
      elements.resultSummary.textContent = "Leaderboard unavailable";
      elements.tableScroll.hidden = true;
      elements.resultFootnote.hidden = true;
      elements.emptyState.hidden = true;
      elements.loadError.hidden = false;
      elements.demoNotice.hidden = true;
      elements.filterStatus.textContent = "";
      elements.resetFilters.hidden = true;
      elements.filterFeedback.classList.remove("has-filters");
      console.error(error);
    } finally {
      setLoading(false);
    }
  }

  function prepareInitialSectionReveal() {
    const fragment = window.location.hash;
    const navigationType = performance.getEntriesByType("navigation")[0]?.type;
    if (!["#protocol", "#submit"].includes(fragment)
        || (navigationType && navigationType !== "navigate")
        || (document.activeElement !== document.body
          && document.activeElement !== document.documentElement)) return () => {};
    const target = document.getElementById(fragment.slice(1));
    if (!target) return () => {};
    let cancelled = false;
    const events = ["pointerdown", "touchstart", "wheel", "keydown", "focusin",
      "hashchange", "popstate", "pagehide", "beforeprint"];
    const cleanup = () => events.forEach((event) => window.removeEventListener(event, cancel, true));
    const cancel = (event) => {
      if (event?.type === "focusin"
          && (event.target === document.body || event.target === document.documentElement)) return;
      cancelled = true;
      cleanup();
    };
    events.forEach((event) => window.addEventListener(event, cancel, { capture: true, passive: true }));
    return () => {
      Promise.resolve(document.fonts?.ready).then(() => {
        window.requestAnimationFrame(() => window.requestAnimationFrame(() => {
          cleanup();
          if (!cancelled && target.isConnected && window.location.hash === fragment && !elements.dialog.open) {
            // Native fragments can retain a pre-results position after a legacy
            // redirect. Settle fresh visits once, preserving reload/history.
            target.scrollIntoView({ block: "start", inline: "nearest" });
          }
        }));
      }, cleanup);
    };
  }

  async function init() {
    cacheElements();
    readQueryState();
    setActiveTabs();
    bindControls();
    bindTableHint();
    bindDialog();
    const focusWasInFallback = elements.fallback.contains(document.activeElement);
    elements.controls.hidden = false;
    elements.panel.hidden = false;
    elements.fallback.hidden = true;
    const revealInitialSection = prepareInitialSectionReveal();
    const loading = loadLeaderboard();
    // A delayed script must not remove a focused static download link silently.
    if (focusWasInFallback) elements.panel.focus({ preventScroll: true });
    await loading;
    revealInitialSection();
  }

  window.GraphLandLeaderboard = Object.freeze({
    bestReportedMeans,
    compareRows,
    effectiveHparamTrials,
    formatMetric,
    init,
    isSettingAvailable,
    safeExternalUrl,
    summarizeHparamTrials,
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
