export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AWS Infrastructure Manager — Live Local Overview</title>
  <style>
    :root {
      --bg: #0b1120;
      --panel: #111827;
      --panel-alt: #1f2937;
      --border: #334155;
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #38bdf8;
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
    }
    header {
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      padding: 16px 24px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .brand h1 {
      margin: 0;
      font-size: 18px;
      letter-spacing: 0.03em;
      color: var(--accent);
    }
    .brand .meta {
      font-size: 12px;
      color: var(--muted);
      margin-top: 4px;
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }
    input, select, button {
      background: var(--panel-alt);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 13px;
    }
    button {
      cursor: pointer;
      font-weight: 600;
    }
    button.primary {
      background: #0284c7;
      border-color: #0ea5e9;
    }
    button:hover { opacity: 0.92; }
    .readonly-pill {
      font-size: 11px;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(34, 197, 94, 0.14);
      color: #86efac;
      border: 1px solid rgba(34, 197, 94, 0.35);
    }
    main {
      max-width: 1400px;
      margin: 0 auto;
      padding: 20px 24px 48px;
    }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .kpi {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px 16px;
    }
    .kpi .label {
      font-size: 12px;
      color: var(--muted);
    }
    .kpi .value {
      font-size: 24px;
      font-weight: 700;
      margin-top: 4px;
    }
    .kpi .sub {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
    }
    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 16px;
    }
    .tab {
      background: var(--panel);
      border: 1px solid var(--border);
      padding: 8px 14px;
      border-radius: 8px;
      font-size: 13px;
      color: var(--muted);
    }
    .tab.active {
      background: #0ea5e9;
      border-color: #38bdf8;
      color: #082f49;
      font-weight: 700;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px;
      margin-bottom: 18px;
      overflow-x: auto;
    }
    .card h2 {
      margin: 0 0 12px;
      font-size: 15px;
      color: var(--accent);
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th, td {
      text-align: left;
      padding: 9px 10px;
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
    }
    th {
      color: var(--muted);
      font-weight: 600;
      font-size: 12px;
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
    .warn { background: rgba(234,179,8,0.16); color: #fde047; }
    .err { background: rgba(239,68,68,0.18); color: #fca5a5; }
    .muted { color: var(--muted); }
    .error-banner {
      background: rgba(239, 68, 68, 0.12);
      border: 1px solid rgba(239, 68, 68, 0.4);
      color: #fecaca;
      padding: 10px 14px;
      border-radius: 8px;
      margin-bottom: 16px;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1>AWS INFRASTRUCTURE MANAGER — LIVE OVERVIEW</h1>
      <div class="meta" id="session-meta">Connecting to local AWS SDK session...</div>
    </div>
    <div class="controls">
      <span class="readonly-pill">127.0.0.1 Read-Only Monitor</span>
      <input id="search" type="search" placeholder="Filter by name, ID, IP, DNS..." />
      <select id="region-select"></select>
      <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px;">
        <input id="auto-refresh" type="checkbox" checked /> Auto (15s)
      </label>
      <button class="primary" id="refresh-btn">Refresh</button>
    </div>
  </header>

  <main>
    <div id="errors"></div>
    <div class="kpis" id="kpis"></div>
    <div class="tabs" id="tabs"></div>
    <div id="sections"></div>
  </main>

  <script>
    let currentData = null;
    let activeTab = 'all';
    const TAB_DEFS = [
      ['all', 'All Running Resources'],
      ['compute', 'EC2, ECS & Lambda'],
      ['network', 'ALB, CloudFront & VPCs'],
      ['messaging', 'SQS & SNS'],
      ['data', 'RDS & S3'],
      ['stacks', 'Stacks & Manifests'],
      ['history', 'Operation History'],
    ];

    function esc(v) {
      return String(v ?? '-').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
    }

    function statusBadge(s) {
      const val = String(s || '').toLowerCase();
      const cls = ['running','active','available','issued','succeeded','deployed','create_complete','update_complete'].includes(val)
        ? 'ok'
        : ['failed','terminated','stopped','delete_failed','rollback_complete','cancelled'].some((k) => val.includes(k))
          ? 'err'
          : 'warn';
      return '<span class="badge ' + cls + '">' + esc(s) + '</span>';
    }

    function matchesFilter(rowValues) {
      const q = document.getElementById('search').value.trim().toLowerCase();
      if (!q) return true;
      return rowValues.some((v) => String(v ?? '').toLowerCase().includes(q));
    }

    function renderTable(title, headers, rows) {
      const filtered = rows.filter((r) => matchesFilter(r));
      const body = filtered.length === 0
        ? '<tr><td colspan="' + headers.length + '" class="muted">No matching items</td></tr>'
        : filtered.map((r) => '<tr>' + r.map((cell) => '<td>' + cell + '</td>').join('') + '</tr>').join('');
      return '<div class="card"><h2><span>' + esc(title) + '</span><span class="muted" style="font-size:12px;">' + filtered.length + ' item(s)</span></h2>' +
        '<table><thead><tr>' + headers.map((h) => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div>';
    }

    function render() {
      if (!currentData) return;
      const d = currentData;
      document.getElementById('session-meta').textContent =
        'Account: ' + d.session.accountId + ' | Identity: ' + d.session.arn + ' | Profile: ' + (d.session.profileName || 'default-chain') + ' | Region: ' + d.session.region + ' | Updated: ' + d.collectedAt.slice(11, 19) + ' UTC';

      const errBox = document.getElementById('errors');
      errBox.innerHTML = d.errors && d.errors.length
        ? '<div class="error-banner"><strong>Partial Read Warnings:</strong> ' + d.errors.map(esc).join(' | ') + '</div>'
        : '';

      const s = d.summary;
      const kpiItems = [
        ['Running EC2', s.runningEc2Count + ' / ' + s.totalEc2Count, 'running / total'],
        ['ECS Services', s.ecsServicesCount, s.ecsClustersCount + ' cluster(s), ' + s.ecsRunningTasksCount + ' running tasks'],
        ['Lambda Functions', s.lambdaFunctionsCount || 0, 'in ' + d.session.region],
        ['RDS Databases', s.rdsInstancesCount, 'instances in ' + d.session.region],
        ['ALBs & CloudFront', s.albCount + ' / ' + (s.cloudFrontDistributionsCount || 0), 'ALBs / CDN distributions'],
        ['SQS & SNS', (s.sqsQueuesCount || 0) + ' / ' + (s.snsTopicsCount || 0), 'queues / topics'],
        ['S3 Buckets', s.s3BucketsCount, 'account-wide buckets'],
        ['Managed Stacks', s.managedStacksCount, s.localDeploymentsCount + ' local manifest(s)'],
      ];
      document.getElementById('kpis').innerHTML = kpiItems.map(([label, val, sub]) =>
        '<div class="kpi"><div class="label">' + esc(label) + '</div><div class="value">' + esc(val) + '</div><div class="sub">' + esc(sub) + '</div></div>'
      ).join('');

      document.getElementById('tabs').innerHTML = TAB_DEFS.map(([id, label]) =>
        '<button class="tab ' + (activeTab === id ? 'active' : '') + '" onclick="setTab(\\'' + id + '\\')">' + esc(label) + '</button>'
      ).join('');

      const parts = [];
      if (activeTab === 'all' || activeTab === 'compute') {
        parts.push(renderTable('ECS Fargate Services', ['Cluster', 'Service', 'Status', 'Launch', 'Desired/Running', 'Task Def'],
          d.ecsServices.map((x) => [esc(x.clusterName), esc(x.serviceName), statusBadge(x.status), esc(x.launchType), esc(x.runningCount + ' / ' + x.desiredCount), esc(x.taskDefinition)])
        ));
        parts.push(renderTable('EC2 Instances', ['Instance ID', 'Name', 'Type', 'State', 'Private IP', 'Public IP', 'AZ'],
          d.ec2Instances.map((x) => [esc(x.instanceId), esc(x.name), esc(x.instanceType), statusBadge(x.state), esc(x.privateIp), esc(x.publicIp), esc(x.availabilityZone)])
        ));
        parts.push(renderTable('AWS Lambda Functions', ['Name', 'Runtime', 'Memory (MB)', 'Timeout (s)', 'Last Modified'],
          (d.lambdaFunctions || []).map((f) => [esc(f.name), esc(f.runtime), esc(f.memoryMb), esc(f.timeoutSec), esc(f.lastModified)])
        ));
      }
      if (activeTab === 'all' || activeTab === 'network') {
        parts.push(renderTable('Application Load Balancers & Target Health', ['Name', 'Scheme', 'State', 'DNS Name', 'Target Groups'],
          d.loadBalancers.map((lb) => [
            esc(lb.name),
            esc(lb.scheme),
            statusBadge(lb.state),
            esc(lb.dnsName),
            lb.targetGroups.length
              ? lb.targetGroups.map((tg) => esc(tg.name + ' (' + tg.healthyCount + '/' + tg.totalTargets + ' healthy)')).join(', ')
              : '<span class="muted">None</span>'
          ])
        ));
        parts.push(renderTable('CloudFront CDN Distributions', ['ID', 'Domain', 'Aliases', 'Status', 'Enabled'],
          (d.cloudFrontDistributions || []).map((cf) => [esc(cf.id), esc(cf.domainName), esc((cf.aliases || []).join(', ') || '-'), statusBadge(cf.status), cf.enabled ? 'Yes' : 'No'])
        ));
        parts.push(renderTable('VPCs', ['VPC ID', 'Name', 'CIDR', 'Default'],
          d.vpcs.map((v) => [esc(v.vpcId), esc(v.name), esc(v.cidrBlock), v.isDefault ? 'Yes' : 'No'])
        ));
      }
      if (activeTab === 'all' || activeTab === 'messaging') {
        parts.push(renderTable('SQS Queues', ['Name', 'Type', 'Available', 'In-Flight', 'DLQ'],
          (d.sqsQueues || []).map((q) => [esc(q.name), q.isFifo ? 'FIFO' : 'Standard', esc(q.messagesAvailable), esc(q.messagesInFlight), q.hasDlq ? 'Yes' : 'No'])
        ));
        parts.push(renderTable('SNS Topics', ['Name', 'Topic ARN'],
          (d.snsTopics || []).map((t) => [esc(t.name), esc(t.arn)])
        ));
      }
      if (activeTab === 'all' || activeTab === 'data') {
        parts.push(renderTable('RDS Databases', ['Identifier', 'Engine', 'Class', 'Status', 'Endpoint', 'Multi-AZ', 'Public'],
          d.rdsDatabases.map((r) => [esc(r.identifier), esc(r.engine + ' ' + r.engineVersion), esc(r.instanceClass), statusBadge(r.status), esc(r.endpoint), r.multiAz ? 'Yes' : 'No', r.publiclyAccessible ? '<span class="badge err">YES</span>' : 'No'])
        ));
        parts.push(renderTable('S3 Buckets', ['Bucket Name', 'Region', 'Created'],
          d.s3Buckets.map((b) => [esc(b.name), esc(b.region), esc(b.createdAt)])
        ));
      }
      if (activeTab === 'all' || activeTab === 'stacks') {
        parts.push(renderTable('Managed CloudFormation Stacks', ['Stack Name', 'Status', 'Updated'],
          d.cloudFormationStacks.map((st) => [esc(st.stackName), statusBadge(st.status), esc(st.lastUpdated)])
        ));
        parts.push(renderTable('Local Deployment Manifests', ['App', 'Env', 'Region', 'Orchestration', 'Status', 'Endpoint'],
          d.localDeployments.map((m) => [esc(m.applicationName), esc(m.environment), esc(m.region), esc(m.orchestrationMode), statusBadge(m.status), esc(m.endpoints?.domainUrl || m.endpoints?.albDnsName || m.endpoints?.rdsEndpoint || '-')])
        ));
      }
      if (activeTab === 'all' || activeTab === 'history') {
        parts.push(renderTable('Recent Operation History (Redacted)', ['Time', 'Type', 'Resource ID', 'Operation', 'Status'],
          d.recentOperations.map((o) => [esc(o.timestamp.slice(0, 19).replace('T', ' ')), esc(o.resourceType), esc(o.resourceId), esc(o.operation), statusBadge(o.status)])
        ));
      }

      document.getElementById('sections').innerHTML = parts.join('');
    }

    function setTab(id) { activeTab = id; render(); }

    async function loadRegions(currentRegion) {
      const res = await fetch('/api/regions');
      const data = await res.json();
      const sel = document.getElementById('region-select');
      sel.innerHTML = data.regions.map((r) => '<option value="' + esc(r.code) + '"' + (r.code === currentRegion ? ' selected' : '') + '>' + esc(r.code + ' — ' + r.name) + '</option>').join('');
    }

    async function refresh() {
      const btn = document.getElementById('refresh-btn');
      btn.textContent = 'Loading...';
      try {
        const res = await fetch('/api/overview');
        currentData = await res.json();
        await loadRegions(currentData.session.region);
        render();
      } finally {
        btn.textContent = 'Refresh';
      }
    }

    document.getElementById('refresh-btn').addEventListener('click', refresh);
    document.getElementById('search').addEventListener('input', render);
    document.getElementById('region-select').addEventListener('change', async (e) => {
      await fetch('/api/region', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ region: e.target.value }),
      });
      await refresh();
    });

    setInterval(() => {
      if (document.getElementById('auto-refresh').checked) refresh();
    }, 15000);

    refresh();
  </script>
</body>
</html>`;
}
