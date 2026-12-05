export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AWS Infrastructure Manager — Full Local Control Plane</title>
  <link rel="stylesheet" href="/assets/styles.css" />
</head>
<body>
  <aside class="sidebar" id="sidebar"></aside>
  <div class="shell">
    <header class="topbar">
      <div class="session-pill" id="session-meta">Connecting to local AWS SDK v3 session...</div>
      <div class="topbar-controls">
        <input id="search-box" type="search" placeholder="Filter tables..." />
        <select id="region-select"></select>
        <button id="toggle-logs-btn" onclick="toggleLogDrawer()">Server Logs (<span id="log-count-pill">0</span>)</button>
        <span id="active-job-pill" class="badge warn-b" style="display:none;cursor:pointer;" onclick="toggleLogDrawer(true)"></span>
        <button class="primary" id="refresh-btn">Refresh</button>
      </div>
    </header>
    <main class="content" id="main-view"></main>
    <section class="log-drawer" id="live-log-drawer">
      <div class="log-drawer-header">
        <div class="row-actions">
          <strong>Live Server Logs &amp; Step Progress</strong>
          <span id="drawer-job-badge" class="badge ok">Idle</span>
          <select id="drawer-level-filter" onchange="renderLogDrawerLines()">
            <option value="all">Level: All</option>
            <option value="debug">debug+</option>
            <option value="info">info+</option>
            <option value="warn">warn+</option>
            <option value="error">error only</option>
          </select>
          <input id="drawer-search" type="search" placeholder="Search logs..." oninput="renderLogDrawerLines()" />
        </div>
        <div class="row-actions">
          <label class="muted" style="font-size:11px;display:flex;align-items:center;gap:4px;">
            <input type="checkbox" id="drawer-autoscroll" checked /> Auto-scroll
          </label>
          <button onclick="refreshLogsNow()">Refresh</button>
          <button onclick="clearServerLogsUi()">Clear Buffer</button>
          <button onclick="toggleLogDrawer(false)">Close</button>
        </div>
      </div>
      <div id="drawer-active-job"></div>
      <div class="log-drawer-body" id="drawer-log-lines"></div>
    </section>
  </div>

  <div class="toast-container" id="toasts"></div>

  <div class="modal-backdrop" id="confirm-modal">
    <div class="modal">
      <h3 id="modal-title">Confirm Destructive Operation</h3>
      <p class="muted" id="modal-summary"></p>
      <div class="field" style="margin-top:10px;">
        <label>Verify Active AWS Account ID (12 digits)</label>
        <input id="modal-account" />
      </div>
      <div class="field" style="margin-top:10px;">
        <label>Type Confirmation Target Exactly</label>
        <input id="modal-confirm-text" />
      </div>
      <div class="row-actions" style="margin-top:14px; justify-content:flex-end;">
        <button id="modal-cancel">Cancel</button>
        <button class="danger" id="modal-confirm-btn">Confirm & Execute</button>
      </div>
    </div>
  </div>

  <script src="/assets/app.js"></script>
</body>
</html>`;
}
