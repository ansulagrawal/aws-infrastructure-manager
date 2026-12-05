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
        <button class="primary" id="refresh-btn">Refresh</button>
      </div>
    </header>
    <main class="content" id="main-view"></main>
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
