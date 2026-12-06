export function renderDashboardStyles(): string {
  return `:root {
  --bg: #090e1a;
  --sidebar: #0f1628;
  --panel: #111827;
  --panel-alt: #1e293b;
  --border: #334155;
  --text: #f1f5f9;
  --muted: #94a3b8;
  --accent: #38bdf8;
  --accent-strong: #0284c7;
  --green: #22c55e;
  --yellow: #eab308;
  --red: #ef4444;
  --radius: 10px;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.45;
  display: flex;
  min-height: 100vh;
}
aside.sidebar {
  width: 260px;
  flex-shrink: 0;
  background: var(--sidebar);
  border-right: 1px solid var(--border);
  padding: 18px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  position: sticky;
  top: 0;
  height: 100vh;
  overflow-y: auto;
}
.brand-box {
  padding: 8px 10px 14px;
  border-bottom: 1px solid var(--border);
  margin-bottom: 8px;
}
.brand-box h1 {
  margin: 0;
  font-size: 14px;
  letter-spacing: 0.05em;
  color: var(--accent);
}
.brand-box p {
  margin: 4px 0 0;
  font-size: 11px;
  color: var(--muted);
}
.nav-group {
  font-size: 10px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  padding: 10px 10px 4px;
}
.nav-btn {
  width: 100%;
  text-align: left;
  text-decoration: none;
  background: transparent;
  border: 1px solid transparent;
  color: var(--text);
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 13px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.nav-btn:hover { background: var(--panel-alt); }
.nav-btn.active {
  background: rgba(56, 189, 248, 0.14);
  border-color: rgba(56, 189, 248, 0.45);
  color: var(--accent);
  font-weight: 600;
}
.shell {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
header.topbar {
  background: var(--panel);
  border-bottom: 1px solid var(--border);
  padding: 12px 22px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  position: sticky;
  top: 0;
  z-index: 20;
}
.session-pill {
  font-size: 12px;
  color: var(--muted);
}
.session-pill strong { color: var(--text); }
.topbar-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
input, select, textarea, button {
  background: var(--panel-alt);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 8px 11px;
  font-size: 13px;
  font-family: inherit;
}
textarea {
  width: 100%;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
}
button {
  cursor: pointer;
  font-weight: 600;
}
button.primary { background: var(--accent-strong); border-color: var(--accent); color: #fff; }
button.danger { background: rgba(239, 68, 68, 0.16); border-color: var(--red); color: #fecaca; }
button.warn { background: rgba(234, 179, 8, 0.15); border-color: var(--yellow); color: #fef08a; }
button.sm { padding: 5px 9px; font-size: 12px; }
button:hover { opacity: 0.92; }
main.content {
  padding: 20px 24px 56px;
  max-width: 1380px;
  width: 100%;
}
.kpis {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
  gap: 12px;
  margin-bottom: 18px;
}
.kpi {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 13px 15px;
}
.kpi .label { font-size: 11px; color: var(--muted); text-transform: uppercase; }
.kpi .value { font-size: 22px; font-weight: 700; margin-top: 4px; }
.kpi .sub { font-size: 11px; color: var(--muted); margin-top: 2px; }
.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
  gap: 16px;
}
.card {
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 16px;
  margin-bottom: 16px;
  overflow-x: auto;
}
.card h2, .card h3 {
  margin: 0 0 12px;
  font-size: 15px;
  color: var(--accent);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.form-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}
.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.field label {
  font-size: 11px;
  color: var(--muted);
  font-weight: 600;
}
.row-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
th, td {
  text-align: left;
  padding: 8px 10px;
  border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
th {
  color: var(--muted);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}
.ok { background: rgba(34,197,94,0.16); color: #86efac; }
.warn-b { background: rgba(234,179,8,0.16); color: #fde047; }
.err { background: rgba(239,68,68,0.18); color: #fca5a5; }
pre.codebox {
  background: #050811;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px;
  font-size: 12px;
  overflow-x: auto;
  max-height: 360px;
  color: #cbd5e1;
}
.toast-container {
  position: fixed;
  right: 18px;
  bottom: 18px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 100;
  max-width: 440px;
}
.toast {
  background: var(--panel);
  border: 1px solid var(--border);
  border-left: 4px solid var(--accent);
  padding: 11px 14px;
  border-radius: 8px;
  font-size: 13px;
  box-shadow: 0 10px 25px rgba(0,0,0,0.45);
}
.toast.error { border-left-color: var(--red); color: #fecaca; }
.toast.success { border-left-color: var(--green); color: #bbf7d0; }
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(2, 6, 23, 0.78);
  display: none;
  align-items: center;
  justify-content: center;
  z-index: 90;
  padding: 16px;
}
.modal-backdrop.open { display: flex; }
.modal {
  background: var(--panel);
  border: 1px solid var(--red);
  border-radius: 12px;
  max-width: 520px;
  width: 100%;
  padding: 20px;
}
.modal h3 { margin: 0 0 8px; color: #fca5a5; }
.muted { color: var(--muted); font-size: 12px; }
.log-drawer {
  display: none;
  flex-direction: column;
  position: sticky;
  bottom: 0;
  z-index: 30;
  background: #070b14;
  border-top: 2px solid var(--accent-strong);
  max-height: 300px;
  box-shadow: 0 -8px 24px rgba(0, 0, 0, 0.55);
}
.log-drawer.open { display: flex; }
.log-drawer-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 16px;
  background: var(--panel);
  border-bottom: 1px solid var(--border);
}
.log-drawer-body {
  overflow-y: auto;
  padding: 8px 16px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.5;
  flex: 1;
}
.log-line {
  padding: 2px 6px;
  border-radius: 4px;
  white-space: pre-wrap;
  word-break: break-word;
}
.log-line:hover { background: rgba(148, 163, 184, 0.08); }
.log-lvl-info { color: #cbd5e1; }
.log-lvl-debug { color: #94a3b8; }
.log-lvl-warn { color: #fde047; background: rgba(234, 179, 8, 0.08); }
.log-lvl-error, .log-lvl-fatal { color: #fca5a5; background: rgba(239, 68, 68, 0.12); }
.step-progress-bar {
  width: 100%;
  height: 8px;
  background: var(--panel-alt);
  border-radius: 999px;
  overflow: hidden;
  margin: 8px 0;
}
.step-progress-fill {
  height: 100%;
  background: linear-gradient(90deg, var(--accent-strong), var(--green));
  transition: width 0.25s ease;
}
.step-progress-fill.failed { background: var(--red); }
.step-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 6px;
  margin-top: 8px;
}
.step-item {
  border: 1px solid var(--border);
  background: rgba(15, 23, 42, 0.7);
  border-radius: 8px;
  padding: 6px 10px;
  font-size: 12px;
}
@media (max-width: 900px) {
  body { flex-direction: column; }
  aside.sidebar { width: 100%; height: auto; position: static; flex-direction: row; flex-wrap: wrap; }
}
`;
}
