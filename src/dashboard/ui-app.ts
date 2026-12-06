export function renderDashboardClientScript(): string {
  return `
const state = {
  page: 'overview',
  overview: null,
  search: '',
  pendingConfirm: null,
  logs: [],
  latestLogSeq: 0,
  jobs: [],
  logMeta: { level: 'info', consoleLogging: true, logFilePath: '' },
  activeJobId: null,
  activeJobTargetId: null,
  logDrawerOpen: false,
  logStream: null,
  org: {
    companyName: 'Acme',
    companySlug: 'acme',
    githubOrg: 'acme-corp',
    baseDomain: 'example.com',
    sharedAlbName: 'shared-app-lb',
  },
};

const NAV_ITEMS = [
  { group: 'Monitor & Deploy' },
  { id: 'overview', label: 'Live Overview' },
  { id: 'server-logs', label: 'Server Logs & Jobs' },
  { id: 'bluegreen-github', label: 'Blue/Green EC2 + GitHub' },
  { id: 'react-frontend', label: 'React S3 + CloudFront + GH' },
  { id: 'deploy', label: 'Deploy & Blueprints' },
  { id: 'discovery', label: 'Discovery & Import' },
  { id: 'reconcile', label: 'Update & Reconcile' },
  { id: 'delete', label: 'Safe Deletion Center' },
  { group: 'Core Infrastructure' },
  { id: 's3-iam', label: 'S3 & IAM Policies' },
  { id: 'networking', label: 'VPC & Security Groups' },
  { id: 'ec2', label: 'EC2 Instances' },
  { id: 'rds', label: 'RDS & ECS Wiring' },
  { id: 'containers', label: 'ECS Fargate & ECR' },
  { id: 'alb-dns', label: 'ALB, Domains & SSL' },
  { group: 'Serverless & Ops' },
  { id: 'serverless', label: 'Lambda, Logs, Secrets, SQS, CDN' },
  { id: 'history-settings', label: 'History & Settings' },
];

function esc(v) {
  return String(v ?? '-').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}

function badge(s) {
  const v = String(s || '').toLowerCase();
  const cls = ['running','active','available','issued','succeeded','deployed','create_complete','update_complete'].includes(v)
    ? 'ok'
    : ['failed','terminated','stopped','rollback','cancelled','missing'].some((k) => v.includes(k))
      ? 'err'
      : 'warn-b';
  return '<span class="badge ' + cls + '">' + esc(s) + '</span>';
}

function toast(msg, kind = 'info') {
  const box = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 5500);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || ('Request failed: ' + res.status));
  }
  return data;
}

function openDestructiveModal({ title, summary, expectedText, onConfirm }) {
  const acct = state.overview?.session?.accountId || '';
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-summary').textContent = summary + ' | Active AWS Account: ' + acct;
  document.getElementById('modal-account').value = acct;
  document.getElementById('modal-confirm-text').placeholder = 'Type: ' + expectedText;
  document.getElementById('modal-confirm-text').value = '';
  state.pendingConfirm = { expectedText, onConfirm };
  document.getElementById('confirm-modal').classList.add('open');
}

function closeDestructiveModal() {
  document.getElementById('confirm-modal').classList.remove('open');
  state.pendingConfirm = null;
}

function renderSidebar() {
  document.getElementById('sidebar').innerHTML =
    '<div class="brand-box"><h1>AWS INFRA MANAGER</h1><p>Local Full-Stack Control Plane</p></div>' +
    NAV_ITEMS.map((item) => {
      if (item.group) return '<div class="nav-group">' + esc(item.group) + '</div>';
      const href = item.id === 'overview' ? '/' : '/' + item.id;
      return '<a class="nav-btn ' + (state.page === item.id ? 'active' : '') + '" href="' + esc(href) + '" data-page="' + esc(item.id) + '" onclick="event.preventDefault(); goPage(\\'' + item.id + '\\')">' + esc(item.label) + '</a>';
    }).join('');
}

function tableHtml(title, headers, rows, rightControls = '') {
  const q = state.search.trim().toLowerCase();
  const filtered = q ? rows.filter((r) => r.some((c) => String(c).toLowerCase().includes(q))) : rows;
  const body = filtered.length
    ? filtered.map((r) => '<tr>' + r.map((c) => '<td>' + c + '</td>').join('') + '</tr>').join('')
    : '<tr><td colspan="' + headers.length + '" class="muted">No items</td></tr>';
  return '<div class="card"><h3><span>' + esc(title) + ' (' + filtered.length + ')</span><div>' + rightControls + '</div></h3>' +
    '<table><thead><tr>' + headers.map((h) => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' + body + '</tbody></table></div>';
}

async function loadOverview() {
  state.overview = await api('/api/overview');
  if (state.overview.organization) state.org = state.overview.organization;
  const s = state.overview.session;
  document.getElementById('session-meta').innerHTML =
    'Account: <strong>' + esc(s.accountId) + '</strong> | Profile: <strong>' + esc(s.profileName || 'default-chain') +
    '</strong> | Region: <strong>' + esc(s.region) + '</strong> | ' + esc(s.arn);
  const regData = await api('/api/regions').catch(() => ({ regions: [{ code: s.region, name: s.region }] }));
  const sel = document.getElementById('region-select');
  sel.innerHTML = regData.regions.map((r) => '<option value="' + esc(r.code) + '"' + (r.code === s.region ? ' selected' : '') + '>' + esc(r.code) + '</option>').join('');
}

function getValidPageIds() {
  return NAV_ITEMS.filter((i) => i.id).map((i) => i.id);
}

function resolvePageFromLocation() {
  const valid = new Set(getValidPageIds());
  const rawPath = (window.location.pathname || '/').split('/').filter(Boolean)[0] || '';
  if (rawPath && valid.has(rawPath)) return rawPath;
  const hashId = (window.location.hash || '').slice(1).split('/').filter(Boolean)[0] || '';
  if (hashId && valid.has(hashId)) return hashId;
  const qPage = new URLSearchParams(window.location.search || '').get('page');
  if (qPage && valid.has(qPage)) return qPage;
  return 'overview';
}

async function goPage(pageId, opts = {}) {
  const valid = new Set(getValidPageIds());
  const targetPage = valid.has(pageId) ? pageId : 'overview';
  state.page = targetPage;

  const navMeta = NAV_ITEMS.find((i) => i.id === targetPage);
  document.title = 'AWS Infrastructure Manager — ' + (navMeta ? navMeta.label : targetPage);

  if (!opts.skipPush && window.history && typeof window.history.pushState === 'function') {
    const basePath = targetPage === 'overview' ? '/' : '/' + targetPage;
    const nextUrl = opts.search ? basePath + opts.search : basePath;
    if (window.location.pathname + window.location.search !== nextUrl) {
      window.history.pushState({ page: targetPage }, '', nextUrl);
    }
  }

  renderSidebar();
  await renderPage(opts);
}

async function renderPage(opts = {}) {
  const main = document.getElementById('main-view');
  main.innerHTML = '<div class="card"><span class="muted">Loading ' + esc(state.page) + '...</span></div>';
  try {
    if (!state.overview) await loadOverview();
    const urlParams = opts.initialParams || new URLSearchParams(window.location.search || '');
    const qRegion = urlParams.get('region') || undefined;
    const qPreset = urlParams.get('preset') || undefined;
    switch (state.page) {
      case 'overview': return await viewOverview(main);
      case 'server-logs': return await viewServerLogsAndJobs(main);
      case 'bluegreen-github': {
        await viewBlueGreenGitHub(main, qRegion);
        if (qPreset && document.getElementById('bg-preset')) {
          const sel = document.getElementById('bg-preset');
          if (Array.from(sel.options).some((o) => o.value === qPreset)) {
            sel.value = qPreset;
            applyBgPreset();
          }
        }
        return;
      }
      case 'react-frontend': {
        await viewReactFrontendGitHub(main, qRegion);
        if (qPreset && document.getElementById('rf-preset')) {
          const sel = document.getElementById('rf-preset');
          if (Array.from(sel.options).some((o) => o.value === qPreset)) {
            sel.value = qPreset;
            applyRfPreset();
          }
        }
        return;
      }
      case 'deploy': return await viewDeployAndBlueprints(main);
      case 'discovery': return await viewDiscovery(main);
      case 'reconcile': return await viewReconcile(main);
      case 'delete': return await viewSafeDeletion(main);
      case 's3-iam': return await viewS3AndIam(main);
      case 'networking': return await viewNetworking(main);
      case 'ec2': return await viewEc2(main);
      case 'rds': return await viewRds(main);
      case 'containers': return await viewContainers(main);
      case 'alb-dns': return await viewAlbDomainsSsl(main);
      case 'serverless': return await viewServerlessOps(main);
      case 'history-settings': return await viewHistorySettings(main);
    }
  } catch (err) {
    main.innerHTML = '<div class="card"><h3 style="color:#fca5a5;">Error</h3><p>' + esc(err.message) + '</p></div>';
    toast(err.message, 'error');
  }
}

async function connectProfileFromOverview(useDefaultChain) {
  try {
    const profileName = document.getElementById('ov-prof-sel')?.value || '';
    const region = document.getElementById('region-select')?.value || undefined;
    await api('/api/session/profile', {
      method: 'POST',
      body: JSON.stringify({
        profileName: useDefaultChain ? undefined : profileName,
        useDefaultChain: Boolean(useDefaultChain),
        region,
        allowAccountSwitch: true,
      }),
    });
    await loadOverview();
    toast('AWS session connected!', 'success');
    await renderPage();
  } catch (e) { toast(e.message, 'error'); }
}

async function connectTempKeysFromOverview() {
  try {
    await api('/api/session/credentials', {
      method: 'POST',
      body: JSON.stringify({
        accessKeyId: document.getElementById('ov-ak').value.trim(),
        secretAccessKey: document.getElementById('ov-sk').value.trim(),
        sessionToken: document.getElementById('ov-st').value.trim() || undefined,
        region: document.getElementById('region-select')?.value || undefined,
        allowAccountSwitch: true,
      }),
    });
    await loadOverview();
    toast('Temporary in-memory AWS session connected!', 'success');
    await renderPage();
  } catch (e) { toast(e.message, 'error'); }
}

async function viewOverview(main) {
  await loadOverview();
  const d = state.overview;
  if (d.authenticated === false) {
    const profiles = d.discoveredProfiles || [];
    main.innerHTML =
      '<div class="card"><h3>Connect AWS Account</h3>' +
        '<p class="muted">No active AWS session yet. Select a local profile from <code>~/.aws</code>, retry the default credential chain, or enter temporary credentials in memory (never written to disk).</p>' +
        '<div class="form-grid">' +
          '<div class="field"><label>Discovered Local AWS Profiles</label><select id="ov-prof-sel">' +
            (profiles.length ? profiles.map((p) => '<option value="' + esc(p.name) + '">' + esc(p.name + (p.isSso ? ' (SSO)' : '')) + '</option>').join('') : '<option value="">No profiles found in ~/.aws</option>') +
          '</select></div>' +
        '</div>' +
        '<div class="row-actions" style="margin-bottom:14px;">' +
          (profiles.length ? '<button class="primary" onclick="connectProfileFromOverview(false)">Connect Selected Profile</button>' : '') +
          '<button onclick="connectProfileFromOverview(true)">Try Default Credential Chain</button>' +
        '</div>' +
        '<div class="form-grid">' +
          '<div class="field"><label>Temporary Access Key ID</label><input id="ov-ak" placeholder="AKIA..." /></div>' +
          '<div class="field"><label>Temporary Secret Access Key</label><input id="ov-sk" type="password" /></div>' +
          '<div class="field"><label>Session Token (optional)</label><input id="ov-st" type="password" /></div>' +
        '</div>' +
        '<button class="primary" onclick="connectTempKeysFromOverview()">Connect with In-Memory Keys</button>' +
      '</div>';
    return;
  }
  const sm = d.summary;
  const kpis = [
    ['Running EC2', sm.runningEc2Count + ' / ' + sm.totalEc2Count, 'running / total'],
    ['ECS Services', sm.ecsServicesCount, sm.ecsClustersCount + ' cluster(s), ' + sm.ecsRunningTasksCount + ' tasks'],
    ['Lambda', sm.lambdaFunctionsCount, d.session.region],
    ['RDS Databases', sm.rdsInstancesCount, d.session.region],
    ['ALBs / CloudFront', sm.albCount + ' / ' + sm.cloudFrontDistributionsCount, 'L7 / CDN'],
    ['SQS / SNS', sm.sqsQueuesCount + ' / ' + sm.snsTopicsCount, 'queues / topics'],
    ['S3 / VPCs', sm.s3BucketsCount + ' / ' + sm.vpcsCount, 'buckets / networks'],
    ['CFN Stacks', sm.managedStacksCount, sm.localDeploymentsCount + ' local manifests'],
  ];
  main.innerHTML =
    '<div class="kpis">' + kpis.map(([l, v, sub]) => '<div class="kpi"><div class="label">' + esc(l) + '</div><div class="value">' + esc(v) + '</div><div class="sub">' + esc(sub) + '</div></div>').join('') + '</div>' +
    tableHtml('ECS Fargate Services', ['Cluster', 'Service', 'Status', 'Running/Desired', 'Task Def'],
      d.ecsServices.map((x) => [esc(x.clusterName), esc(x.serviceName), badge(x.status), esc(x.runningCount + '/' + x.desiredCount), esc(x.taskDefinition)])
    ) +
    tableHtml('EC2 Instances', ['ID', 'Name', 'Type', 'State', 'Private IP', 'Public IP'],
      d.ec2Instances.map((x) => [esc(x.instanceId), esc(x.name), esc(x.instanceType), badge(x.state), esc(x.privateIp), esc(x.publicIp)])
    ) +
    tableHtml('RDS Databases', ['Identifier', 'Engine', 'Class', 'Status', 'Endpoint', 'Public'],
      d.rdsDatabases.map((x) => [esc(x.identifier), esc(x.engine + ' ' + x.engineVersion), esc(x.instanceClass), badge(x.status), esc(x.endpoint), x.publiclyAccessible ? badge('YES') : 'No'])
    ) +
    tableHtml('Application Load Balancers & Target Health', ['Name', 'Scheme', 'State', 'DNS', 'Targets'],
      d.loadBalancers.map((lb) => [esc(lb.name), esc(lb.scheme), badge(lb.state), esc(lb.dnsName), lb.targetGroups.map((t) => esc(t.name + ' (' + t.healthyCount + '/' + t.totalTargets + ')')).join(', ') || '-'])
    );
}

function renderGhAccountSelectOptions(ghCliStatus) {
  const accounts = ghCliStatus?.accounts || [];
  if (!accounts.length) {
    return '<option value="">Active gh CLI account (default)</option>';
  }
  return accounts
    .map((a) => '<option value="' + esc(a.username) + '"' + (a.active ? ' selected' : '') + '>@' + esc(a.username) + ' (' + esc(a.host) + ')' + (a.active ? ' [active]' : '') + '</option>')
    .join('');
}

async function viewBlueGreenGitHub(main, overrideRegion) {
  const query = overrideRegion ? '?region=' + encodeURIComponent(overrideRegion) : '';
  const boot = await api('/api/bluegreen/bootstrap' + query);
  window._bgBoot = boot;
  window._bgStepState = {};
  window._bgStepStatus = {};
  if (boot.organization) state.org = boot.organization;
  const bgOrg = boot.organization || state.org || {};

  const presets = [
    ...boot.presets.map((p) => ({ id: p.id, label: p.label, data: p.defaults })),
    ...boot.savedTemplates.map((t) => ({ id: t.templateId || t.appName, label: 'Saved: ' + (t.templateId || t.appName), data: t })),
  ];
  window._bgPresets = presets;

  const ghPill = boot.ghCliStatus.authenticated
    ? '<span class="badge ok">gh CLI Authenticated (Will use gh CLI automatically)</span>'
    : boot.ghCliStatus.installed
      ? '<span class="badge warn-b">gh CLI installed (not logged in) — enter PAT or run gh auth login</span>'
      : '<span class="badge warn-b">gh CLI not installed — enter GitHub PAT (in-memory only)</span>';

  const instanceTypes = ['t3.micro', 't3.small', 't3.medium', 't3.large', 't4g.micro', 't4g.small', 't4g.medium', 'm6i.large'];
  const regionOpts = (boot.regions || [boot.session.region]).map((r) => '<option value="' + esc(r) + '"' + (r === boot.session.region ? ' selected' : '') + '>' + esc(r) + '</option>').join('');

  main.innerHTML =
    '<div class="card"><h3><span>Blue/Green EC2 + ECR + Shared ALB + GitHub CI/CD (DotNet / PHP / Python)</span>' + ghPill + '</h3>' +
      '<p class="muted">Deploy either <strong>One-by-One (Step 1a → 1g → Step 2 Secrets → Step 3 Merge → Step 4 Validate)</strong> or <strong>All Step 1 at Once</strong>. Every setting is editable and reconfigurable anytime.</p>' +
      '<div class="form-grid">' +
        '<div class="field"><label>Select Template / Server Preset</label><select id="bg-preset" onchange="applyBgPreset()">' + presets.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.label) + '</option>').join('') + '</select></div>' +
        '<div class="field"><label>AWS Region (reloadable anytime)</label><select id="bg-region" onchange="reloadBgRegion()">' + regionOpts + '</select></div>' +
        '<div class="field"><label>App Name (vars.APP_NAME)</label><input id="bg-app" /></div>' +
        '<div class="field"><label>Environment</label><select id="bg-env"><option value="production">production</option><option value="staging">staging</option><option value="development">development</option><option value="sandbox">sandbox</option></select></div>' +
        '<div class="field"><label>Domain / Host Header</label><input id="bg-domain" placeholder="' + esc('crm.api.' + (bgOrg.baseDomain || 'example.com')) + '" /></div>' +
      '</div>' +
    '</div>' +

    '<div class="card"><h3><span>Guided Deployment Stepper (One-by-One or Run All)</span><span id="bg-readiness-pill" class="badge warn-b">Step 1 Pending</span></h3>' +
      '<div id="bg-stepper-bar" class="form-grid"></div>' +
      '<div class="row-actions" style="margin-top:10px;">' +
        '<button class="primary" onclick="runNextBgStepUi()">Run Next Incomplete Step (One-by-One)</button>' +
        '<button onclick="provisionBgAwsUi()">Run All Step 1 AWS Resources (1a–1g)</button>' +
        '<button onclick="validateBgDeploymentUi()">Step 4: Validate Live Stack &amp; Health</button>' +
      '</div>' +
    '</div>' +

    '<div class="grid-2">' +
      '<div class="card"><h3><span>1. Shared ALB, Listener &amp; Route 53</span><button onclick="runBgSingleStepUi(\\'inspect-alb\\')">Run 1a: Inspect ALB</button></h3>' +
        (!boot.albs.length ? '<div style="margin-bottom:8px;"><span class="badge warn-b">No ALBs found in region</span> <button onclick="goPage(\\'alb-dns\\')">Create ALB First</button></div>' : '') +
        '<div class="form-grid">' +
          '<div class="field"><label>Shared ALB (e.g. ' + esc(bgOrg.sharedAlbName || 'shared-app-lb') + ')</label><select id="bg-alb" onchange="onBgAlbChange()">' +
            (boot.albs.length ? boot.albs.map((a) => '<option value="' + esc(a.arn) + '">' + esc(a.name + ' (' + a.vpcId + ')') + '</option>').join('') : '<option value="">No ALBs found in region</option>') +
          '</select></div>' +
          '<div class="field"><label>ALB Listener (HTTPS :443 preferred)</label><select id="bg-listener" onchange="onBgListenerChange()"></select></div>' +
          '<div class="field"><label>Listener Rule Mode (Create New or Update Existing)</label><select id="bg-rule-existing" onchange="onBgRuleSelect()"><option value="">Create New Weighted Host Rule</option></select></div>' +
          '<div class="field"><label>Rule Priority (auto non-conflicting)</label><input id="bg-priority" type="number" value="10" /></div>' +
          '<div class="field"><label>Blue / Green Traffic Weights (%)</label><div class="row-actions"><input id="bg-blue-weight" type="number" value="100" min="0" max="100" style="width:85px;" /><span>/</span><input id="bg-green-weight" type="number" value="0" min="0" max="100" style="width:85px;" /></div></div>' +
          '<div class="field"><label>Route 53 Hosted Zone</label><select id="bg-r53"><option value="">External DNS (Show CNAME target)</option>' + boot.route53Zones.map((z) => '<option value="' + esc(z.id) + '">' + esc(z.name) + '</option>').join('') + '</select></div>' +
        '</div>' +
        '<div class="row-actions" style="margin-top:8px;"><button onclick="runBgSingleStepUi(\\'alb-rule-and-dns\\')">Run 1f: Configure ALB Rule &amp; DNS</button></div>' +
      '</div>' +

      '<div class="card"><h3><span>2. Dedicated ECR &amp; Blue/Green Target Groups</span><span class="row-actions"><button onclick="runBgSingleStepUi(\\'ecr\\')">Run 1b: ECR</button><button onclick="runBgSingleStepUi(\\'target-groups\\')">Run 1e: TGs</button></span></h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>ECR Mode</label><select id="bg-ecr-mode"><option value="new">Create New Dedicated ECR Repo</option>' + boot.ecrRepositories.map((r) => '<option value="reuse:' + esc(r.name) + '">Reuse: ' + esc(r.name) + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>ECR Repository Name</label><input id="bg-ecr-name" /></div>' +
          '<div class="field"><label>Tag Mutability</label><select id="bg-ecr-mut"><option value="IMMUTABLE">IMMUTABLE</option><option value="MUTABLE">MUTABLE</option></select></div>' +
          '<div class="field"><label>Blue Target Group (New or Existing)</label><select id="bg-blue-tg"><option value="">Create New Blue Target Group</option>' + boot.targetGroups.map((t) => '<option value="' + esc(t.arn) + '">Reuse: ' + esc(t.name + ' (:' + t.port + ')') + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>Green Target Group (New or Existing)</label><select id="bg-green-tg"><option value="">Create New Green Target Group</option>' + boot.targetGroups.map((t) => '<option value="' + esc(t.arn) + '">Reuse: ' + esc(t.name + ' (:' + t.port + ')') + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>Health Check Path (vars.HEALTH_PATH)</label><input id="bg-health" value="/health" /></div>' +
          '<div class="field"><label>BLUE_PORT / GREEN_PORT / CONTAINER_PORT</label><div class="row-actions"><input id="bg-blue-port" type="number" value="5001" style="width:76px;" /><input id="bg-green-port" type="number" value="5002" style="width:76px;" /><input id="bg-container-port" type="number" value="80" style="width:76px;" /></div></div>' +
        '</div>' +
      '</div>' +
    '</div>' +

    '<div class="grid-2">' +
      '<div class="card"><h3><span>3. Dedicated EC2 Instance (Docker + SSM) &amp; Security Group</span><span class="row-actions"><button onclick="runBgSingleStepUi(\\'sg-and-iam\\')">Run 1c: SG+IAM</button><button onclick="runBgSingleStepUi(\\'ec2\\')">Run 1d: EC2</button></span></h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>EC2 Target</label><select id="bg-ec2-existing"><option value="">Launch New Dedicated EC2 (Docker+SSM)</option>' + boot.ec2Instances.map((i) => '<option value="' + esc(i.instanceId) + '">Reuse: ' + esc(i.instanceId + ' (' + i.name + ', ' + i.state + ')') + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>OS Family</label><select id="bg-os" onchange="onBgOsChange()"><option value="amazon-linux-2023">Amazon Linux 2023</option><option value="ubuntu">Ubuntu LTS</option></select></div>' +
          '<div class="field"><label>AMI ID</label><select id="bg-ami"></select></div>' +
          '<div class="field"><label>Instance Type</label><select id="bg-itype">' + instanceTypes.map((t) => '<option value="' + t + '"' + (t === 't3.small' ? ' selected' : '') + '>' + t + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>VPC Subnet (filtered by ALB VPC)</label><select id="bg-subnet"></select></div>' +
          '<div class="field"><label>Public IP on New EC2 (enable if subnet has no NAT)</label><select id="bg-ec2-pubip"><option value="false">false (Private/NAT/VPC Endpoints)</option><option value="true">true (Public Subnet Internet Egress)</option></select></div>' +
          '<div class="field"><label>Key Pair (optional; SSM enabled)</label><select id="bg-key"><option value="">None (SSM Only)</option>' + boot.keyPairs.map((k) => '<option value="' + esc(k.name) + '">' + esc(k.name) + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>Security Group</label><select id="bg-sg"><option value="">Create Isolated SG (Ports 5001/5002 from ALB SG only)</option>' + boot.securityGroups.map((g) => '<option value="' + esc(g.groupId) + '">Reuse: ' + esc(g.groupId + ' (' + g.groupName + ')') + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>EC2 IAM Instance Profile</label><select id="bg-iam-prof"><option value="">Create SSM + ECR Pull Role</option>' + boot.instanceProfiles.map((p) => '<option value="' + esc(p.name) + '">Reuse: ' + esc(p.name) + '</option>').join('') + '</select></div>' +
        '</div>' +
      '</div>' +

      '<div class="card"><h3><span>4. GitHub Repository, OIDC Role &amp; Branch Merge</span><button onclick="runBgSingleStepUi(\\'oidc-and-manifest\\')">Run 1g: OIDC+Manifest</button></h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>GitHub Repo URL or owner/repo</label><input id="bg-gh-repo" /></div>' +
          '<div class="field"><label>GitHub Auth Method</label><select id="bg-gh-mode"><option value="gh"' + (boot.ghCliStatus.authenticated ? ' selected' : '') + '>Use local gh CLI (when authenticated)</option><option value="pat"' + (!boot.ghCliStatus.authenticated ? ' selected' : '') + '>Use GitHub PAT (in-memory only)</option></select></div>' +
          '<div class="field"><label>gh CLI Account (' + ((boot.ghCliStatus.accounts || []).length) + ' detected)</label><select id="bg-gh-user">' + renderGhAccountSelectOptions(boot.ghCliStatus) + '</select></div>' +
          '<div class="field"><label>GitHub Token / PAT (optional if gh logged in)</label><input id="bg-gh-token" type="password" placeholder="ghp_... (never saved)" /></div>' +
          '<div class="field"><label>AWS_ROLE_ARN (GitHub OIDC)</label><select id="bg-oidc-role"><option value="">Create Scoped GitHub OIDC Role</option>' + boot.iamRoles.map((r) => '<option value="' + esc(r.arn) + '">Reuse: ' + esc(r.name) + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>Source Branch (to merge)</label><select id="bg-src-branch"><option value="setup">setup</option><option value="main">main</option></select></div>' +
          '<div class="field"><label>Target Branch (triggers deploy.yml)</label><select id="bg-tgt-branch"><option value="main">main</option><option value="setup">setup</option></select></div>' +
        '</div>' +
        '<div class="row-actions">' +
          '<button onclick="loadBgBranches()">Fetch GitHub Branches</button>' +
          '<button onclick="saveBgTemplateUi()">Save Reusable Template</button>' +
          '<button onclick="reconfigureBgUi()">Update Routing &amp; Health Anytime</button>' +
          '<button class="primary" onclick="provisionBgAwsUi()">Step 1: Provision AWS Resources</button>' +
        '</div>' +
      '</div>' +
    '</div>' +

    '<div class="card"><h3><span>5. GitHub Secrets &amp; Variables Preview (Auto-Filled by Step 1 / Editable Anytime)</span><span id="bg-secrets-status" class="badge warn-b">Waiting for Step 1 outputs</span></h3>' +
      '<div class="form-grid">' +
        '<div class="field"><label>AWS_ROLE_ARN (from 1g)</label><input id="sec-role" oninput="renderBgStepperUi()" /></div>' +
        '<div class="field"><label>AWS_REGION</label><input id="sec-region" value="' + esc(boot.session.region) + '" oninput="renderBgStepperUi()" /></div>' +
        '<div class="field"><label>AWS_ACCOUNT_ID</label><input id="sec-acct" value="' + esc(boot.session.accountId) + '" oninput="renderBgStepperUi()" /></div>' +
        '<div class="field"><label>ECR_REPOSITORY (from 1b)</label><input id="sec-ecr" oninput="renderBgStepperUi()" /></div>' +
        '<div class="field"><label>EC2_INSTANCE_ID (from 1d)</label><input id="sec-ec2" oninput="renderBgStepperUi()" /></div>' +
        '<div class="field"><label>BLUE_TG_ARN (from 1e)</label><input id="sec-btg" oninput="renderBgStepperUi()" /></div>' +
        '<div class="field"><label>GREEN_TG_ARN (from 1e)</label><input id="sec-gtg" oninput="renderBgStepperUi()" /></div>' +
        '<div class="field"><label>LISTENER_RULE_ARN (from 1f)</label><input id="sec-rule" oninput="renderBgStepperUi()" /></div>' +
      '</div>' +
      '<div class="grid-2" style="margin-top:10px;">' +
        '<div class="field"><label>Extra Repository / Server Secrets (optional KEY=VALUE per line)</label><textarea id="sec-extra-secrets" rows="3" placeholder="DB_CONNECTION_STRING=...&#10;JWT_SECRET=..."></textarea></div>' +
        '<div class="field"><label>Extra Repository Variables (optional KEY=VALUE per line)</label><textarea id="sec-extra-vars" rows="3" placeholder="ASPNETCORE_ENVIRONMENT=Production"></textarea></div>' +
      '</div>' +
      '<div class="row-actions" style="margin-top:10px;align-items:center;">' +
        '<label class="muted" style="font-size:12px;display:flex;align-items:center;gap:6px;"><input type="checkbox" id="bg-unlock-secrets" onchange="renderBgStepperUi()" /> Allow Step 2/3 even if some Step 1 fields are empty</label>' +
      '</div>' +
      '<div class="row-actions" style="margin-top:8px;">' +
        '<button id="btn-bg-step2" class="primary" onclick="pushGitHubSecretsUi(false)">Step 2: Push Secrets &amp; Variables to GitHub</button>' +
        '<button id="btn-bg-step23" class="warn" onclick="pushGitHubSecretsUi(true)">Step 2 + 3: Push Secrets/Vars &amp; Merge Branch</button>' +
        '<button id="btn-bg-step3" onclick="mergeGitHubBranchOnlyUi()">Step 3 Only: Merge Branch</button>' +
        '<button onclick="validateBgDeploymentUi()">Step 4: Validate Deployment</button>' +
      '</div>' +
    '</div>' +
    '<div id="bg-step-box"></div>' +
    '<div id="bg-out"></div>';

  onBgOsChange();
  onBgAlbChange();
  applyBgPreset();
  renderBgStepperUi();
}

function applyBgPreset() {
  const id = document.getElementById('bg-preset').value;
  const preset = (window._bgPresets || []).find((p) => p.id === id);
  if (!preset) return;
  const d = preset.data;
  document.getElementById('bg-app').value = d.appName || '';
  document.getElementById('bg-domain').value = d.domainName || '';
  document.getElementById('bg-ecr-name').value = (d.ecr && d.ecr.repositoryName) || d.appName || '';
  document.getElementById('sec-ecr').value = (d.ecr && d.ecr.repositoryName) || d.appName || '';
  document.getElementById('bg-gh-repo').value = d.githubRepo || (d.github && d.github.repoUrlOrSlug) || '';
  if (d.blueGreen) {
    document.getElementById('bg-blue-port').value = d.blueGreen.bluePort || 5001;
    document.getElementById('bg-green-port').value = d.blueGreen.greenPort || 5002;
    document.getElementById('bg-container-port').value = d.blueGreen.containerPort || 80;
    document.getElementById('bg-health').value = d.blueGreen.healthCheckPath || '/health';
  }
  const albs = window._bgBoot?.albs || [];
  const preferred = albs.find((a) => a.name === (d.preferredAlbName || 'shared-app-lb'));
  if (preferred) {
    document.getElementById('bg-alb').value = preferred.arn;
    onBgAlbChange();
  }
  const domain = d.domainName || '';
  const r53Sel = document.getElementById('bg-r53');
  for (const opt of r53Sel.options) {
    const zName = opt.textContent.replace(/.$/, '');
    if (zName && (domain === zName || domain.endsWith('.' + zName))) {
      r53Sel.value = opt.value;
      break;
    }
  }
}

function onBgOsChange() {
  const os = document.getElementById('bg-os').value;
  const amis = (window._bgBoot?.amis?.[os]) || [];
  const sel = document.getElementById('bg-ami');
  sel.innerHTML = amis.length
    ? amis.map((a) => '<option value="' + esc(a.imageId) + '">' + esc(a.imageId + ' — ' + a.name) + '</option>').join('')
    : '<option value="">No AMI discovered</option>';
}

function onBgAlbChange() {
  const albArn = document.getElementById('bg-alb').value;
  const alb = (window._bgBoot?.albs || []).find((a) => a.arn === albArn);
  const lSel = document.getElementById('bg-listener');
  const sSel = document.getElementById('bg-subnet');
  if (!alb) {
    lSel.innerHTML = '<option value="">Select ALB</option>';
    sSel.innerHTML = '';
    return;
  }
  const sortedListeners = [...alb.listeners].sort((a, b) => (b.port === 443 ? 1 : 0) - (a.port === 443 ? 1 : 0));
  lSel.innerHTML = sortedListeners.map((l) => '<option value="' + esc(l.arn) + '">' + esc(l.protocol + ':' + l.port + ' (hosts: ' + (l.existingHosts.join(', ') || 'none') + ')') + '</option>').join('');
  onBgListenerChange();

  const vpcSubnets = (window._bgBoot?.subnets || []).filter((s) => s.vpcId === alb.vpcId);
  sSel.innerHTML = vpcSubnets.map((s) => '<option value="' + esc(s.subnetId) + '">' + esc(s.subnetId + ' (' + (s.name || s.tier) + ' | ' + s.availabilityZone + ' | ' + s.tier + ')') + '</option>').join('');
}

function onBgListenerChange() {
  const albArn = document.getElementById('bg-alb').value;
  const listenerArn = document.getElementById('bg-listener').value;
  const alb = (window._bgBoot?.albs || []).find((a) => a.arn === albArn);
  const l = alb?.listeners?.find((x) => x.arn === listenerArn);
  if (l?.suggestedNextPriority) {
    document.getElementById('bg-priority').value = l.suggestedNextPriority;
  }
  const ruleSel = document.getElementById('bg-rule-existing');
  if (ruleSel) {
    const existingRules = l?.rules || [];
    ruleSel.innerHTML = '<option value="">Create New Weighted Host Rule</option>' +
      existingRules.map((r) => '<option value="' + esc(r.arn) + '">Update Rule (P' + r.priority + ': ' + esc((r.hosts || []).join(', ') || r.arn) + ')</option>').join('');
  }
}

function onBgRuleSelect() {
  const val = document.getElementById('bg-rule-existing').value;
  if (val) {
    document.getElementById('sec-rule').value = val;
  }
}

async function reloadBgRegion() {
  const region = document.getElementById('bg-region').value;
  document.getElementById('sec-region').value = region;
  await viewBlueGreenGitHub(document.getElementById('main-view'), region);
  toast('Loaded Blue/Green AWS resources for ' + region, 'success');
}

function newClientJobId() {
  return 'job-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
}

async function runWithStepTracking(targetBoxId, apiFn) {
  const jobId = newClientJobId();
  state.activeJobId = jobId;
  state.activeJobTargetId = targetBoxId;
  const box = document.getElementById(targetBoxId);
  if (box) box.innerHTML = '<div class="card"><span class="muted">Starting tracked operation (' + esc(jobId) + ')...</span></div>';

  const poller = setInterval(async () => {
    try {
      const [jobRes, logsRes] = await Promise.all([
        api('/api/jobs/' + encodeURIComponent(jobId)).catch(() => null),
        api('/api/server-logs?sinceSeq=' + state.latestLogSeq).catch(() => null),
      ]);
      if (logsRes && Array.isArray(logsRes.entries)) {
        ingestServerLogs(logsRes.entries, logsRes);
      }
      if (jobRes && jobRes.job) {
        upsertJobSnapshot(jobRes.job);
      }
    } catch {}
  }, 600);

  try {
    return await apiFn(jobId);
  } finally {
    clearInterval(poller);
    await refreshLogsNow();
  }
}

async function loadBgBranches() {
  try {
    const repoUrlOrSlug = document.getElementById('bg-gh-repo').value;
    const token = document.getElementById('bg-gh-token').value;
    const preferGhCli = document.getElementById('bg-gh-mode').value === 'gh';
    const ghUser = document.getElementById('bg-gh-user')?.value || undefined;
    const res = await api('/api/github/branches', {
      method: 'POST',
      body: JSON.stringify({ repoUrlOrSlug, token: token || undefined, preferGhCli, ghUser }),
    });
    const opts = res.branches.map((b) => '<option value="' + esc(b) + '">' + esc(b) + '</option>').join('');
    document.getElementById('bg-src-branch').innerHTML = opts;
    document.getElementById('bg-tgt-branch').innerHTML = opts;
    if (res.branches.includes('setup')) document.getElementById('bg-src-branch').value = 'setup';
    if (res.branches.includes('main')) document.getElementById('bg-tgt-branch').value = 'main';
    toast('Loaded ' + res.branches.length + ' branch(es) from ' + res.owner + '/' + res.repo, 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function saveBgTemplateUi() {
  try {
    const appName = document.getElementById('bg-app').value.trim();
    await api('/api/bluegreen/templates', {
      method: 'POST',
      body: JSON.stringify({
        templateName: appName,
        template: {
          templateId: appName,
          appName,
          environment: document.getElementById('bg-env').value,
          region: document.getElementById('bg-region').value,
          domainName: document.getElementById('bg-domain').value.trim(),
          ecr: { repositoryName: document.getElementById('bg-ecr-name').value.trim() },
          blueGreen: {
            bluePort: Number(document.getElementById('bg-blue-port').value),
            greenPort: Number(document.getElementById('bg-green-port').value),
            containerPort: Number(document.getElementById('bg-container-port').value),
            healthCheckPath: document.getElementById('bg-health').value.trim(),
          },
          github: {
            repoUrlOrSlug: document.getElementById('bg-gh-repo').value.trim(),
            sourceBranch: document.getElementById('bg-src-branch').value,
            targetBranch: document.getElementById('bg-tgt-branch').value,
          },
        },
      }),
    });
    toast('Saved reusable template "' + appName + '.bluegreen.yaml"', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

function parseKvLines(text) {
  const out = {};
  for (const rawLine of String(text || '').split('\\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function collectBgConfigPayload() {
  const ecrMode = document.getElementById('bg-ecr-mode').value;
  const useExistingEcr = ecrMode.startsWith('reuse:');
  const repoName = useExistingEcr ? ecrMode.slice(6) : document.getElementById('bg-ecr-name').value.trim();
  const roleChoice = document.getElementById('bg-oidc-role').value;
  const st = window._bgStepState || {};

  return {
    templateId: document.getElementById('bg-preset').value,
    appName: document.getElementById('bg-app').value.trim(),
    environment: document.getElementById('bg-env').value,
    region: document.getElementById('bg-region').value,
    domainName: document.getElementById('bg-domain').value.trim(),
    albArn: document.getElementById('bg-alb').value,
    listenerArn: document.getElementById('bg-listener').value,
    existingListenerRuleArn: document.getElementById('bg-rule-existing').value || document.getElementById('sec-rule').value.trim() || undefined,
    listenerRulePriority: Number(document.getElementById('bg-priority').value),
    route53HostedZoneId: document.getElementById('bg-r53').value || undefined,
    ec2: {
      existingInstanceId: document.getElementById('bg-ec2-existing').value || document.getElementById('sec-ec2').value.trim() || st.ec2InstanceId || undefined,
      osFamily: document.getElementById('bg-os').value,
      amiId: document.getElementById('bg-ami').value,
      instanceType: document.getElementById('bg-itype').value,
      subnetId: document.getElementById('bg-subnet').value,
      keyName: document.getElementById('bg-key').value || undefined,
      associatePublicIp: document.getElementById('bg-ec2-pubip')?.value === 'true',
      rootVolumeSizeGb: 30,
      existingSecurityGroupId: document.getElementById('bg-sg').value || st.securityGroupId || undefined,
      existingInstanceProfileNameOrArn: document.getElementById('bg-iam-prof').value || st.ec2IamProfile || undefined,
    },
    ecr: {
      repositoryName: repoName,
      useExisting: useExistingEcr,
      imageTagMutability: document.getElementById('bg-ecr-mut').value,
    },
    blueGreen: {
      bluePort: Number(document.getElementById('bg-blue-port').value),
      greenPort: Number(document.getElementById('bg-green-port').value),
      containerPort: Number(document.getElementById('bg-container-port').value),
      healthCheckPath: document.getElementById('bg-health').value.trim(),
      existingBlueTgArn: document.getElementById('bg-blue-tg').value || document.getElementById('sec-btg').value.trim() || st.blueTgArn || undefined,
      existingGreenTgArn: document.getElementById('bg-green-tg').value || document.getElementById('sec-gtg').value.trim() || st.greenTgArn || undefined,
    },
    github: {
      repoUrlOrSlug: document.getElementById('bg-gh-repo').value.trim(),
      sourceBranch: document.getElementById('bg-src-branch').value,
      targetBranch: document.getElementById('bg-tgt-branch').value,
      existingAwsRoleArn: roleChoice || document.getElementById('sec-role').value.trim() || st.awsRoleArn || undefined,
      createOidcRole: !roleChoice,
    },
  };
}

function applyBgStepStateToInputs(st) {
  if (!st) return;
  if (st.ecrRepositoryName) document.getElementById('sec-ecr').value = st.ecrRepositoryName;
  if (st.ec2InstanceId) document.getElementById('sec-ec2').value = st.ec2InstanceId;
  if (st.blueTgArn) document.getElementById('sec-btg').value = st.blueTgArn;
  if (st.greenTgArn) document.getElementById('sec-gtg').value = st.greenTgArn;
  if (st.listenerRuleArn) document.getElementById('sec-rule').value = st.listenerRuleArn;
  if (st.awsRoleArn) document.getElementById('sec-role').value = st.awsRoleArn;
  if (st.suggestedRulePriority) document.getElementById('bg-priority').value = st.suggestedRulePriority;
}

function renderBgStepperUi() {
  const bar = document.getElementById('bg-stepper-bar');
  if (!bar) return;
  const steps = (window._bgBoot?.oneByOneSteps) || [
    { key: 'inspect-alb', label: '1a. ALB & Listener' },
    { key: 'ecr', label: '1b. ECR Repo' },
    { key: 'sg-and-iam', label: '1c. SG & IAM' },
    { key: 'ec2', label: '1d. EC2 Host' },
    { key: 'target-groups', label: '1e. Blue/Green TGs' },
    { key: 'alb-rule-and-dns', label: '1f. ALB Rule & DNS' },
    { key: 'oidc-and-manifest', label: '1g. OIDC & Manifest' },
  ];
  const st = window._bgStepStatus || {};

  const requiredFilled = [
    ['AWS_ROLE_ARN', document.getElementById('sec-role')?.value.trim()],
    ['AWS_REGION', document.getElementById('sec-region')?.value.trim()],
    ['AWS_ACCOUNT_ID', document.getElementById('sec-acct')?.value.trim()],
    ['ECR_REPOSITORY', document.getElementById('sec-ecr')?.value.trim()],
    ['EC2_INSTANCE_ID', document.getElementById('sec-ec2')?.value.trim()],
    ['BLUE_TG_ARN', document.getElementById('sec-btg')?.value.trim()],
    ['GREEN_TG_ARN', document.getElementById('sec-gtg')?.value.trim()],
    ['LISTENER_RULE_ARN', document.getElementById('sec-rule')?.value.trim()],
  ];
  const missing = requiredFilled.filter(([, v]) => !v).map(([k]) => k);
  const unlockOverride = Boolean(document.getElementById('bg-unlock-secrets')?.checked);
  const secretsReady = missing.length === 0;

  bar.innerHTML = steps.map((s) => {
    const stateVal = st[s.key] || 'pending';
    return '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
        '<strong style="font-size:12px;">' + esc(s.label) + '</strong>' + badge(stateVal === 'done' ? 'succeeded' : stateVal) +
      '</div>' +
      '<div class="row-actions" style="margin-top:6px;">' +
        '<button onclick="runBgSingleStepUi(\\'' + esc(s.key) + '\\')">' + (stateVal === 'done' ? 'Re-run' : 'Run Step') + '</button>' +
      '</div>' +
    '</div>';
  }).join('') +
  '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><strong style="font-size:12px;">2. GitHub Secrets</strong>' + badge(st['github-secrets'] === 'done' ? 'succeeded' : (secretsReady ? 'active' : 'pending')) + '</div>' +
    '<div class="row-actions" style="margin-top:6px;"><button onclick="pushGitHubSecretsUi(false)">Push Secrets</button></div>' +
  '</div>' +
  '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><strong style="font-size:12px;">3. Merge Branch</strong>' + badge(st['github-merge'] === 'done' ? 'succeeded' : 'pending') + '</div>' +
    '<div class="row-actions" style="margin-top:6px;"><button onclick="mergeGitHubBranchOnlyUi()">Merge</button></div>' +
  '</div>' +
  '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><strong style="font-size:12px;">4. Validate Live</strong>' + badge(st['validate'] === 'done' ? 'succeeded' : 'pending') + '</div>' +
    '<div class="row-actions" style="margin-top:6px;"><button onclick="validateBgDeploymentUi()">Validate</button></div>' +
  '</div>';

  const pill = document.getElementById('bg-readiness-pill');
  if (pill) {
    pill.className = 'badge ' + (secretsReady ? 'ok' : 'warn-b');
    pill.textContent = secretsReady ? 'Step 1 Ready for Step 2' : 'Missing: ' + missing.length + ' Step 1 output(s)';
  }
  const secStatus = document.getElementById('bg-secrets-status');
  if (secStatus) {
    secStatus.className = 'badge ' + (secretsReady ? 'ok' : 'warn-b');
    secStatus.textContent = secretsReady
      ? 'All 8 secrets ready to push'
      : 'Complete Step 1 (missing: ' + missing.join(', ') + ')';
  }
  const b2 = document.getElementById('btn-bg-step2');
  const b23 = document.getElementById('btn-bg-step23');
  if (b2) b2.disabled = !secretsReady && !unlockOverride;
  if (b23) b23.disabled = !secretsReady && !unlockOverride;
}

async function runBgSingleStepUi(stepKey) {
  try {
    const payload = collectBgConfigPayload();
    const res = await runWithStepTracking('bg-step-box', (jobId) =>
      api('/api/bluegreen/provision-step', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          stepKey,
          config: payload,
          state: window._bgStepState || {},
        }),
      }),
    );
    if (res.job) upsertJobSnapshot(res.job);
    window._bgStepState = { ...(window._bgStepState || {}), ...(res.nextState || {}) };
    window._bgStepStatus = { ...(window._bgStepStatus || {}), [stepKey]: 'done' };
    applyBgStepStateToInputs(window._bgStepState);
    if (res.result) {
      document.getElementById('sec-role').value = res.result.githubSecrets.AWS_ROLE_ARN;
      document.getElementById('sec-ecr').value = res.result.githubSecrets.ECR_REPOSITORY;
      document.getElementById('sec-ec2').value = res.result.githubSecrets.EC2_INSTANCE_ID;
      document.getElementById('sec-btg').value = res.result.githubSecrets.BLUE_TG_ARN;
      document.getElementById('sec-gtg').value = res.result.githubSecrets.GREEN_TG_ARN;
      document.getElementById('sec-rule').value = res.result.githubSecrets.LISTENER_RULE_ARN;
    }
    renderBgStepperUi();
    document.getElementById('bg-out').innerHTML =
      '<div class="card"><h3>Step Complete: ' + esc(stepKey) + '</h3><p>' + esc(res.message || '') + '</p><pre class="codebox">' + esc(JSON.stringify(res.nextState || res.result || res, null, 2)) + '</pre></div>';
    toast(res.message || ('Step ' + stepKey + ' completed!'), 'success');
  } catch (e) {
    window._bgStepStatus = { ...(window._bgStepStatus || {}), [stepKey]: 'failed' };
    renderBgStepperUi();
    toast(e.message, 'error');
  }
}

async function runNextBgStepUi() {
  const order = ['inspect-alb', 'ecr', 'sg-and-iam', 'ec2', 'target-groups', 'alb-rule-and-dns', 'oidc-and-manifest'];
  const st = window._bgStepStatus || {};
  const nextStep = order.find((k) => st[k] !== 'done');
  if (nextStep) {
    await runBgSingleStepUi(nextStep);
    return;
  }
  if (st['github-secrets'] !== 'done') {
    await pushGitHubSecretsUi(false);
    return;
  }
  if (st['github-merge'] !== 'done') {
    await mergeGitHubBranchOnlyUi();
    return;
  }
  await validateBgDeploymentUi();
}

async function validateBgDeploymentUi() {
  try {
    const res = await runWithStepTracking('bg-step-box', (jobId) =>
      api('/api/bluegreen/validate', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          region: document.getElementById('bg-region').value,
          domainName: document.getElementById('bg-domain').value.trim(),
          healthCheckPath: document.getElementById('bg-health').value.trim(),
          albArn: document.getElementById('bg-alb').value || undefined,
          listenerArn: document.getElementById('bg-listener').value || undefined,
          listenerRuleArn: document.getElementById('sec-rule').value.trim() || document.getElementById('bg-rule-existing').value || undefined,
          ec2InstanceId: document.getElementById('sec-ec2').value.trim() || document.getElementById('bg-ec2-existing').value || undefined,
          blueTgArn: document.getElementById('sec-btg').value.trim() || document.getElementById('bg-blue-tg').value || undefined,
          greenTgArn: document.getElementById('sec-gtg').value.trim() || document.getElementById('bg-green-tg').value || undefined,
          repoUrlOrSlug: document.getElementById('bg-gh-repo').value.trim() || undefined,
          token: document.getElementById('bg-gh-token').value || undefined,
          preferGhCli: document.getElementById('bg-gh-mode').value === 'gh',
          ghUser: document.getElementById('bg-gh-user')?.value || undefined,
        }),
      }),
    );
    if (res.job) upsertJobSnapshot(res.job);
    const rep = res.report;
    window._bgStepStatus = { ...(window._bgStepStatus || {}), validate: rep.ok ? 'done' : 'failed' };
    renderBgStepperUi();
    document.getElementById('bg-out').innerHTML =
      '<div class="card"><h3><span>Step 4: Deployment Validation (' + esc(rep.summary) + ')</span>' + badge(rep.ok ? 'succeeded' : 'failed') + '</h3>' +
      table(['Check', 'Status', 'Details'], rep.checks.map((c) => [esc(c.label), badge(c.status === 'pass' ? 'succeeded' : c.status === 'fail' ? 'failed' : 'warn'), esc(c.detail)])) +
      '</div>';
    toast('Validation: ' + rep.summary, rep.ok ? 'success' : 'warn');
  } catch (e) { toast(e.message, 'error'); }
}

async function provisionBgAwsUi() {
  try {
    const payload = collectBgConfigPayload();

    toast('Provisioning isolated AWS resources (step-by-step logs active)...', 'info');
    const res = await runWithStepTracking('bg-step-box', (jobId) =>
      api('/api/bluegreen/provision', { method: 'POST', body: JSON.stringify({ ...payload, jobId }) }),
    );
    const r = res.result;
    if (res.job) upsertJobSnapshot(res.job);
    document.getElementById('sec-role').value = r.githubSecrets.AWS_ROLE_ARN;
    document.getElementById('sec-region').value = r.githubSecrets.AWS_REGION;
    document.getElementById('sec-acct').value = r.githubSecrets.AWS_ACCOUNT_ID;
    document.getElementById('sec-ecr').value = r.githubSecrets.ECR_REPOSITORY;
    document.getElementById('sec-ec2').value = r.githubSecrets.EC2_INSTANCE_ID;
    document.getElementById('sec-btg').value = r.githubSecrets.BLUE_TG_ARN;
    document.getElementById('sec-gtg').value = r.githubSecrets.GREEN_TG_ARN;
    document.getElementById('sec-rule').value = r.githubSecrets.LISTENER_RULE_ARN;

    window._bgStepState = {
      ecrRepositoryName: r.ecrRepositoryName,
      ecrRepositoryUri: r.ecrRepositoryUri,
      securityGroupId: r.securityGroupId,
      ec2IamProfile: r.ec2IamProfile,
      ec2InstanceId: r.ec2InstanceId,
      blueTgArn: r.blueTargetGroupArn,
      greenTgArn: r.greenTargetGroupArn,
      listenerRuleArn: r.listenerRuleArn,
      awsRoleArn: r.awsRoleArn,
      dnsStatus: r.dnsStatus,
    };
    window._bgStepStatus = {
      ...(window._bgStepStatus || {}),
      'inspect-alb': 'done',
      ecr: 'done',
      'sg-and-iam': 'done',
      ec2: 'done',
      'target-groups': 'done',
      'alb-rule-and-dns': 'done',
      'oidc-and-manifest': 'done',
    };
    renderBgStepperUi();

    document.getElementById('bg-out').innerHTML =
      '<div class="card"><h3>Provisioned AWS Resources (' + esc(r.appName) + ')</h3><p class="muted">' + esc(r.dnsStatus) + '</p><pre class="codebox">' + esc(JSON.stringify(r, null, 2)) + '</pre></div>';
    toast('AWS infrastructure provisioned! Review secrets below and click Step 2.', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function reconfigureBgUi() {
  try {
    const blueTgArn = document.getElementById('sec-btg').value.trim() || document.getElementById('bg-blue-tg').value;
    const greenTgArn = document.getElementById('sec-gtg').value.trim() || document.getElementById('bg-green-tg').value;
    const listenerRuleArn = document.getElementById('sec-rule').value.trim() || document.getElementById('bg-rule-existing').value;
    if (!blueTgArn || !greenTgArn || !listenerRuleArn) {
      toast('Select or fill Blue TG ARN, Green TG ARN, and Listener Rule ARN to reconfigure.', 'error');
      return;
    }
    const res = await runWithStepTracking('bg-step-box', (jobId) =>
      api('/api/bluegreen/reconfigure', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          appName: document.getElementById('bg-app').value.trim(),
          domainName: document.getElementById('bg-domain').value.trim(),
          region: document.getElementById('bg-region').value,
          albArn: document.getElementById('bg-alb').value || undefined,
          route53HostedZoneId: document.getElementById('bg-r53').value || undefined,
          ec2InstanceId: document.getElementById('sec-ec2').value.trim() || document.getElementById('bg-ec2-existing').value || undefined,
          blueTargetGroupArn: blueTgArn,
          greenTargetGroupArn: greenTgArn,
          listenerRuleArn,
          bluePort: Number(document.getElementById('bg-blue-port').value),
          greenPort: Number(document.getElementById('bg-green-port').value),
          blueWeight: Number(document.getElementById('bg-blue-weight').value),
          greenWeight: Number(document.getElementById('bg-green-weight').value),
          healthCheckPath: document.getElementById('bg-health').value.trim(),
        }),
      }),
    );
    if (res.job) upsertJobSnapshot(res.job);
    document.getElementById('bg-out').innerHTML =
      '<div class="card"><h3>Reconfigured Blue/Green Routing &amp; Health</h3><pre class="codebox">' + esc(JSON.stringify(res.result, null, 2)) + '</pre></div>';
    toast('Blue/Green target groups & listener rule updated!', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function pushGitHubSecretsUi(alsoMerge) {
  try {
    const repoUrlOrSlug = document.getElementById('bg-gh-repo').value.trim();
    const token = document.getElementById('bg-gh-token').value;
    const preferGhCli = document.getElementById('bg-gh-mode').value === 'gh';
    const ghUser = document.getElementById('bg-gh-user')?.value || undefined;
    const src = document.getElementById('bg-src-branch').value;
    const tgt = document.getElementById('bg-tgt-branch').value;
    if (alsoMerge && !confirm('Push secrets/variables AND merge "' + src + '" -> "' + tgt + '" on ' + repoUrlOrSlug + '?')) {
      return;
    }

    const extraSecrets = parseKvLines(document.getElementById('sec-extra-secrets')?.value);
    const extraVars = parseKvLines(document.getElementById('sec-extra-vars')?.value);
    const rawSecrets = {
      AWS_ROLE_ARN: document.getElementById('sec-role').value.trim(),
      AWS_REGION: document.getElementById('sec-region').value.trim(),
      AWS_ACCOUNT_ID: document.getElementById('sec-acct').value.trim(),
      ECR_REPOSITORY: document.getElementById('sec-ecr').value.trim(),
      EC2_INSTANCE_ID: document.getElementById('sec-ec2').value.trim(),
      BLUE_TG_ARN: document.getElementById('sec-btg').value.trim(),
      GREEN_TG_ARN: document.getElementById('sec-gtg').value.trim(),
      LISTENER_RULE_ARN: document.getElementById('sec-rule').value.trim(),
      ...extraSecrets,
    };
    const filteredSecrets = Object.fromEntries(
      Object.entries(rawSecrets).filter(([, v]) => String(v || '').trim().length > 0),
    );

    const res = await runWithStepTracking('bg-step-box', (jobId) =>
      api('/api/github/configure', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          repoUrlOrSlug,
          token: token || undefined,
          preferGhCli,
          ghUser,
          secrets: filteredSecrets,
          variables: {
            APP_NAME: document.getElementById('bg-app').value.trim(),
            BLUE_PORT: document.getElementById('bg-blue-port').value.trim(),
            GREEN_PORT: document.getElementById('bg-green-port').value.trim(),
            CONTAINER_PORT: document.getElementById('bg-container-port').value.trim(),
            HEALTH_PATH: document.getElementById('bg-health').value.trim(),
            ...extraVars,
          },
          mergeBranch: alsoMerge ? { base: tgt, head: src } : undefined,
        }),
      }),
    );

    if (res.job) upsertJobSnapshot(res.job);
    window._bgStepStatus = {
      ...(window._bgStepStatus || {}),
      'github-secrets': 'done',
      ...(res.mergeRes ? { 'github-merge': 'done' } : {}),
    };
    renderBgStepperUi();
    document.getElementById('bg-out').innerHTML = '<div class="card"><h3>GitHub Configuration Result (' + esc(res.secretsRes.method) + ')</h3><pre class="codebox">' + esc(JSON.stringify(res, null, 2)) + '</pre></div>';
    toast('GitHub secrets & variables updated via ' + res.secretsRes.method + (res.mergeRes ? ' + merged!' : '!'), 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function mergeGitHubBranchOnlyUi() {
  const repoUrlOrSlug = document.getElementById('bg-gh-repo').value.trim();
  const src = document.getElementById('bg-src-branch').value;
  const tgt = document.getElementById('bg-tgt-branch').value;
  if (!confirm('Merge branch "' + src + '" into "' + tgt + '" on ' + repoUrlOrSlug + '?')) return;
  try {
    const res = await runWithStepTracking('bg-step-box', (jobId) =>
      api('/api/github/merge', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          repoUrlOrSlug,
          token: document.getElementById('bg-gh-token').value || undefined,
          preferGhCli: document.getElementById('bg-gh-mode').value === 'gh',
          ghUser: document.getElementById('bg-gh-user')?.value || undefined,
          base: tgt,
          head: src,
        }),
      }),
    );
    window._bgStepStatus = { ...(window._bgStepStatus || {}), 'github-merge': 'done' };
    renderBgStepperUi();
    toast(res.message, 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function viewReactFrontendGitHub(main, overrideRegion) {
  const query = overrideRegion ? '?region=' + encodeURIComponent(overrideRegion) : '';
  const boot = await api('/api/react-frontend/bootstrap' + query);
  window._rfBoot = boot;
  window._rfStepState = {};
  window._rfStepStatus = {};
  if (boot.organization) state.org = boot.organization;
  const rfOrg = boot.organization || state.org || {};

  const presets = [
    ...boot.presets.map((p) => ({ id: p.id, label: p.label, data: p.defaults })),
    ...boot.savedTemplates.map((t) => ({
      id: t.templateId || t.appName,
      label: 'Saved: ' + (t.templateId || t.appName),
      data: {
        appName: t.appName,
        environment: t.environment,
        region: t.region,
        bucketName: (t.s3 && t.s3.bucketName) || '',
        versioning: t.s3 ? t.s3.versioning !== false : true,
        spaRoutingFallback: t.cloudFront ? t.cloudFront.spaRoutingFallback !== false : true,
        domainEnabled: Boolean(t.domain && t.domain.enabled),
        hostname: (t.domain && t.domain.hostname) || '',
        certificateMode: (t.domain && t.domain.certificateMode) || 'none',
        repoUrlOrSlug: (t.github && t.github.repoUrlOrSlug) || '',
        sourceBranch: (t.github && t.github.sourceBranch) || 'setup',
        targetBranch: (t.github && t.github.targetBranch) || 'main',
        viteApiBaseUrl: (t.github && t.github.viteApiBaseUrl) || '',
      },
    })),
  ];
  window._rfPresets = presets;

  const ghPill = boot.ghCliStatus.authenticated
    ? '<span class="badge ok">gh CLI Authenticated (Will use gh CLI automatically)</span>'
    : boot.ghCliStatus.installed
      ? '<span class="badge warn-b">gh CLI installed (not logged in) — enter PAT or run gh auth login</span>'
      : '<span class="badge warn-b">gh CLI not installed — enter GitHub PAT (in-memory only)</span>';

  main.innerHTML =
    '<div class="card"><h3><span>React Frontend S3 + CloudFront (OAC) + Optional Domain & GitHub CI/CD</span>' + ghPill + '</h3>' +
      '<p class="muted">Deploy either <strong>One-by-One (Step 1a → 1f → Step 2 Secrets → Step 3 Merge → Step 4 Validate)</strong> or <strong>All Step 1 at Once</strong>. Every setting stays editable &amp; reconfigurable anytime.</p>' +
      '<div class="form-grid">' +
        '<div class="field"><label>Select Frontend Template</label><select id="rf-preset" onchange="applyRfPreset()">' + presets.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.label) + '</option>').join('') + '</select></div>' +
        '<div class="field"><label>App Name</label><input id="rf-app" /></div>' +
        '<div class="field"><label>Environment</label><select id="rf-env"><option value="production">production</option><option value="staging">staging</option><option value="development">development</option><option value="sandbox">sandbox</option></select></div>' +
        '<div class="field"><label>AWS Region (vars.AWS_REGION — reloadable anytime)</label><select id="rf-region" onchange="reloadRfRegion()">' + boot.regions.map((r) => '<option value="' + esc(r) + '"' + (r === boot.session.region ? ' selected' : '') + '>' + esc(r) + '</option>').join('') + '</select></div>' +
      '</div>' +
    '</div>' +

    '<div class="card"><h3><span>Guided Frontend Stepper (One-by-One or Run All)</span><span id="rf-readiness-pill" class="badge warn-b">Step 1 Pending</span></h3>' +
      '<div id="rf-stepper-bar" class="form-grid"></div>' +
      '<div class="row-actions" style="margin-top:10px;">' +
        '<button class="primary" onclick="runNextRfStepUi()">Run Next Incomplete Step (One-by-One)</button>' +
        '<button onclick="provisionRfAwsUi()">Run All Step 1 S3 + CloudFront (1a–1f)</button>' +
        '<button onclick="validateRfDeploymentUi()">Step 4: Validate Live Frontend &amp; OAC</button>' +
      '</div>' +
    '</div>' +

    '<div class="grid-2">' +
      '<div class="card"><h3><span>1. Private S3 Bucket & CloudFront (OAC)</span><span class="row-actions"><button onclick="runRfSingleStepUi(\\'s3\\')">1a: S3</button><button onclick="runRfSingleStepUi(\\'cloudfront\\')">1c: CF</button><button onclick="runRfSingleStepUi(\\'s3-policy\\')">1d: OAC Policy</button></span></h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>S3 Bucket Mode</label><select id="rf-s3-mode" onchange="onRfS3ModeChange()"><option value="new">Create New Private S3 Bucket (OAC)</option>' + boot.s3Buckets.map((b) => '<option value="reuse:' + esc(b.name) + '">Reuse: ' + esc(b.name + ' (' + b.region + ')') + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>S3 Bucket Name (secrets.AWS_S3_BUCKET)</label><input id="rf-s3-name" /></div>' +
          '<div class="field"><label>S3 Versioning</label><select id="rf-s3-ver"><option value="true">Enabled</option><option value="false">Disabled</option></select></div>' +
          '<div class="field"><label>CloudFront Distribution</label><select id="rf-cf-existing"><option value="">Create New Distribution (Private S3 + OAC)</option>' + boot.cloudFrontDistributions.map((d) => '<option value="' + esc(d.id) + '">Reuse: ' + esc(d.id + ' (' + (d.aliases.join(', ') || d.domainName) + ')') + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>SPA Fallback (403/404 -> /index.html)</label><select id="rf-cf-spa"><option value="true">Enabled (React Router SPA)</option><option value="false">Disabled</option></select></div>' +
        '</div>' +
      '</div>' +

      '<div class="card"><h3><span>2. Optional Custom Domain & Certificate (us-east-1 ACM)</span><span class="row-actions"><button onclick="runRfSingleStepUi(\\'acm-cert\\')">1b: ACM</button><button onclick="runRfSingleStepUi(\\'route53-dns\\')">1e: DNS</button></span></h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>Domain Mapping</label><select id="rf-domain-enabled" onchange="onRfDomainToggle()"><option value="false">No Custom Domain (Use *.cloudfront.net)</option><option value="true">Map Custom Domain</option></select></div>' +
          '<div class="field"><label>Custom Hostname (e.g. ' + esc('app.' + (rfOrg.baseDomain || 'example.com')) + ')</label><input id="rf-domain" placeholder="' + esc('app.' + (rfOrg.baseDomain || 'example.com')) + '" /></div>' +
          '<div class="field"><label>Certificate Mode (CloudFront)</label><select id="rf-cert-mode" onchange="onRfCertModeChange()"><option value="none">No Custom Certificate (CloudFront Default Cert)</option><option value="existing-us-east-1">Use Existing us-east-1 ACM Certificate</option><option value="request-us-east-1">Request New us-east-1 ACM Certificate</option></select></div>' +
          '<div class="field" id="rf-acm-wrap"><label>Existing us-east-1 ACM Certificate</label><select id="rf-acm-arn"><option value="">-- Select ISSUED us-east-1 Certificate --</option>' + boot.usEast1Certificates.map((c) => '<option value="' + esc(c.arn) + '">' + esc(c.domainName + ' [' + c.status + ']') + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>Route 53 Hosted Zone (optional Alias + DNS validation)</label><select id="rf-r53"><option value="">External DNS (Show CNAME target)</option>' + boot.route53Zones.map((z) => '<option value="' + esc(z.id) + '">' + esc(z.name) + '</option>').join('') + '</select></div>' +
        '</div>' +
      '</div>' +
    '</div>' +

    '<div class="grid-2">' +
      '<div class="card"><h3><span>3. GitHub Repository, Vite Env & OIDC Role</span><button onclick="runRfSingleStepUi(\\'oidc-and-manifest\\')">1f: OIDC+Manifest</button></h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>GitHub Repo URL or owner/repo</label><input id="rf-gh-repo" /></div>' +
          '<div class="field"><label>GitHub Auth Method</label><select id="rf-gh-mode"><option value="gh"' + (boot.ghCliStatus.authenticated ? ' selected' : '') + '>Use local gh CLI (when authenticated)</option><option value="pat"' + (!boot.ghCliStatus.authenticated ? ' selected' : '') + '>Use GitHub PAT (in-memory only)</option></select></div>' +
          '<div class="field"><label>gh CLI Account (' + ((boot.ghCliStatus.accounts || []).length) + ' detected)</label><select id="rf-gh-user">' + renderGhAccountSelectOptions(boot.ghCliStatus) + '</select></div>' +
          '<div class="field"><label>GitHub Token / PAT (optional if gh logged in)</label><input id="rf-gh-token" type="password" placeholder="ghp_... (never saved)" /></div>' +
          '<div class="field"><label>AWS_ROLE_ARN (GitHub OIDC)</label><select id="rf-oidc-role"><option value="">Create Scoped S3+CloudFront OIDC Role</option>' + boot.iamRoles.map((r) => '<option value="' + esc(r.arn) + '">Reuse: ' + esc(r.name) + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>vars.VITE_API_BASE_URL</label><input id="rf-vite-url" placeholder="' + esc('https://api.' + (rfOrg.baseDomain || 'example.com')) + '" /></div>' +
          '<div class="field"><label>secrets.VITE_API_KEY (optional, in-memory only)</label><input id="rf-vite-key" type="password" placeholder="Optional Vite API key (never saved)" /></div>' +
          '<div class="field"><label>Source Branch (to merge)</label><select id="rf-src-branch"><option value="setup">setup</option><option value="main">main</option></select></div>' +
          '<div class="field"><label>Target Branch (triggers deploy.yml)</label><select id="rf-tgt-branch"><option value="main">main</option><option value="setup">setup</option></select></div>' +
        '</div>' +
        '<div class="row-actions">' +
          '<button onclick="loadRfBranches()">Fetch GitHub Branches</button>' +
          '<button onclick="saveRfTemplateUi()">Save Reusable Template</button>' +
          '<button onclick="updateRfDistributionUi()">Update CloudFront Domain / Cert / SPA Anytime</button>' +
          '<button class="primary" onclick="provisionRfAwsUi()">Step 1: Provision S3 + CloudFront</button>' +
        '</div>' +
      '</div>' +

      '<div class="card"><h3><span>4. GitHub Secrets &amp; Variables Preview (Auto-Filled by Step 1 / Editable Anytime)</span><span id="rf-secrets-status" class="badge warn-b">Waiting for Step 1 outputs</span></h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>secrets.AWS_ROLE_ARN (from 1f)</label><input id="rf-sec-role" oninput="renderRfStepperUi()" /></div>' +
          '<div class="field"><label>secrets.AWS_S3_BUCKET (from 1a)</label><input id="rf-sec-bucket" oninput="renderRfStepperUi()" /></div>' +
          '<div class="field"><label>secrets.CLOUDFRONT_DISTRIBUTION_ID (from 1c)</label><input id="rf-sec-cfid" oninput="renderRfStepperUi()" /></div>' +
          '<div class="field"><label>secrets.VITE_API_KEY (if provided)</label><input id="rf-sec-apikey" type="password" /></div>' +
          '<div class="field"><label>vars.AWS_REGION</label><input id="rf-var-region" value="' + esc(boot.session.region) + '" oninput="renderRfStepperUi()" /></div>' +
          '<div class="field"><label>vars.VITE_API_BASE_URL</label><input id="rf-var-apiurl" /></div>' +
        '</div>' +
        '<div class="grid-2" style="margin-top:8px;">' +
          '<div class="field"><label>Extra GitHub Secrets (optional KEY=VALUE per line)</label><textarea id="rf-extra-secrets" rows="2" placeholder="SENTRY_DSN=..."></textarea></div>' +
          '<div class="field"><label>Extra GitHub Variables (optional KEY=VALUE per line)</label><textarea id="rf-extra-vars" rows="2" placeholder="VITE_APP_ENV=production"></textarea></div>' +
        '</div>' +
        '<div class="row-actions" style="margin-top:8px;">' +
          '<label class="muted" style="font-size:12px;display:flex;align-items:center;gap:6px;"><input type="checkbox" id="rf-unlock-secrets" onchange="renderRfStepperUi()" /> Allow Step 2/3 even if some Step 1 fields are empty</label>' +
        '</div>' +
        '<div class="row-actions" style="margin-top:8px;">' +
          '<button id="btn-rf-step2" class="primary" onclick="pushRfGitHubSecretsUi(false)">Step 2: Push Secrets &amp; Variables to GitHub</button>' +
          '<button id="btn-rf-step23" class="warn" onclick="pushRfGitHubSecretsUi(true)">Step 2 + 3: Push Secrets/Vars &amp; Merge Branch</button>' +
          '<button onclick="mergeRfGitHubBranchOnlyUi()">Step 3 Only: Merge Branch</button>' +
          '<button onclick="validateRfDeploymentUi()">Step 4: Validate Live Frontend</button>' +
        '</div>' +
      '</div>' +
    '</div>' +
    '<div id="rf-step-box"></div>' +
    '<div id="rf-out"></div>';

  applyRfPreset();
  if (overrideRegion) {
    document.getElementById('rf-region').value = overrideRegion;
    document.getElementById('rf-var-region').value = overrideRegion;
  }
  renderRfStepperUi();
}

async function reloadRfRegion() {
  const region = document.getElementById('rf-region').value;
  await viewReactFrontendGitHub(document.getElementById('main-view'), region);
  toast('Reloaded React Frontend AWS resources for ' + region, 'success');
}

function onRfS3ModeChange() {
  const mode = document.getElementById('rf-s3-mode').value;
  if (mode.startsWith('reuse:')) {
    const bucket = mode.slice(6);
    document.getElementById('rf-s3-name').value = bucket;
    document.getElementById('rf-sec-bucket').value = bucket;
  }
}

function onRfDomainToggle() {
  // Never lock fields so everything remains configurable at any time; sync visual helper only
  const enabled = document.getElementById('rf-domain-enabled').value === 'true';
  if (!enabled && document.getElementById('rf-cert-mode').value === '') {
    document.getElementById('rf-cert-mode').value = 'none';
  }
}

function onRfCertModeChange() {
  // All fields remain editable at all times; auto-enables custom domain when user selects an ACM cert mode
  const mode = document.getElementById('rf-cert-mode').value;
  if (mode !== 'none') {
    document.getElementById('rf-domain-enabled').value = 'true';
  }
}

function applyRfPreset() {
  const id = document.getElementById('rf-preset').value;
  const preset = (window._rfPresets || []).find((p) => p.id === id);
  if (!preset) return;
  const d = preset.data;
  document.getElementById('rf-app').value = d.appName || '';
  document.getElementById('rf-env').value = d.environment || 'production';
  if (d.region) document.getElementById('rf-region').value = d.region;
  document.getElementById('rf-s3-name').value = d.bucketName || d.appName || '';
  document.getElementById('rf-sec-bucket').value = d.bucketName || d.appName || '';
  document.getElementById('rf-s3-ver').value = String(d.versioning !== false);
  document.getElementById('rf-cf-spa').value = String(d.spaRoutingFallback !== false);
  document.getElementById('rf-domain-enabled').value = d.domainEnabled ? 'true' : 'false';
  document.getElementById('rf-domain').value = d.hostname || '';
  document.getElementById('rf-cert-mode').value = d.certificateMode || 'none';
  document.getElementById('rf-gh-repo').value = d.repoUrlOrSlug || '';
  document.getElementById('rf-vite-url').value = d.viteApiBaseUrl || '';
  document.getElementById('rf-var-apiurl').value = d.viteApiBaseUrl || '';
  document.getElementById('rf-var-region').value = document.getElementById('rf-region').value;

  const domain = d.hostname || '';
  const r53Sel = document.getElementById('rf-r53');
  r53Sel.value = '';
  for (const opt of r53Sel.options) {
    const zName = opt.textContent.replace(/.$/, '');
    if (zName && (domain === zName || domain.endsWith('.' + zName))) {
      r53Sel.value = opt.value;
      break;
    }
  }
  onRfDomainToggle();
}

async function loadRfBranches() {
  try {
    const repoUrlOrSlug = document.getElementById('rf-gh-repo').value;
    const token = document.getElementById('rf-gh-token').value;
    const preferGhCli = document.getElementById('rf-gh-mode').value === 'gh';
    const ghUser = document.getElementById('rf-gh-user')?.value || undefined;
    const res = await api('/api/github/branches', {
      method: 'POST',
      body: JSON.stringify({ repoUrlOrSlug, token: token || undefined, preferGhCli, ghUser }),
    });
    const opts = res.branches.map((b) => '<option value="' + esc(b) + '">' + esc(b) + '</option>').join('');
    document.getElementById('rf-src-branch').innerHTML = opts;
    document.getElementById('rf-tgt-branch').innerHTML = opts;
    if (res.branches.includes('setup')) document.getElementById('rf-src-branch').value = 'setup';
    if (res.branches.includes('main')) document.getElementById('rf-tgt-branch').value = 'main';
    toast('Loaded ' + res.branches.length + ' branch(es) from ' + res.owner + '/' + res.repo, 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function saveRfTemplateUi() {
  try {
    const appName = document.getElementById('rf-app').value.trim();
    await api('/api/react-frontend/templates', {
      method: 'POST',
      body: JSON.stringify({
        templateName: appName,
        template: {
          templateId: appName,
          appName,
          environment: document.getElementById('rf-env').value,
          region: document.getElementById('rf-region').value,
          s3: {
            bucketName: document.getElementById('rf-s3-name').value.trim(),
            useExisting: document.getElementById('rf-s3-mode').value.startsWith('reuse:'),
            versioning: document.getElementById('rf-s3-ver').value === 'true',
          },
          cloudFront: {
            spaRoutingFallback: document.getElementById('rf-cf-spa').value === 'true',
          },
          domain: {
            enabled: document.getElementById('rf-domain-enabled').value === 'true',
            hostname: document.getElementById('rf-domain').value.trim() || undefined,
            certificateMode: document.getElementById('rf-cert-mode').value,
          },
          github: {
            repoUrlOrSlug: document.getElementById('rf-gh-repo').value.trim(),
            sourceBranch: document.getElementById('rf-src-branch').value,
            targetBranch: document.getElementById('rf-tgt-branch').value,
            viteApiBaseUrl: document.getElementById('rf-vite-url').value.trim() || undefined,
            createOidcRole: !document.getElementById('rf-oidc-role').value,
          },
        },
      }),
    });
    toast('Saved reusable template "' + appName + '.frontend.yaml"', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

function collectRfConfigPayload() {
  const s3Mode = document.getElementById('rf-s3-mode').value;
  const useExistingS3 = s3Mode.startsWith('reuse:');
  const bucketName = useExistingS3 ? s3Mode.slice(6) : document.getElementById('rf-s3-name').value.trim();
  const roleChoice = document.getElementById('rf-oidc-role').value;
  const domainEnabled = document.getElementById('rf-domain-enabled').value === 'true';
  const certMode = domainEnabled ? document.getElementById('rf-cert-mode').value : 'none';
  const viteKey = document.getElementById('rf-vite-key').value.trim();
  const st = window._rfStepState || {};

  return {
    viteKey,
    payload: {
      templateId: document.getElementById('rf-preset').value,
      appName: document.getElementById('rf-app').value.trim(),
      environment: document.getElementById('rf-env').value,
      region: document.getElementById('rf-region').value,
      s3: {
        bucketName,
        useExisting: useExistingS3,
        versioning: document.getElementById('rf-s3-ver').value === 'true',
      },
      cloudFront: {
        existingDistributionId: document.getElementById('rf-cf-existing').value || document.getElementById('rf-sec-cfid').value.trim() || st.distributionId || undefined,
        spaRoutingFallback: document.getElementById('rf-cf-spa').value === 'true',
      },
      domain: {
        enabled: domainEnabled,
        hostname: domainEnabled ? (document.getElementById('rf-domain').value.trim() || undefined) : undefined,
        certificateMode: certMode,
        existingAcmCertArn: certMode === 'existing-us-east-1' ? (document.getElementById('rf-acm-arn').value || st.acmCertificateArn || undefined) : undefined,
        route53HostedZoneId: document.getElementById('rf-r53').value || undefined,
      },
      github: {
        repoUrlOrSlug: document.getElementById('rf-gh-repo').value.trim(),
        sourceBranch: document.getElementById('rf-src-branch').value,
        targetBranch: document.getElementById('rf-tgt-branch').value,
        viteApiBaseUrl: document.getElementById('rf-vite-url').value.trim() || undefined,
        viteApiKey: viteKey || undefined,
        existingAwsRoleArn: roleChoice || document.getElementById('rf-sec-role').value.trim() || st.awsRoleArn || undefined,
        createOidcRole: !roleChoice,
      },
    },
  };
}

function renderRfStepperUi() {
  const bar = document.getElementById('rf-stepper-bar');
  if (!bar) return;
  const steps = (window._rfBoot?.oneByOneSteps) || [
    { key: 's3', label: '1a. Private S3 Bucket' },
    { key: 'acm-cert', label: '1b. us-east-1 ACM Cert' },
    { key: 'cloudfront', label: '1c. CloudFront + OAC' },
    { key: 's3-policy', label: '1d. S3 OAC Bucket Policy' },
    { key: 'route53-dns', label: '1e. Route 53 Alias DNS' },
    { key: 'oidc-and-manifest', label: '1f. GitHub OIDC Role' },
  ];
  const st = window._rfStepStatus || {};
  const requiredFilled = [
    ['AWS_ROLE_ARN', document.getElementById('rf-sec-role')?.value.trim()],
    ['AWS_S3_BUCKET', document.getElementById('rf-sec-bucket')?.value.trim()],
    ['CLOUDFRONT_DISTRIBUTION_ID', document.getElementById('rf-sec-cfid')?.value.trim()],
    ['AWS_REGION', document.getElementById('rf-var-region')?.value.trim()],
  ];
  const missing = requiredFilled.filter(([, v]) => !v).map(([k]) => k);
  const unlockOverride = Boolean(document.getElementById('rf-unlock-secrets')?.checked);
  const secretsReady = missing.length === 0;

  bar.innerHTML = steps.map((s) => {
    const val = st[s.key] || 'pending';
    return '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><strong style="font-size:12px;">' + esc(s.label) + '</strong>' + badge(val === 'done' ? 'succeeded' : val) + '</div>' +
      '<div class="row-actions" style="margin-top:6px;"><button onclick="runRfSingleStepUi(\\'' + esc(s.key) + '\\')">' + (val === 'done' ? 'Re-run' : 'Run Step') + '</button></div>' +
    '</div>';
  }).join('') +
  '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);"><div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><strong style="font-size:12px;">2. GitHub Secrets</strong>' + badge(st['github-secrets'] === 'done' ? 'succeeded' : (secretsReady ? 'active' : 'pending')) + '</div><div class="row-actions" style="margin-top:6px;"><button onclick="pushRfGitHubSecretsUi(false)">Push Secrets</button></div></div>' +
  '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);"><div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><strong style="font-size:12px;">3. Merge Branch</strong>' + badge(st['github-merge'] === 'done' ? 'succeeded' : 'pending') + '</div><div class="row-actions" style="margin-top:6px;"><button onclick="mergeRfGitHubBranchOnlyUi()">Merge</button></div></div>' +
  '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);"><div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><strong style="font-size:12px;">4. Validate Live</strong>' + badge(st['validate'] === 'done' ? 'succeeded' : 'pending') + '</div><div class="row-actions" style="margin-top:6px;"><button onclick="validateRfDeploymentUi()">Validate</button></div></div>';

  const pill = document.getElementById('rf-readiness-pill');
  if (pill) {
    pill.className = 'badge ' + (secretsReady ? 'ok' : 'warn-b');
    pill.textContent = secretsReady ? 'Step 1 Ready for Step 2' : 'Missing: ' + missing.length + ' Step 1 field(s)';
  }
  const secStatus = document.getElementById('rf-secrets-status');
  if (secStatus) {
    secStatus.className = 'badge ' + (secretsReady ? 'ok' : 'warn-b');
    secStatus.textContent = secretsReady ? 'All required secrets ready to push' : 'Missing: ' + missing.join(', ');
  }
  const b2 = document.getElementById('btn-rf-step2');
  const b23 = document.getElementById('btn-rf-step23');
  if (b2) b2.disabled = !secretsReady && !unlockOverride;
  if (b23) b23.disabled = !secretsReady && !unlockOverride;
}

async function runRfSingleStepUi(stepKey) {
  try {
    const { viteKey, payload } = collectRfConfigPayload();
    const res = await runWithStepTracking('rf-step-box', (jobId) =>
      api('/api/react-frontend/provision-step', {
        method: 'POST',
        body: JSON.stringify({ jobId, stepKey, config: payload, state: window._rfStepState || {} }),
      }),
    );
    if (res.job) upsertJobSnapshot(res.job);
    const ns = { ...(window._rfStepState || {}), ...(res.nextState || {}) };
    window._rfStepState = ns;
    window._rfStepStatus = { ...(window._rfStepStatus || {}), [stepKey]: 'done' };
    if (ns.bucketName) document.getElementById('rf-sec-bucket').value = ns.bucketName;
    if (ns.distributionId) document.getElementById('rf-sec-cfid').value = ns.distributionId;
    if (ns.awsRoleArn) document.getElementById('rf-sec-role').value = ns.awsRoleArn;
    if (res.result) {
      document.getElementById('rf-sec-role').value = res.result.githubSecrets.AWS_ROLE_ARN;
      document.getElementById('rf-sec-bucket').value = res.result.githubSecrets.AWS_S3_BUCKET;
      document.getElementById('rf-sec-cfid').value = res.result.githubSecrets.CLOUDFRONT_DISTRIBUTION_ID;
      document.getElementById('rf-sec-apikey').value = res.result.githubSecrets.VITE_API_KEY || viteKey || '';
      document.getElementById('rf-var-region').value = res.result.githubVariables.AWS_REGION;
      document.getElementById('rf-var-apiurl').value = res.result.githubVariables.VITE_API_BASE_URL || '';
    }
    renderRfStepperUi();
    document.getElementById('rf-out').innerHTML = '<div class="card"><h3>Step Complete: ' + esc(stepKey) + '</h3><p>' + esc(res.message || '') + '</p><pre class="codebox">' + esc(JSON.stringify(res.nextState || res.result || res, null, 2)) + '</pre></div>';
    toast(res.message || ('Step ' + stepKey + ' completed!'), 'success');
  } catch (e) {
    window._rfStepStatus = { ...(window._rfStepStatus || {}), [stepKey]: 'failed' };
    renderRfStepperUi();
    toast(e.message, 'error');
  }
}

async function runNextRfStepUi() {
  const order = ['s3', 'acm-cert', 'cloudfront', 's3-policy', 'route53-dns', 'oidc-and-manifest'];
  const st = window._rfStepStatus || {};
  const nextStep = order.find((k) => st[k] !== 'done');
  if (nextStep) {
    await runRfSingleStepUi(nextStep);
    return;
  }
  if (st['github-secrets'] !== 'done') {
    await pushRfGitHubSecretsUi(false);
    return;
  }
  if (st['github-merge'] !== 'done') {
    await mergeRfGitHubBranchOnlyUi();
    return;
  }
  await validateRfDeploymentUi();
}

async function validateRfDeploymentUi() {
  try {
    const st = window._rfStepState || {};
    const domainEnabled = document.getElementById('rf-domain-enabled').value === 'true';
    const res = await runWithStepTracking('rf-step-box', (jobId) =>
      api('/api/react-frontend/validate', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          region: document.getElementById('rf-region').value,
          bucketName: document.getElementById('rf-sec-bucket').value.trim() || document.getElementById('rf-s3-name').value.trim() || undefined,
          distributionId: document.getElementById('rf-sec-cfid').value.trim() || document.getElementById('rf-cf-existing').value || undefined,
          domainName: domainEnabled ? (document.getElementById('rf-domain').value.trim() || undefined) : undefined,
          acmCertificateArn: document.getElementById('rf-acm-arn').value || st.acmCertificateArn || undefined,
          repoUrlOrSlug: document.getElementById('rf-gh-repo').value.trim() || undefined,
          token: document.getElementById('rf-gh-token').value || undefined,
          preferGhCli: document.getElementById('rf-gh-mode').value === 'gh',
          ghUser: document.getElementById('rf-gh-user')?.value || undefined,
        }),
      }),
    );
    if (res.job) upsertJobSnapshot(res.job);
    const rep = res.report;
    window._rfStepStatus = { ...(window._rfStepStatus || {}), validate: rep.ok ? 'done' : 'failed' };
    renderRfStepperUi();
    document.getElementById('rf-out').innerHTML =
      '<div class="card"><h3><span>Step 4: Frontend Validation (' + esc(rep.summary) + ')</span>' + badge(rep.ok ? 'succeeded' : 'failed') + '</h3>' +
      table(['Check', 'Status', 'Details'], rep.checks.map((c) => [esc(c.label), badge(c.status === 'pass' ? 'succeeded' : c.status === 'fail' ? 'failed' : 'warn'), esc(c.detail)])) +
      '</div>';
    toast('Frontend validation: ' + rep.summary, rep.ok ? 'success' : 'warn');
  } catch (e) { toast(e.message, 'error'); }
}

async function provisionRfAwsUi() {
  try {
    const { viteKey, payload } = collectRfConfigPayload();

    toast('Provisioning private S3 bucket, OAC, CloudFront & OIDC role (tracked)...', 'info');
    const res = await runWithStepTracking('rf-step-box', (jobId) =>
      api('/api/react-frontend/provision', { method: 'POST', body: JSON.stringify({ ...payload, jobId }) }),
    );
    const r = res.result;
    if (res.job) upsertJobSnapshot(res.job);
    document.getElementById('rf-sec-role').value = r.githubSecrets.AWS_ROLE_ARN;
    document.getElementById('rf-sec-bucket').value = r.githubSecrets.AWS_S3_BUCKET;
    document.getElementById('rf-sec-cfid').value = r.githubSecrets.CLOUDFRONT_DISTRIBUTION_ID;
    document.getElementById('rf-sec-apikey').value = r.githubSecrets.VITE_API_KEY || viteKey || '';
    document.getElementById('rf-var-region').value = r.githubVariables.AWS_REGION;
    document.getElementById('rf-var-apiurl').value = r.githubVariables.VITE_API_BASE_URL || '';

    window._rfStepState = {
      bucketName: r.s3BucketName,
      distributionId: r.cloudFrontDistributionId,
      cloudFrontDomainName: r.cloudFrontDomainName,
      acmCertificateArn: r.acmCertificateArn,
      awsRoleArn: r.awsRoleArn,
      dnsStatus: r.dnsStatus,
    };
    window._rfStepStatus = {
      ...(window._rfStepStatus || {}),
      s3: 'done',
      'acm-cert': 'done',
      cloudfront: 'done',
      's3-policy': 'done',
      'route53-dns': 'done',
      'oidc-and-manifest': 'done',
    };
    renderRfStepperUi();

    document.getElementById('rf-out').innerHTML =
      '<div class="card"><h3>Provisioned React Frontend (' + esc(r.appName) + ')</h3><p class="muted">' + esc(r.dnsStatus) + '</p><pre class="codebox">' + esc(JSON.stringify(r, null, 2)) + '</pre></div>';
    toast('S3 + CloudFront provisioned! Review secrets and click Step 2.', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function updateRfDistributionUi() {
  try {
    const distributionId = document.getElementById('rf-sec-cfid').value.trim() || document.getElementById('rf-cf-existing').value;
    if (!distributionId) {
      toast('Select an existing CloudFront Distribution or enter CLOUDFRONT_DISTRIBUTION_ID to update.', 'error');
      return;
    }
    const domainEnabled = document.getElementById('rf-domain-enabled').value === 'true';
    const certMode = domainEnabled ? document.getElementById('rf-cert-mode').value : 'none';
    const s3Mode = document.getElementById('rf-s3-mode').value;
    const bucketName = s3Mode.startsWith('reuse:') ? s3Mode.slice(6) : document.getElementById('rf-s3-name').value.trim();

    const res = await runWithStepTracking('rf-step-box', (jobId) =>
      api('/api/react-frontend/update-distribution', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          appName: document.getElementById('rf-app').value.trim() || undefined,
          region: document.getElementById('rf-region').value,
          distributionId,
          s3BucketName: bucketName || undefined,
          spaRoutingFallback: document.getElementById('rf-cf-spa').value === 'true',
          domain: {
            enabled: domainEnabled,
            hostname: domainEnabled ? (document.getElementById('rf-domain').value.trim() || undefined) : undefined,
            certificateMode: certMode,
            existingAcmCertArn: certMode === 'existing-us-east-1' ? (document.getElementById('rf-acm-arn').value || undefined) : undefined,
            route53HostedZoneId: document.getElementById('rf-r53').value || undefined,
          },
        }),
      }),
    );
    if (res.job) upsertJobSnapshot(res.job);
    document.getElementById('rf-out').innerHTML =
      '<div class="card"><h3>Updated CloudFront Distribution (' + esc(res.result.distributionId) + ')</h3><p class="muted">' + esc(res.result.dnsStatus) + '</p><pre class="codebox">' + esc(JSON.stringify(res.result, null, 2)) + '</pre></div>';
    toast('CloudFront distribution domain/cert/SPA updated!', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function pushRfGitHubSecretsUi(alsoMerge) {
  try {
    const repoUrlOrSlug = document.getElementById('rf-gh-repo').value.trim();
    const token = document.getElementById('rf-gh-token').value;
    const preferGhCli = document.getElementById('rf-gh-mode').value === 'gh';
    const ghUser = document.getElementById('rf-gh-user')?.value || undefined;
    const src = document.getElementById('rf-src-branch').value;
    const tgt = document.getElementById('rf-tgt-branch').value;
    if (alsoMerge && !confirm('Push secrets/variables AND merge "' + src + '" -> "' + tgt + '" on ' + repoUrlOrSlug + '?')) {
      return;
    }

    const extraSecrets = parseKvLines(document.getElementById('rf-extra-secrets')?.value);
    const extraVars = parseKvLines(document.getElementById('rf-extra-vars')?.value);
    const rawSecrets = {
      AWS_ROLE_ARN: document.getElementById('rf-sec-role').value.trim(),
      AWS_S3_BUCKET: document.getElementById('rf-sec-bucket').value.trim(),
      CLOUDFRONT_DISTRIBUTION_ID: document.getElementById('rf-sec-cfid').value.trim(),
      ...extraSecrets,
    };
    const apiKey = document.getElementById('rf-sec-apikey').value.trim();
    if (apiKey) rawSecrets.VITE_API_KEY = apiKey;
    const secrets = Object.fromEntries(
      Object.entries(rawSecrets).filter(([, v]) => String(v || '').trim().length > 0),
    );

    const variables = {
      AWS_REGION: document.getElementById('rf-var-region').value.trim(),
      ...extraVars,
    };
    const apiUrl = document.getElementById('rf-var-apiurl').value.trim();
    if (apiUrl) variables.VITE_API_BASE_URL = apiUrl;

    const res = await runWithStepTracking('rf-step-box', (jobId) =>
      api('/api/github/configure', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          repoUrlOrSlug,
          token: token || undefined,
          preferGhCli,
          ghUser,
          secrets,
          variables,
          mergeBranch: alsoMerge ? { base: tgt, head: src } : undefined,
        }),
      }),
    );

    if (res.job) upsertJobSnapshot(res.job);
    window._rfStepStatus = {
      ...(window._rfStepStatus || {}),
      'github-secrets': 'done',
      ...(res.mergeRes ? { 'github-merge': 'done' } : {}),
    };
    renderRfStepperUi();
    document.getElementById('rf-out').innerHTML = '<div class="card"><h3>GitHub Configuration Result (' + esc(res.secretsRes.method) + ')</h3><pre class="codebox">' + esc(JSON.stringify(res, null, 2)) + '</pre></div>';
    toast('GitHub secrets & variables updated via ' + res.secretsRes.method + (res.mergeRes ? ' + merged!' : '!'), 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function mergeRfGitHubBranchOnlyUi() {
  const repoUrlOrSlug = document.getElementById('rf-gh-repo').value.trim();
  const src = document.getElementById('rf-src-branch').value;
  const tgt = document.getElementById('rf-tgt-branch').value;
  if (!confirm('Merge branch "' + src + '" into "' + tgt + '" on ' + repoUrlOrSlug + '?')) return;
  try {
    const res = await runWithStepTracking('rf-step-box', (jobId) =>
      api('/api/github/merge', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          repoUrlOrSlug,
          token: document.getElementById('rf-gh-token').value || undefined,
          preferGhCli: document.getElementById('rf-gh-mode').value === 'gh',
          ghUser: document.getElementById('rf-gh-user')?.value || undefined,
          base: tgt,
          head: src,
        }),
      }),
    );
    window._rfStepStatus = { ...(window._rfStepStatus || {}), 'github-merge': 'done' };
    renderRfStepperUi();
    toast(res.message, 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function viewDeployAndBlueprints(main) {
  window._bpStageStatus = {};
  window._bpLastStackName = '';
  const [bpList, vpcsRes, clustersRes, certsRes, zonesRes] = await Promise.all([
    api('/api/blueprints'),
    api('/api/networking/vpcs').catch(() => ({ vpcs: [] })),
    api('/api/ecs/clusters').catch(() => ({ clusters: [] })),
    api('/api/acm/certificates').catch(() => ({ certificates: [] })),
    api('/api/route53/zones').catch(() => ({ zones: [] })),
  ]);

  const defaultBp = {
    application: { name: 'my-api', environment: 'staging', region: state.overview.session.region },
    network: {
      useExistingVpc: false,
      preset: 'simple',
      alb: { enabled: true, scheme: 'internet-facing', listeners: [{ port: 80, protocol: 'HTTP', action: 'forward' }] },
    },
    compute: {
      type: 'ecs-fargate',
      useExistingCluster: false,
      image: { repository: 'my-api', tag: 'latest', useExistingEcr: false },
      cpu: 512,
      memory: 1024,
      desiredCount: 1,
      containerPort: 3000,
      healthCheckPath: '/health',
    },
    database: { enabled: false, engine: 'postgres', instanceClass: 'db.t4g.micro', publiclyAccessible: false, encryption: true, backupRetention: 7, deletionProtection: false },
    storage: { enabled: false, versioning: true, encryption: 'AES256' },
  };

  main.innerHTML =
    '<div class="card"><h3><span>Complete Application Deployment & Blueprint Studio</span><span class="muted">CloudFormation Change Set + Dependency Graph + Cost Report</span></h3>' +
    '<div class="form-grid">' +
      '<div class="field"><label>Load Saved Blueprint</label><select id="bp-select"><option value="">-- New / Custom --</option>' + bpList.blueprints.map((n) => '<option value="' + esc(n) + '">' + esc(n) + '</option>').join('') + '</select></div>' +
      '<div class="field"><label>Reuse Existing VPC (optional)</label><select id="bp-vpc"><option value="">Create New VPC</option>' + vpcsRes.vpcs.map((v) => '<option value="' + esc(v.vpcId) + '">' + esc(v.vpcId + ' (' + (v.name || v.cidrBlock) + ')') + '</option>').join('') + '</select></div>' +
      '<div class="field"><label>Reuse ECS Cluster (optional)</label><select id="bp-cluster"><option value="">Create New Cluster</option>' + clustersRes.clusters.map((c) => '<option value="' + esc(c.clusterName) + '">' + esc(c.clusterName) + '</option>').join('') + '</select></div>' +
      '<div class="field"><label>ISSUED ACM Certificate (optional)</label><select id="bp-cert"><option value="">None (HTTP :80)</option>' + certsRes.certificates.filter((c) => c.Status === 'ISSUED').map((c) => '<option value="' + esc(c.CertificateArn) + '">' + esc(c.DomainName) + '</option>').join('') + '</select></div>' +
      '<div class="field"><label>Route 53 Zone (optional)</label><select id="bp-zone"><option value="">None / External DNS</option>' + zonesRes.zones.map((z) => '<option value="' + esc(z.Id) + '">' + esc(z.Name) + '</option>').join('') + '</select></div>' +
    '</div>' +
    '<div class="field"><label>Blueprint JSON / Configuration (No plaintext secrets)</label><textarea id="bp-json" rows="16">' + esc(JSON.stringify(defaultBp, null, 2)) + '</textarea></div>' +
    '</div>' +
    '<div class="card"><h3><span>Guided Stack Deployment Stepper (One-by-One or Direct)</span><span id="bp-stage-pill" class="badge warn-b">Stage 1 Pending</span></h3>' +
      '<div id="bp-stepper-bar" class="form-grid"></div>' +
      '<div class="row-actions" style="margin-top:10px;align-items:center;">' +
        '<label class="muted" style="font-size:12px;display:flex;align-items:center;gap:6px;"><input type="checkbox" id="bp-unlock-stages" onchange="renderBpStepperUi()" /> Allow running Stage 2/3 without prior stage</label>' +
      '</div>' +
      '<div class="row-actions" style="margin-top:8px;">' +
        '<button class="primary" onclick="runNextBpStageUi()">Run Next Incomplete Stage (One-by-One)</button>' +
        '<button onclick="validateBlueprintUi()">1. Validate + Graph + Cost</button>' +
        '<button id="btn-bp-cs" class="warn" onclick="previewChangeSetUi()">2. Preview Change Set</button>' +
        '<button id="btn-bp-deploy" class="primary" onclick="deployBlueprintUi()">3. Execute Stack Deploy</button>' +
        '<button onclick="validateBlueprintStackUi()">4. Validate Live Stack &amp; Drift</button>' +
        '<button onclick="saveBlueprintUi()">Save Blueprint</button>' +
      '</div>' +
    '</div>' +
    '<div id="bp-output"></div>';

  renderBpStepperUi();
  document.getElementById('bp-select').onchange = async (e) => {
    if (!e.target.value) return;
    const loaded = await api('/api/blueprints/' + encodeURIComponent(e.target.value));
    document.getElementById('bp-json').value = JSON.stringify(loaded.blueprint, null, 2);
  };
}

function getBlueprintPayload() {
  const bp = JSON.parse(document.getElementById('bp-json').value);
  const vpcId = document.getElementById('bp-vpc').value;
  const cluster = document.getElementById('bp-cluster').value;
  const certArn = document.getElementById('bp-cert').value;
  const zoneId = document.getElementById('bp-zone').value;
  if (vpcId) { bp.network.useExistingVpc = true; bp.network.vpcId = vpcId; }
  if (cluster) { bp.compute.useExistingCluster = true; bp.compute.clusterName = cluster; }
  const existing = {
    ...(vpcId ? { vpcId } : {}),
    ...(cluster ? { ecsClusterName: cluster } : {}),
    ...(certArn ? { acmCertificateArn: certArn } : {}),
    ...(zoneId ? { hostedZoneId: zoneId } : {}),
  };
  return { bp, existing };
}

function renderBpStepperUi() {
  const bar = document.getElementById('bp-stepper-bar');
  if (!bar) return;
  const st = window._bpStageStatus || {};
  const stages = [
    { key: 'validate', label: '1. Validate YAML & Cost', fn: 'validateBlueprintUi()' },
    { key: 'changeset', label: '2. Preview Change Set', fn: 'previewChangeSetUi()' },
    { key: 'deploy', label: '3. Execute Stack Deploy', fn: 'deployBlueprintUi()' },
    { key: 'validate-stack', label: '4. Validate Live Stack & Drift', fn: 'validateBlueprintStackUi()' },
  ];
  bar.innerHTML = stages.map((s) => {
    const val = st[s.key] || 'pending';
    return '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><strong style="font-size:12px;">' + esc(s.label) + '</strong>' + badge(val === 'done' ? 'succeeded' : val) + '</div>' +
      '<div class="row-actions" style="margin-top:6px;"><button onclick="' + s.fn + '">' + (val === 'done' ? 'Re-run' : 'Run Stage') + '</button></div>' +
    '</div>';
  }).join('');

  const unlock = Boolean(document.getElementById('bp-unlock-stages')?.checked);
  const csBtn = document.getElementById('btn-bp-cs');
  const depBtn = document.getElementById('btn-bp-deploy');
  if (csBtn) csBtn.disabled = st.validate !== 'done' && !unlock;
  if (depBtn) depBtn.disabled = st.changeset !== 'done' && !unlock;

  const pill = document.getElementById('bp-stage-pill');
  if (pill) {
    const doneCount = stages.filter((s) => st[s.key] === 'done').length;
    pill.className = 'badge ' + (doneCount === 4 ? 'ok' : 'warn-b');
    pill.textContent = doneCount + '/4 Stages Completed';
  }
}

async function runNextBpStageUi() {
  const st = window._bpStageStatus || {};
  if (st.validate !== 'done') return validateBlueprintUi();
  if (st.changeset !== 'done') return previewChangeSetUi();
  if (st.deploy !== 'done') return deployBlueprintUi();
  return validateBlueprintStackUi();
}

async function validateBlueprintUi() {
  try {
    const { bp, existing } = getBlueprintPayload();
    const res = await api('/api/blueprints/validate', {
      method: 'POST',
      body: JSON.stringify({ blueprint: bp, existing }),
    });
    window._bpStageStatus = { ...(window._bpStageStatus || {}), validate: 'done' };
    window._bpLastStackName = bp.application.name + '-' + bp.application.environment + '-stack';
    renderBpStepperUi();
    document.getElementById('bp-output').innerHTML =
      '<div class="grid-2">' +
        '<div class="card"><h3>Dependency Creation Plan</h3><pre class="codebox">' + esc(res.dependencyPlanText) + '</pre></div>' +
        '<div class="card"><h3>Cost Estimate & Warnings</h3>' +
          '<p>Known Subtotal: <strong>$' + res.costReport.totalKnownMonthlyUsd.toFixed(2) + '/mo</strong></p>' +
          res.costReport.items.map((i) => '<div class="muted">• ' + esc(i.component) + ': ' + (i.estimatedMonthlyUsd !== null ? '$' + i.estimatedMonthlyUsd.toFixed(2) : 'N/A') + ' (' + esc(i.note) + ')</div>').join('') +
          res.costReport.costWarnings.map((w) => '<div style="color:#fde047;font-size:12px;margin-top:6px;">⚠ ' + esc(w) + '</div>').join('') +
        '</div>' +
      '</div>' +
      '<div class="card"><h3>Generated CloudFormation Template</h3><pre class="codebox">' + esc(JSON.stringify(res.templatePreview, null, 2)) + '</pre></div>';
    toast('Blueprint validated & dependency graph built.', 'success');
  } catch (e) {
    window._bpStageStatus = { ...(window._bpStageStatus || {}), validate: 'failed' };
    renderBpStepperUi();
    toast(e.message, 'error');
  }
}

async function saveBlueprintUi() {
  try {
    const { bp } = getBlueprintPayload();
    const res = await api('/api/blueprints', { method: 'POST', body: JSON.stringify({ blueprint: bp }) });
    toast('Saved blueprint "' + res.name + '"', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function previewChangeSetUi() {
  try {
    const { bp, existing } = getBlueprintPayload();
    const res = await api('/api/blueprints/' + encodeURIComponent(bp.application.name) + '/preview-changeset', {
      method: 'POST',
      body: JSON.stringify({ blueprint: bp, existing }),
    });
    window._bpStageStatus = { ...(window._bpStageStatus || {}), changeset: 'done' };
    window._bpLastStackName = res.stackName;
    renderBpStepperUi();
    document.getElementById('bp-output').innerHTML =
      tableHtml('CloudFormation Change Set Preview: ' + res.stackName + ' (' + res.changeSetType + ')',
        ['Action', 'Logical ID', 'Type', 'Replacement'],
        res.preview.changes.map((c) => [badge(c.action), esc(c.logicalResourceId), esc(c.resourceType), esc(c.replacement)])
      );
    toast('Change Set ' + res.preview.changeSetName + ' created for preview.', 'success');
  } catch (e) {
    window._bpStageStatus = { ...(window._bpStageStatus || {}), changeset: 'failed' };
    renderBpStepperUi();
    toast(e.message, 'error');
  }
}

async function deployBlueprintUi() {
  try {
    const { bp, existing } = getBlueprintPayload();
    const res = await api('/api/blueprints/' + encodeURIComponent(bp.application.name) + '/deploy', {
      method: 'POST',
      body: JSON.stringify({ blueprint: bp, existing }),
    });
    window._bpStageStatus = { ...(window._bpStageStatus || {}), deploy: 'done' };
    window._bpLastStackName = res.stackName;
    renderBpStepperUi();
    toast('CloudFormation stack ' + res.stackName + ' executing! Run Stage 4 to validate stack resources & drift.', 'success');
  } catch (e) {
    window._bpStageStatus = { ...(window._bpStageStatus || {}), deploy: 'failed' };
    renderBpStepperUi();
    toast(e.message, 'error');
  }
}

async function validateBlueprintStackUi() {
  try {
    const { bp } = getBlueprintPayload();
    const stackName = window._bpLastStackName || (bp.application.name + '-' + bp.application.environment + '-stack');
    const [detail, drift] = await Promise.all([
      api('/api/stacks/' + encodeURIComponent(stackName)),
      api('/api/stacks/' + encodeURIComponent(stackName) + '/drift', { method: 'POST', body: '{}' }).catch(() => ({ driftStatus: 'UNKNOWN', driftedCount: 0 })),
    ]);
    const ok = drift.driftedCount === 0 && !String(detail.stack?.StackStatus || '').includes('FAILED') && !String(detail.stack?.StackStatus || '').includes('ROLLBACK');
    window._bpStageStatus = { ...(window._bpStageStatus || {}), 'validate-stack': ok ? 'done' : 'failed' };
    renderBpStepperUi();
    document.getElementById('bp-output').innerHTML =
      '<div class="card"><h3><span>Stage 4: Live Stack Validation (' + esc(stackName) + ')</span>' + badge(detail.stack?.StackStatus || 'ACTIVE') + '</h3>' +
        '<p class="muted">Drift Status: <strong>' + esc(drift.driftStatus) + '</strong> (' + esc(drift.driftedCount) + ' drifted resource(s))</p>' +
      '</div>' +
      tableHtml('Stack Resources (' + stackName + ')', ['Logical ID', 'Physical ID', 'Type', 'Status'],
        detail.resources.map((r) => [esc(r.LogicalResourceId), esc(r.PhysicalResourceId), esc(r.ResourceType), badge(r.ResourceStatus)])
      ) +
      tableHtml('Recent Stack Events', ['Time', 'Logical ID', 'Status', 'Reason'],
        detail.events.slice(0, 15).map((e) => [esc(String(e.Timestamp).slice(0, 19)), esc(e.LogicalResourceId), badge(e.ResourceStatus), esc(e.ResourceStatusReason)])
      );
    toast('Validated stack ' + stackName + ' (drift: ' + drift.driftStatus + ')', ok ? 'success' : 'warn');
  } catch (e) {
    window._bpStageStatus = { ...(window._bpStageStatus || {}), 'validate-stack': 'failed' };
    renderBpStepperUi();
    toast(e.message, 'error');
  }
}

async function viewDiscovery(main) {
  const [disc, rels] = await Promise.all([
    api('/api/discovery'),
    api('/api/discovery/relationships').catch(() => ({ relationships: [] })),
  ]);
  window._discovered = disc.resources;
  main.innerHTML =
    '<div class="card"><h3><span>Import Discovered Resources (Non-Destructive)</span></h3>' +
      '<div class="form-grid">' +
        '<div class="field"><label>Application Name</label><input id="imp-app" value="imported-app" /></div>' +
        '<div class="field"><label>Environment</label><select id="imp-env"><option>production</option><option>staging</option><option>development</option></select></div>' +
      '</div>' +
      '<button class="primary" onclick="importSelectedResources()">Import Checked Resources into Local Manifest</button>' +
    '</div>' +
    tableHtml('Application Relationships (ECS -> Target Group -> ALB -> DNS)',
      ['Service', 'ECS Cluster', 'Target Group', 'ALB', 'Domains', 'VPC'],
      rels.relationships.map((r) => [esc(r.applicationHint), esc(r.ecsCluster), esc(r.targetGroup), esc(r.alb), esc(r.dnsDomains.join(', ') || '-'), esc(r.vpcId)])
    ) +
    tableHtml('Discovered AWS Resources', ['Select', 'Type', 'Name', 'ID', 'Details'],
      disc.resources.map((r, idx) => ['<input type="checkbox" class="disc-chk" value="' + idx + '" />', esc(r.type), esc(r.name), esc(r.id), esc(r.details)])
    );
}

async function importSelectedResources() {
  const indices = Array.from(document.querySelectorAll('.disc-chk:checked')).map((el) => Number(el.value));
  const selected = indices.map((i) => window._discovered[i]).filter(Boolean);
  if (!selected.length) return toast('Select at least one resource to import.', 'error');
  await api('/api/deployments/import', {
    method: 'POST',
    body: JSON.stringify({
      applicationName: document.getElementById('imp-app').value,
      environment: document.getElementById('imp-env').value,
      resources: selected,
    }),
  });
  toast('Imported ' + selected.length + ' resource(s) as reused-external.', 'success');
}

async function viewReconcile(main) {
  const [deps, stacks] = await Promise.all([api('/api/deployments'), api('/api/stacks')]);
  main.innerHTML =
    tableHtml('Managed CloudFormation Stacks', ['Stack Name', 'Status', 'Actions'],
      stacks.stacks.map((s) => [
        esc(s.StackName),
        badge(s.StackStatus),
        '<div class="row-actions"><button class="sm" onclick="inspectStackUi(\\'' + esc(s.StackName) + '\\')">Events & Resources</button><button class="sm warn" onclick="detectDriftUi(\\'' + esc(s.StackName) + '\\')">Detect Drift</button></div>'
      ])
    ) +
    tableHtml('Local Deployment Manifests', ['App', 'Env', 'Mode', 'Status', 'Actions'],
      deps.deployments.map((m) => [
        esc(m.applicationName),
        esc(m.environment),
        esc(m.orchestrationMode),
        badge(m.status),
        '<button class="sm primary" onclick="reconcileUi(\\'' + esc(m.environment) + '\\',\\'' + esc(m.applicationName) + '\\')">Reconcile Live AWS State</button>'
      ])
    ) +
    '<div id="reconcile-out"></div>';
}

async function inspectStackUi(stackName) {
  const res = await api('/api/stacks/' + encodeURIComponent(stackName));
  document.getElementById('reconcile-out').innerHTML =
    tableHtml('Stack Resources: ' + stackName, ['Logical ID', 'Physical ID', 'Type', 'Status'],
      res.resources.map((r) => [esc(r.LogicalResourceId), esc(r.PhysicalResourceId), esc(r.ResourceType), badge(r.ResourceStatus)])
    ) +
    tableHtml('Recent Stack Events', ['Time', 'Logical ID', 'Status', 'Reason'],
      res.events.map((e) => [esc(String(e.Timestamp).slice(0, 19)), esc(e.LogicalResourceId), badge(e.ResourceStatus), esc(e.ResourceStatusReason)])
    );
}

async function detectDriftUi(stackName) {
  const res = await api('/api/stacks/' + encodeURIComponent(stackName) + '/drift', { method: 'POST', body: '{}' });
  toast('Drift status for ' + stackName + ': ' + res.driftStatus + ' (' + res.driftedCount + ' drifted)', 'info');
}

async function reconcileUi(env, appName) {
  const res = await api('/api/deployments/reconcile', {
    method: 'POST',
    body: JSON.stringify({ environment: env, applicationName: appName }),
  });
  document.getElementById('reconcile-out').innerHTML = tableHtml(
    'Reconciliation Report: ' + appName + ' (' + env + ')',
    ['Type', 'Resource ID', 'Ownership', 'Live AWS State'],
    res.reconciliation.map((r) => [esc(r.type), esc(r.id), esc(r.ownership), badge(r.liveStatus)])
  );
}

async function viewSafeDeletion(main) {
  const deps = await api('/api/deployments');
  main.innerHTML =
    tableHtml('Managed Deployments (Dependency-Safe Deletion)', ['App', 'Env', 'Stack Name', 'Status', 'Action'],
      deps.deployments.map((m) => [
        esc(m.applicationName),
        esc(m.environment),
        esc(m.stackName || '-'),
        badge(m.status),
        '<button class="sm danger" onclick="analyzeDeletionUi(\\'' + esc(m.environment) + '\\',\\'' + esc(m.applicationName) + '\\')">Analyze Deletion Safety</button>'
      ])
    ) +
    '<div id="delete-plan-out"></div>';
}

async function analyzeDeletionUi(env, appName) {
  const plan = await api('/api/deployments/delete-plan', {
    method: 'POST',
    body: JSON.stringify({ environment: env, applicationName: appName }),
  });
  const m = plan.manifest;
  const stateful = plan.stackResources.filter((r) => ['AWS::S3::Bucket','AWS::RDS::DBInstance','AWS::SecretsManager::Secret'].includes(r.ResourceType));
  document.getElementById('delete-plan-out').innerHTML =
    '<div class="card"><h3>Deletion Safety Analysis: ' + esc(appName) + ' (' + esc(env) + ')</h3>' +
      '<p class="muted">Shared / External Resources Protected from Deletion: <strong>' + plan.analysis.sharedResourcesToRetain.length + '</strong></p>' +
      (stateful.length ? '<div style="margin:10px 0;"><strong>Retain Stateful Resources:</strong><br/>' + stateful.map((r) => '<label style="margin-right:12px;"><input type="checkbox" class="retain-chk" value="' + esc(r.LogicalResourceId) + '" checked /> ' + esc(r.LogicalResourceId + ' (' + r.ResourceType + ')') + '</label>').join('') + '</div>' : '') +
      '<div class="row-actions">' +
        '<button class="warn" onclick="confirmDeleteManifest(\\'' + esc(env) + '\\',\\'' + esc(appName) + '\\',\\'' + esc(m.stackName || appName) + '\\',\\'untrack-only\\')">Untrack Locally Only (Preserve AWS)</button>' +
        (m.stackName ? '<button class="danger" onclick="confirmDeleteManifest(\\'' + esc(env) + '\\',\\'' + esc(appName) + '\\',\\'' + esc(m.stackName) + '\\',\\'delete-stack\\')">Delete CloudFormation Stack</button>' : '') +
      '</div></div>';
}

function confirmDeleteManifest(env, appName, expectedText, mode) {
  const retainLogicalIds = Array.from(document.querySelectorAll('.retain-chk:checked')).map((el) => el.value);
  openDestructiveModal({
    title: mode === 'untrack-only' ? 'Untrack Application Manifest' : 'Delete CloudFormation Stack',
    summary: mode === 'untrack-only'
      ? 'Removes local tracking for ' + appName + ' without touching AWS resources.'
      : 'Deletes stack ' + expectedText + '. Retained logical IDs: ' + (retainLogicalIds.join(', ') || 'None'),
    expectedText,
    onConfirm: async (confirmAccountId, confirmText) => {
      await api('/api/deployments', {
        method: 'DELETE',
        body: JSON.stringify({ environment: env, applicationName: appName, mode, retainLogicalIds, confirmAccountId, confirmText }),
      });
      toast('Operation completed safely.', 'success');
      await viewSafeDeletion(document.getElementById('main-view'));
    },
  });
}

async function viewS3AndIam(main) {
  const [s3Res, iamRes] = await Promise.all([api('/api/s3/buckets'), api('/api/iam/principals')]);
  main.innerHTML =
    '<div class="grid-2">' +
      '<div class="card"><h3>Create Private S3 Bucket (Secure Defaults)</h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>Bucket Name</label><input id="s3-name" placeholder="my-app-assets-prod" /></div>' +
          '<div class="field"><label>Region</label><input id="s3-region" value="' + esc(state.overview.session.region) + '" /></div>' +
          '<div class="field"><label>Encryption</label><select id="s3-enc"><option value="AES256">SSE-S3 (AES256)</option><option value="aws:kms">SSE-KMS</option></select></div>' +
          '<div class="field"><label>Versioning</label><select id="s3-ver"><option value="true">Enabled</option><option value="false">Disabled</option></select></div>' +
        '</div>' +
        '<button class="primary" onclick="createS3Ui()">Create S3 Bucket</button>' +
      '</div>' +
      '<div class="card"><h3>Grant S3 Permissions (Non-Destructive Policy Merge)</h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>Bucket</label><select id="s3p-bucket">' + s3Res.buckets.map((b) => '<option value="' + esc(b.name) + '">' + esc(b.name) + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>IAM Principal</label><select id="s3p-principal">' + iamRes.principals.map((p) => '<option value="' + esc(p.kind + '|' + p.name + '|' + p.arn) + '">[' + esc(p.kind) + '] ' + esc(p.name) + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>Preset</label><select id="s3p-preset"><option value="read-only">Read Only</option><option value="read-write">Read and Write</option><option value="full-object-access">Full Object Access</option><option value="bucket-administration">Bucket Administration</option></select></div>' +
          '<div class="field"><label>Policy Kind</label><select id="s3p-kind"><option value="identity-based">Identity-Based Policy</option><option value="bucket-policy">S3 Bucket Policy</option></select></div>' +
        '</div>' +
        '<button class="primary" onclick="grantS3PermUi()">Merge & Apply Policy</button>' +
      '</div>' +
    '</div>' +
    tableHtml('S3 Buckets', ['Bucket Name', 'Region', 'Created', 'Actions'],
      s3Res.buckets.map((b) => [
        esc(b.name),
        esc(b.region),
        esc(String(b.creationDate || '').slice(0, 10)),
        '<div class="row-actions"><button class="sm" onclick="inspectS3Ui(\\'' + esc(b.name) + '\\')">Inspect</button><button class="sm warn" onclick="toggleS3VerUi(\\'' + esc(b.name) + '\\')">Enable Versioning</button><button class="sm danger" onclick="deleteS3Ui(\\'' + esc(b.name) + '\\')">Delete</button></div>'
      ])
    ) +
    '<div class="card"><h3>Create Least-Privilege EC2 IAM Role</h3><div class="row-actions"><input id="iam-role-name" placeholder="app-ec2-ssm-role" /><button class="primary" onclick="createEc2RoleUi()">Create SSM EC2 Role</button></div></div>' +
    tableHtml('IAM Roles, Users & Groups', ['Kind', 'Name', 'ARN'],
      iamRes.principals.map((p) => [esc(p.kind), esc(p.name), esc(p.arn)])
    ) +
    '<div id="s3-out"></div>';
}

async function createS3Ui() {
  try {
    const bucketName = document.getElementById('s3-name').value.trim();
    await api('/api/s3/buckets', {
      method: 'POST',
      body: JSON.stringify({
        bucketName,
        region: document.getElementById('s3-region').value.trim(),
        versioning: document.getElementById('s3-ver').value === 'true',
        encryption: document.getElementById('s3-enc').value,
        blockPublicAccess: true,
        objectOwnership: 'BucketOwnerEnforced',
      }),
    });
    toast('Created S3 bucket ' + bucketName, 'success');
    await viewS3AndIam(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

async function grantS3PermUi() {
  try {
    const bucket = document.getElementById('s3p-bucket').value;
    const [principalKind, principalName, principalArn] = document.getElementById('s3p-principal').value.split('|');
    const res = await api('/api/s3/buckets/' + encodeURIComponent(bucket) + '/permissions', {
      method: 'POST',
      body: JSON.stringify({
        principalKind,
        principalName,
        principalArn,
        preset: document.getElementById('s3p-preset').value,
        policyKind: document.getElementById('s3p-kind').value,
        requireTls: true,
      }),
    });
    document.getElementById('s3-out').innerHTML = '<div class="card"><h3>Merged Policy Result (Preserved ' + res.result.preservedStatementsCount + ' unrelated statement(s))</h3><pre class="codebox">' + esc(JSON.stringify(res.policyDocument, null, 2)) + '</pre></div>';
    toast('Policy merged safely.', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function inspectS3Ui(name) {
  const res = await api('/api/s3/buckets/' + encodeURIComponent(name));
  document.getElementById('s3-out').innerHTML = '<div class="card"><h3>Bucket Inspection: ' + esc(name) + '</h3><pre class="codebox">' + esc(JSON.stringify(res, null, 2)) + '</pre></div>';
}

async function toggleS3VerUi(name) {
  await api('/api/s3/buckets/' + encodeURIComponent(name), {
    method: 'PATCH',
    body: JSON.stringify({ versioning: 'Enabled', blockPublicAccess: true }),
  });
  toast('Enabled versioning & block public access on ' + name, 'success');
}

async function createEc2RoleUi() {
  try {
    const roleName = document.getElementById('iam-role-name').value.trim();
    await api('/api/iam/roles', {
      method: 'POST',
      body: JSON.stringify({
        roleName,
        servicePrincipal: 'ec2.amazonaws.com',
        managedPolicyArns: ['arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore'],
        createInstanceProfile: true,
      }),
    });
    toast('Created least-privilege EC2 IAM role ' + roleName, 'success');
    await viewS3AndIam(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

function deleteS3Ui(name) {
  openDestructiveModal({
    title: 'Delete S3 Bucket',
    summary: 'Deletes bucket s3://' + name + '. Fails if non-empty or Object-Locked.',
    expectedText: name,
    onConfirm: async (confirmAccountId, confirmText) => {
      await api('/api/s3/buckets/' + encodeURIComponent(name), {
        method: 'DELETE',
        body: JSON.stringify({ confirmAccountId, confirmText }),
      });
      toast('Deleted S3 bucket ' + name, 'success');
      await viewS3AndIam(document.getElementById('main-view'));
    },
  });
}

async function viewNetworking(main) {
  const [vpcRes, sgRes] = await Promise.all([api('/api/networking/vpcs'), api('/api/security-groups')]);
  main.innerHTML =
    '<div class="grid-2">' +
      '<div class="card"><h3>Create VPC from Preset</h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>VPC Name</label><input id="vpc-name" value="app-vpc" /></div>' +
          '<div class="field"><label>CIDR</label><input id="vpc-cidr" value="10.0.0.0/16" /></div>' +
          '<div class="field"><label>Preset</label><select id="vpc-preset"><option value="simple">Simple App VPC</option><option value="cost-optimized">Cost-Optimized</option><option value="highly-available">Highly Available</option></select></div>' +
          '<div class="field"><label>NAT Gateway</label><select id="vpc-nat"><option value="single">Single NAT</option><option value="none">None (S3 Endpoint)</option><option value="per-az">Per-AZ NAT</option></select></div>' +
        '</div>' +
        '<button class="primary" onclick="createVpcUi()">Create VPC Topology</button>' +
      '</div>' +
      '<div class="card"><h3>Create Security Group from Preset</h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>Group Name</label><input id="sg-name" placeholder="app-sg" /></div>' +
          '<div class="field"><label>VPC</label><select id="sg-vpc">' + vpcRes.vpcs.map((v) => '<option value="' + esc(v.vpcId) + '">' + esc(v.vpcId + ' (' + (v.name || v.cidrBlock) + ')') + '</option>').join('') + '</select></div>' +
          '<div class="field"><label>Preset</label><select id="sg-preset"><option value="alb">ALB (80/443)</option><option value="ecs-app">ECS App (from SG)</option><option value="ec2-app">EC2 App (from SG)</option><option value="rds">RDS DB (from SG)</option></select></div>' +
          '<div class="field"><label>Source SG ID (optional)</label><input id="sg-src" placeholder="sg-..." /></div>' +
        '</div>' +
        '<button class="primary" onclick="createSgUi()">Create Security Group</button>' +
      '</div>' +
    '</div>' +
    tableHtml('VPCs', ['VPC ID', 'Name', 'CIDR', 'Default', 'Actions'],
      vpcRes.vpcs.map((v) => [esc(v.vpcId), esc(v.name), esc(v.cidrBlock), v.isDefault ? 'Yes' : 'No', '<div class="row-actions"><button class="sm" onclick="inspectVpcUi(\\'' + esc(v.vpcId) + '\\')">Inspect</button><button class="sm danger" onclick="deleteVpcUi(\\'' + esc(v.vpcId) + '\\')">Delete</button></div>'])
    ) +
    tableHtml('Security Groups', ['Group ID', 'Name', 'VPC ID', 'Rules', 'Actions'],
      sgRes.securityGroups.map((g) => [esc(g.GroupId), esc(g.GroupName), esc(g.VpcId), esc((g.IpPermissions?.length || 0) + ' in / ' + (g.IpPermissionsEgress?.length || 0) + ' out'), '<button class="sm danger" onclick="deleteSgUi(\\'' + esc(g.GroupId) + '\\')">Delete</button>'])
    ) +
    '<div id="net-out"></div>';
}

async function createVpcUi() {
  try {
    await api('/api/networking/vpcs', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('vpc-name').value,
        environment: 'production',
        cidrBlock: document.getElementById('vpc-cidr').value,
        preset: document.getElementById('vpc-preset').value,
        natGatewayMode: document.getElementById('vpc-nat').value,
        createS3GatewayEndpoint: true,
      }),
    });
    toast('VPC created.', 'success');
    await viewNetworking(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

async function inspectVpcUi(vpcId) {
  const topo = await api('/api/networking/vpcs/' + encodeURIComponent(vpcId));
  document.getElementById('net-out').innerHTML = tableHtml('Subnets in ' + vpcId, ['Subnet ID', 'Name', 'AZ', 'CIDR', 'Tier'],
    topo.subnets.map((s) => [esc(s.subnetId), esc(s.name), esc(s.availabilityZone), esc(s.cidrBlock), badge(s.tier === 'public' ? 'active' : s.tier)])
  );
}

function deleteVpcUi(vpcId) {
  openDestructiveModal({
    title: 'Delete VPC',
    summary: 'Safely deletes VPC ' + vpcId + ' and detached subnets/IGW/route tables.',
    expectedText: vpcId,
    onConfirm: async (confirmAccountId, confirmText) => {
      await api('/api/networking/vpcs/' + encodeURIComponent(vpcId), {
        method: 'DELETE',
        body: JSON.stringify({ confirmAccountId, confirmText }),
      });
      toast('VPC deleted.', 'success');
      await viewNetworking(document.getElementById('main-view'));
    },
  });
}

async function createSgUi() {
  try {
    await api('/api/security-groups', {
      method: 'POST',
      body: JSON.stringify({
        groupName: document.getElementById('sg-name').value,
        vpcId: document.getElementById('sg-vpc').value,
        preset: document.getElementById('sg-preset').value,
        sourceSecurityGroupId: document.getElementById('sg-src').value || undefined,
      }),
    });
    toast('Security Group created.', 'success');
    await viewNetworking(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

function deleteSgUi(groupId) {
  openDestructiveModal({
    title: 'Delete Security Group',
    summary: 'Deletes Security Group ' + groupId + '.',
    expectedText: groupId,
    onConfirm: async (confirmAccountId, confirmText) => {
      await api('/api/security-groups/' + encodeURIComponent(groupId), {
        method: 'DELETE',
        body: JSON.stringify({ confirmAccountId, confirmText }),
      });
      toast('Security Group deleted.', 'success');
      await viewNetworking(document.getElementById('main-view'));
    },
  });
}

async function viewEc2(main) {
  const [instRes, amiRes] = await Promise.all([
    api('/api/ec2/instances'),
    api('/api/ec2/amis?osFamily=amazon-linux-2023&arch=x86_64').catch(() => ({ amis: [] })),
  ]);
  main.innerHTML =
    '<div class="card"><h3>Launch EC2 Instance (IMDSv2 + Encrypted EBS)</h3>' +
      '<div class="form-grid">' +
        '<div class="field"><label>Name</label><input id="ec2-name" value="app-server" /></div>' +
        '<div class="field"><label>AMI</label><select id="ec2-ami">' + amiRes.amis.map((a) => '<option value="' + esc(a.imageId) + '">' + esc(a.imageId + ' — ' + a.name) + '</option>').join('') + '</select></div>' +
        '<div class="field"><label>Instance Type</label><input id="ec2-type" value="t3.micro" /></div>' +
        '<div class="field"><label>Subnet ID</label><input id="ec2-subnet" placeholder="subnet-..." /></div>' +
        '<div class="field"><label>Security Group ID</label><input id="ec2-sg" placeholder="sg-..." /></div>' +
      '</div>' +
      '<button class="primary" onclick="launchEc2Ui()">Launch Instance</button>' +
    '</div>' +
    tableHtml('EC2 Instances', ['ID', 'Name', 'Type', 'State', 'Private IP', 'Public IP', 'Lifecycle'],
      instRes.instances.map((i) => [
        esc(i.InstanceId),
        esc(i.Tags?.find((t) => t.Key === 'Name')?.Value || '-'),
        esc(i.InstanceType),
        badge(i.State?.Name),
        esc(i.PrivateIpAddress),
        esc(i.PublicIpAddress),
        '<div class="row-actions">' +
          '<button class="sm" onclick="ec2ActionUi(\\'' + esc(i.InstanceId) + '\\',\\'start\\')">Start</button>' +
          '<button class="sm" onclick="ec2ActionUi(\\'' + esc(i.InstanceId) + '\\',\\'stop\\')">Stop</button>' +
          '<button class="sm warn" onclick="ec2ActionUi(\\'' + esc(i.InstanceId) + '\\',\\'reboot\\')">Reboot</button>' +
          '<button class="sm" onclick="ec2ResizeUi(\\'' + esc(i.InstanceId) + '\\',\\'' + esc(i.InstanceType) + '\\')">Resize Type</button>' +
          '<button class="sm danger" onclick="ec2TerminateUi(\\'' + esc(i.InstanceId) + '\\')">Terminate</button>' +
        '</div>'
      ])
    );
}

async function launchEc2Ui() {
  try {
    await api('/api/ec2/instances', {
      method: 'POST',
      body: JSON.stringify({
        name: document.getElementById('ec2-name').value,
        environment: 'development',
        amiId: document.getElementById('ec2-ami').value,
        instanceType: document.getElementById('ec2-type').value,
        minCount: 1,
        maxCount: 1,
        subnetId: document.getElementById('ec2-subnet').value,
        associatePublicIpAddress: false,
        securityGroupIds: [document.getElementById('ec2-sg').value],
        rootVolume: { deviceName: '/dev/xvda', sizeGb: 20, volumeType: 'gp3', encrypted: true, deleteOnTermination: true },
        detailedMonitoring: false,
      }),
    });
    toast('EC2 instance launched.', 'success');
    await viewEc2(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

async function ec2ActionUi(id, action) {
  try {
    await api('/api/ec2/instances/' + encodeURIComponent(id) + '/lifecycle', {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    toast('EC2 ' + id + ' ' + action + ' completed.', 'success');
    await viewEc2(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

async function ec2ResizeUi(id, currentType) {
  const instanceType = prompt('New EC2 instance type (handles stop/modify/start in-place):', currentType);
  if (!instanceType || instanceType === currentType) return;
  try {
    await api('/api/ec2/instances/' + encodeURIComponent(id), {
      method: 'PATCH',
      body: JSON.stringify({ instanceType }),
    });
    toast('Resized EC2 ' + id + ' to ' + instanceType, 'success');
    await viewEc2(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

function ec2TerminateUi(id) {
  openDestructiveModal({
    title: 'Terminate EC2 Instance',
    summary: 'Permanently terminates EC2 instance ' + id + '.',
    expectedText: id,
    onConfirm: async (confirmAccountId, confirmText) => {
      await api('/api/ec2/instances/' + encodeURIComponent(id) + '/lifecycle', {
        method: 'POST',
        body: JSON.stringify({ action: 'terminate', confirmAccountId, confirmText }),
      });
      toast('EC2 terminated.', 'success');
      await viewEc2(document.getElementById('main-view'));
    },
  });
}

async function viewRds(main) {
  window._rdsStepStatus = {};
  const [rdsRes, clusterRes, vpcRes, sgRes] = await Promise.all([
    api('/api/rds/instances'),
    api('/api/ecs/clusters'),
    api('/api/networking/vpcs').catch(() => ({ vpcs: [] })),
    api('/api/security-groups').catch(() => ({ securityGroups: [] })),
  ]);
  main.innerHTML =
    '<div class="card"><h3><span>Guided RDS-to-ECS Connector (One-by-One Steps)</span><span id="rds-step-pill" class="badge warn-b">Step 1 Pending</span></h3>' +
      '<div id="rds-stepper-bar" class="form-grid" style="margin-bottom:10px;"></div>' +
      '<div class="form-grid">' +
        '<div class="field"><label>RDS Identifier</label><select id="conn-rds">' + rdsRes.instances.map((d) => '<option value="' + esc(d.DBInstanceIdentifier) + '">' + esc(d.DBInstanceIdentifier + ' (' + d.Engine + ')') + '</option>').join('') + '</select></div>' +
        '<div class="field"><label>ECS Cluster</label><select id="conn-cluster">' + clusterRes.clusters.map((c) => '<option value="' + esc(c.clusterName) + '">' + esc(c.clusterName) + '</option>').join('') + '</select></div>' +
        '<div class="field"><label>ECS Service Name</label><input id="conn-svc" placeholder="' + esc((state.org?.companySlug || 'acme') + '-api-service') + '" /></div>' +
      '</div>' +
      '<div class="row-actions" style="margin-top:8px;"><label class="muted" style="font-size:12px;display:flex;align-items:center;gap:6px;"><input type="checkbox" id="rds-unlock-step2" onchange="renderRdsStepperUi()" /> Allow Step 2 Apply without Step 1 preview</label></div>' +
      '<div class="row-actions" style="margin-top:8px;">' +
        '<button class="primary" onclick="runNextRdsStepUi()">Run Next Step (One-by-One)</button>' +
        '<button onclick="connectRdsEcsUi(false)">Step 1: Validate VPC, Secret &amp; Plan</button>' +
        '<button id="btn-rds-apply" class="primary" onclick="connectRdsEcsUi(true)">Step 2: Apply SG + IAM + Roll Out ECS</button>' +
        '<button onclick="validateRdsEcsUi()">Step 3: Validate ECS Tasks &amp; DB</button>' +
      '</div>' +
    '</div>' +
    '<div class="card"><h3>Create Private RDS Database (Encrypted + Secrets Manager Default)</h3>' +
      '<div class="form-grid">' +
        '<div class="field"><label>DB Identifier</label><input id="rds-new-id" placeholder="app-prod-db" /></div>' +
        '<div class="field"><label>Engine</label><select id="rds-new-engine"><option value="postgres">PostgreSQL</option><option value="mysql">MySQL</option><option value="mariadb">MariaDB</option></select></div>' +
        '<div class="field"><label>Instance Class</label><input id="rds-new-class" value="db.t4g.micro" /></div>' +
        '<div class="field"><label>Storage (GiB, gp3 encrypted)</label><input id="rds-new-gb" type="number" value="20" /></div>' +
        '<div class="field"><label>Database Name</label><input id="rds-new-dbname" value="appdb" /></div>' +
        '<div class="field"><label>Master Username</label><input id="rds-new-user" value="appadmin" /></div>' +
        '<div class="field"><label>VPC (uses >=2 subnets)</label><select id="rds-new-vpc">' + vpcRes.vpcs.map((v) => '<option value="' + esc(v.vpcId) + '">' + esc(v.vpcId + ' (' + (v.name || v.cidrBlock) + ')') + '</option>').join('') + '</select></div>' +
        '<div class="field"><label>DB Security Group</label><select id="rds-new-sg">' + sgRes.securityGroups.map((g) => '<option value="' + esc(g.GroupId) + '">' + esc(g.GroupId + ' (' + g.GroupName + ')') + '</option>').join('') + '</select></div>' +
      '</div>' +
      '<div class="row-actions"><button class="primary" onclick="createPrivateRdsUi()">Create Private Encrypted RDS (Secrets Manager)</button></div>' +
    '</div>' +
    tableHtml('RDS Instances', ['Identifier', 'Engine', 'Class', 'Status', 'Endpoint', 'Deletion Protection', 'Actions'],
      rdsRes.instances.map((d) => [
        esc(d.DBInstanceIdentifier),
        esc(d.Engine + ' ' + d.EngineVersion),
        esc(d.DBInstanceClass),
        badge(d.DBInstanceStatus),
        esc(d.Endpoint?.Address || '-'),
        d.DeletionProtection ? badge('Protected') : 'Off',
        '<div class="row-actions"><button class="sm" onclick="rdsActionUi(\\'' + esc(d.DBInstanceIdentifier) + '\\',\\'snapshot\\')">Snapshot</button><button class="sm" onclick="rdsActionUi(\\'' + esc(d.DBInstanceIdentifier) + '\\',\\'reboot\\')">Reboot</button><button class="sm danger" onclick="rdsDeleteUi(\\'' + esc(d.DBInstanceIdentifier) + '\\')">Delete</button></div>'
      ])
    ) +
    '<div id="rds-out"></div>';
  renderRdsStepperUi();
}

function renderRdsStepperUi() {
  const bar = document.getElementById('rds-stepper-bar');
  if (!bar) return;
  const st = window._rdsStepStatus || {};
  const steps = [
    { key: 'plan', label: '1. Validate VPC/Secret/Role', fn: 'connectRdsEcsUi(false)' },
    { key: 'apply', label: '2. Apply SG + IAM + ECS', fn: 'connectRdsEcsUi(true)' },
    { key: 'validate', label: '3. Validate ECS Tasks', fn: 'validateRdsEcsUi()' },
  ];
  bar.innerHTML = steps.map((s) => {
    const val = st[s.key] || 'pending';
    return '<div class="field" style="background:var(--panel-alt);padding:8px 10px;border-radius:8px;border:1px solid var(--border);">' +
      '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;"><strong style="font-size:12px;">' + esc(s.label) + '</strong>' + badge(val === 'done' ? 'succeeded' : val) + '</div>' +
      '<div class="row-actions" style="margin-top:6px;"><button onclick="' + s.fn + '">' + (val === 'done' ? 'Re-run' : 'Run Step') + '</button></div>' +
    '</div>';
  }).join('');

  const unlock = Boolean(document.getElementById('rds-unlock-step2')?.checked);
  const applyBtn = document.getElementById('btn-rds-apply');
  if (applyBtn) applyBtn.disabled = st.plan !== 'done' && !unlock;
  const pill = document.getElementById('rds-step-pill');
  if (pill) {
    const doneCount = steps.filter((s) => st[s.key] === 'done').length;
    pill.className = 'badge ' + (doneCount === 3 ? 'ok' : 'warn-b');
    pill.textContent = doneCount + '/3 Steps Completed';
  }
}

async function runNextRdsStepUi() {
  const st = window._rdsStepStatus || {};
  if (st.plan !== 'done') return connectRdsEcsUi(false);
  if (st.apply !== 'done') return connectRdsEcsUi(true);
  return validateRdsEcsUi();
}

async function createPrivateRdsUi() {
  try {
    const vpcId = document.getElementById('rds-new-vpc').value;
    const topo = await api('/api/networking/vpcs/' + encodeURIComponent(vpcId));
    const subnetIds = (topo.subnets || []).map((s) => s.subnetId).slice(0, 3);
    if (subnetIds.length < 2) {
      toast('Selected VPC needs at least 2 subnets across AZs for an RDS DB Subnet Group.', 'error');
      return;
    }
    const identifier = document.getElementById('rds-new-id').value.trim();
    const res = await api('/api/rds/instances', {
      method: 'POST',
      body: JSON.stringify({
        identifier,
        engine: document.getElementById('rds-new-engine').value,
        environment: 'production',
        instanceClass: document.getElementById('rds-new-class').value.trim(),
        storageType: 'gp3',
        allocatedStorageGb: Number(document.getElementById('rds-new-gb').value),
        databaseName: document.getElementById('rds-new-dbname').value.trim(),
        masterUsername: document.getElementById('rds-new-user').value.trim(),
        credentialMode: 'rds-managed-secret',
        multiAz: false,
        subnetIds,
        securityGroupIds: [document.getElementById('rds-new-sg').value],
        publiclyAccessible: false,
        storageEncrypted: true,
        backupRetentionPeriod: 7,
        deletionProtection: true,
      }),
    });
    toast('Private encrypted RDS ' + identifier + ' provisioning started!', 'success');
    document.getElementById('rds-out').innerHTML = '<div class="card"><h3>Created Private RDS Instance</h3><pre class="codebox">' + esc(JSON.stringify(res, null, 2)) + '</pre></div>';
  } catch (e) { toast(e.message, 'error'); }
}

async function connectRdsEcsUi(execute) {
  try {
    const res = await api('/api/rds/connect-ecs', {
      method: 'POST',
      body: JSON.stringify({
        rdsIdentifier: document.getElementById('conn-rds').value,
        ecsClusterName: document.getElementById('conn-cluster').value,
        ecsServiceName: document.getElementById('conn-svc').value,
        execute,
      }),
    });
    window._rdsStepStatus = { ...(window._rdsStepStatus || {}), [execute ? 'apply' : 'plan']: 'done' };
    renderRdsStepperUi();
    document.getElementById('rds-out').innerHTML = '<div class="card"><h3>RDS + ECS ' + (execute ? 'Applied' : 'Plan') + '</h3><pre class="codebox">' + esc(JSON.stringify(res, null, 2)) + '</pre></div>';
    toast(execute ? 'RDS connected to ECS service.' : 'Connection plan validated cleanly.', 'success');
  } catch (e) {
    window._rdsStepStatus = { ...(window._rdsStepStatus || {}), [execute ? 'apply' : 'plan']: 'failed' };
    renderRdsStepperUi();
    toast(e.message, 'error');
  }
}

async function validateRdsEcsUi() {
  try {
    const rdsId = document.getElementById('conn-rds').value;
    const cluster = document.getElementById('conn-cluster').value;
    const svcName = document.getElementById('conn-svc').value.trim();
    const [rdsInfo, tasksRes] = await Promise.all([
      api('/api/rds/instances/' + encodeURIComponent(rdsId)),
      cluster && svcName
        ? api('/api/ecs/tasks?cluster=' + encodeURIComponent(cluster) + '&service=' + encodeURIComponent(svcName)).catch(() => ({ running: [], stopped: [] }))
        : Promise.resolve({ running: [], stopped: [] }),
    ]);
    const runningCount = (tasksRes.running || []).length;
    const dbStatus = rdsInfo.instance?.DBInstanceStatus || 'unknown';
    const ok = dbStatus === 'available' && (!svcName || runningCount > 0);
    window._rdsStepStatus = { ...(window._rdsStepStatus || {}), validate: ok ? 'done' : 'failed' };
    renderRdsStepperUi();
    document.getElementById('rds-out').innerHTML =
      '<div class="card"><h3><span>Step 3: RDS &amp; ECS Connectivity Validation</span>' + badge(ok ? 'succeeded' : 'warn') + '</h3>' +
        '<p class="muted">RDS ' + esc(rdsId) + ': <strong>' + esc(dbStatus) + '</strong> (' + esc(rdsInfo.instance?.Endpoint?.Address || '-') + ') | Running ECS Tasks: <strong>' + runningCount + '</strong></p>' +
        '<pre class="codebox">' + esc(JSON.stringify({ rdsStatus: dbStatus, endpoint: rdsInfo.instance?.Endpoint, runningTasks: tasksRes.running, recentlyStopped: tasksRes.stopped }, null, 2)) + '</pre>' +
      '</div>';
    toast('RDS & ECS validation completed.', ok ? 'success' : 'warn');
  } catch (e) {
    window._rdsStepStatus = { ...(window._rdsStepStatus || {}), validate: 'failed' };
    renderRdsStepperUi();
    toast(e.message, 'error');
  }
}

async function rdsActionUi(id, action) {
  try {
    await api('/api/rds/instances/' + encodeURIComponent(id) + '/lifecycle', {
      method: 'POST',
      body: JSON.stringify({ action }),
    });
    toast('RDS ' + action + ' triggered for ' + id, 'success');
  } catch (e) { toast(e.message, 'error'); }
}

function rdsDeleteUi(id) {
  openDestructiveModal({
    title: 'Delete RDS Instance (Creates Final Snapshot)',
    summary: 'Deletes RDS instance ' + id + ' and creates final snapshot ' + id + '-final-snap.',
    expectedText: id,
    onConfirm: async (confirmAccountId, confirmText) => {
      await api('/api/rds/instances/' + encodeURIComponent(id), {
        method: 'DELETE',
        body: JSON.stringify({ confirmAccountId, confirmText, skipFinalSnapshot: false, finalSnapshotIdentifier: id + '-final-' + Date.now() }),
      });
      toast('RDS deletion started.', 'success');
      await viewRds(document.getElementById('main-view'));
    },
  });
}

async function viewContainers(main) {
  const [clustersRes, ecrRes] = await Promise.all([api('/api/ecs/clusters'), api('/api/ecr/repositories')]);
  const clusters = clustersRes.clusters;
  let servicesHtml = '';
  for (const c of clusters) {
    const svcs = await api('/api/ecs/services?cluster=' + encodeURIComponent(c.clusterName));
    servicesHtml += tableHtml('ECS Services in ' + c.clusterName, ['Service', 'Status', 'Running/Desired', 'Task Def', 'Actions'],
      svcs.services.map((s) => [
        esc(s.serviceName),
        badge(s.status),
        esc(s.runningCount + '/' + s.desiredCount),
        esc(s.taskDefinition?.split('/').pop()),
        '<div class="row-actions">' +
          '<button class="sm" onclick="ecsTasksUi(\\'' + esc(c.clusterName) + '\\',\\'' + esc(s.serviceName) + '\\')">Debug Tasks</button>' +
          '<button class="sm primary" onclick="ecsScaleUi(\\'' + esc(c.clusterName) + '\\',\\'' + esc(s.serviceName) + '\\')">Scale</button>' +
          '<button class="sm warn" onclick="ecsForceUi(\\'' + esc(c.clusterName) + '\\',\\'' + esc(s.serviceName) + '\\')">Restart</button>' +
        '</div>'
      ])
    );
  }
  main.innerHTML =
    '<div class="grid-2">' +
      '<div class="card"><h3>Create ECS Cluster</h3><div class="row-actions"><input id="ecs-new-cluster" placeholder="production-cluster" /><button class="primary" onclick="createClusterUi()">Create Cluster</button></div></div>' +
      '<div class="card"><h3>Create ECR Repository</h3><div class="row-actions"><input id="ecr-new-repo" placeholder="' + esc((state.org?.companySlug || 'acme') + '-api') + '" /><button class="primary" onclick="createEcrUi()">Create Repo</button></div></div>' +
    '</div>' +
    servicesHtml +
    tableHtml('ECR Repositories', ['Name', 'URI', 'Mutability', 'Scan On Push'],
      ecrRes.repositories.map((r) => [esc(r.repositoryName), esc(r.repositoryUri), esc(r.imageTagMutability), r.imageScanningConfiguration?.scanOnPush ? 'Yes' : 'No'])
    ) +
    '<div id="ecs-out"></div>';
}

async function createClusterUi() {
  try {
    await api('/api/ecs/clusters', { method: 'POST', body: JSON.stringify({ clusterName: document.getElementById('ecs-new-cluster').value }) });
    toast('ECS cluster created.', 'success');
    await viewContainers(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

async function createEcrUi() {
  try {
    await api('/api/ecr/repositories', {
      method: 'POST',
      body: JSON.stringify({ repositoryName: document.getElementById('ecr-new-repo').value, scanOnPush: true, imageTagMutability: 'IMMUTABLE', encryptionType: 'AES256', keepLastTaggedCount: 20 }),
    });
    toast('ECR repository created.', 'success');
    await viewContainers(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

async function ecsTasksUi(cluster, service) {
  const res = await api('/api/ecs/tasks?cluster=' + encodeURIComponent(cluster) + '&service=' + encodeURIComponent(service));
  document.getElementById('ecs-out').innerHTML =
    tableHtml('Running Tasks: ' + service, ['Task ID', 'Status', 'Health', 'Action'],
      res.running.map((t) => [esc(t.taskArn?.split('/').pop()), badge(t.lastStatus), esc(t.healthStatus), '<button class="sm danger" onclick="stopTaskUi(\\'' + esc(cluster) + '\\',\\'' + esc(t.taskArn) + '\\')">Stop Task</button>'])
    ) +
    tableHtml('Stopped Tasks (Exit Reasons)', ['Task ID', 'Stop Code', 'Stopped Reason', 'Exit Code'],
      res.stopped.map((t) => [esc(t.taskArn?.split('/').pop()), esc(t.stopCode), esc(t.stoppedReason), esc(t.containers?.[0]?.exitCode)])
    );
}

async function stopTaskUi(clusterName, taskArn) {
  await api('/api/ecs/tasks/stop', { method: 'POST', body: JSON.stringify({ clusterName, taskArn }) });
  toast('Task stop requested.', 'success');
}

async function ecsScaleUi(clusterName, serviceName) {
  const desiredCount = Number(prompt('New desired task count:', '2'));
  if (!Number.isFinite(desiredCount)) return;
  await api('/api/ecs/services', { method: 'PATCH', body: JSON.stringify({ clusterName, serviceName, desiredCount }) });
  toast('Updated desired count to ' + desiredCount, 'success');
  await viewContainers(document.getElementById('main-view'));
}

async function ecsForceUi(clusterName, serviceName) {
  await api('/api/ecs/services', { method: 'PATCH', body: JSON.stringify({ clusterName, serviceName, forceNewDeployment: true }) });
  toast('Rolling restart triggered for ' + serviceName, 'success');
}

async function viewAlbDomainsSsl(main) {
  const [albs, tgs, certs, zones] = await Promise.all([
    api('/api/alb/load-balancers'),
    api('/api/target-groups'),
    api('/api/acm/certificates'),
    api('/api/route53/zones'),
  ]);
  main.innerHTML =
    '<div class="card"><h3>Request ACM SSL Certificate (DNS Validation)</h3><div class="row-actions"><input id="acm-domain" placeholder="api.example.com" /><button class="primary" onclick="requestCertUi()">Request Certificate</button></div></div>' +
    tableHtml('Application Load Balancers', ['Name', 'Scheme', 'State', 'DNS Name'],
      albs.loadBalancers.map((lb) => [esc(lb.LoadBalancerName), esc(lb.Scheme), badge(lb.State?.Code), esc(lb.DNSName)])
    ) +
    tableHtml('Target Groups', ['Name', 'Type', 'Protocol:Port', 'Health Path', 'Action'],
      tgs.targetGroups.map((t) => [esc(t.TargetGroupName), esc(t.TargetType), esc(t.Protocol + ':' + t.Port), esc(t.HealthCheckPath), '<button class="sm" onclick="tgHealthUi(\\'' + esc(t.TargetGroupArn) + '\\')">Inspect Health</button>'])
    ) +
    tableHtml('ACM Certificates', ['Domain', 'Status', 'ARN'],
      certs.certificates.map((c) => [esc(c.DomainName), badge(c.Status), esc(c.CertificateArn)])
    ) +
    tableHtml('Route 53 Hosted Zones', ['Zone ID', 'Domain', 'Records'],
      zones.zones.map((z) => [esc(z.Id), esc(z.Name), esc(z.ResourceRecordSetCount)])
    ) +
    '<div id="alb-out"></div>';
}

async function requestCertUi() {
  try {
    const res = await api('/api/acm/certificates', { method: 'POST', body: JSON.stringify({ domainName: document.getElementById('acm-domain').value }) });
    document.getElementById('alb-out').innerHTML = '<div class="card"><h3>ACM DNS Validation Records</h3><pre class="codebox">' + esc(JSON.stringify(res, null, 2)) + '</pre></div>';
    toast('ACM certificate requested.', 'success');
  } catch (e) { toast(e.message, 'error'); }
}

async function tgHealthUi(arn) {
  const res = await api('/api/target-groups/health?arn=' + encodeURIComponent(arn));
  document.getElementById('alb-out').innerHTML = tableHtml('Target Health', ['Target ID', 'Port', 'State', 'Reason'],
    res.health.map((h) => [esc(h.Target?.Id), esc(h.Target?.Port), badge(h.TargetHealth?.State), esc(h.TargetHealth?.Reason)])
  );
}

async function viewServerlessOps(main) {
  const [lambdas, logs, secrets, params, queues, topics, cf] = await Promise.all([
    api('/api/lambda/functions').catch(() => ({ functions: [] })),
    api('/api/logs/groups').catch(() => ({ groups: [] })),
    api('/api/secrets').catch(() => ({ secrets: [] })),
    api('/api/ssm/parameters').catch(() => ({ parameters: [] })),
    api('/api/sqs/queues').catch(() => ({ queues: [] })),
    api('/api/sns/topics').catch(() => ({ topics: [] })),
    api('/api/cloudfront/distributions').catch(() => ({ distributions: [] })),
  ]);
  main.innerHTML =
    tableHtml('AWS Lambda Functions', ['Name', 'Runtime', 'Memory', 'Timeout', 'Actions'],
      lambdas.functions.map((f) => [esc(f.FunctionName), esc(f.Runtime), esc(f.MemorySize + ' MB'), esc(f.Timeout + 's'), '<button class="sm primary" onclick="invokeLambdaUi(\\'' + esc(f.FunctionName) + '\\')">Invoke Test</button>'])
    ) +
    tableHtml('CloudWatch Log Groups', ['Log Group', 'Retention', 'Actions'],
      logs.groups.map((g) => [esc(g.logGroupName), esc((g.retentionInDays || 'Never') + ' d'), '<button class="sm" onclick="queryLogsUi(\\'' + esc(g.logGroupName) + '\\')">View Recent Logs</button>'])
    ) +
    tableHtml('SQS Queues', ['Name', 'Type', 'Available', 'DLQ', 'Actions'],
      queues.queues.map((q) => [esc(q.name), q.isFifo ? 'FIFO' : 'Standard', esc(q.messagesAvailable), q.hasDlq ? 'Yes' : 'No', '<button class="sm" onclick="sendSqsUi(\\'' + esc(q.url) + '\\')">Send Test Msg</button>'])
    ) +
    tableHtml('CloudFront Distributions', ['ID', 'Domain', 'Status', 'Action'],
      cf.distributions.map((d) => [esc(d.Id), esc(d.DomainName), badge(d.Status), '<button class="sm warn" onclick="invalidateCfUi(\\'' + esc(d.Id) + '\\')">Invalidate /*</button>'])
    ) +
    tableHtml('Secrets Manager (Metadata) & SSM Parameters', ['Kind', 'Name', 'Info'],
      [
        ...secrets.secrets.map((s) => ['Secret', esc(s.Name), esc(s.ARN)]),
        ...params.parameters.map((p) => ['SSM ' + esc(p.Type), esc(p.Name), 'v' + esc(p.Version)]),
      ]
    ) +
    '<div class="grid-2">' +
      '<div class="card"><h3>Create Secrets Manager Secret</h3><div class="form-grid"><div class="field"><label>Name</label><input id="sec-name" placeholder="prod/app/api-key" /></div><div class="field"><label>Value</label><input id="sec-val" type="password" /></div></div><button class="primary" onclick="createSecretUi()">Create Secret</button></div>' +
      '<div class="card"><h3>Put SSM Parameter</h3><div class="form-grid"><div class="field"><label>Name</label><input id="ssm-name" placeholder="/prod/app/PORT" /></div><div class="field"><label>Type</label><select id="ssm-type"><option value="SecureString">SecureString</option><option value="String">String</option></select></div><div class="field"><label>Value</label><input id="ssm-val" type="password" /></div></div><button class="primary" onclick="putSsmUi()">Save Parameter</button></div>' +
    '</div>' +
    '<div class="grid-2">' +
      '<div class="card"><h3>Create SQS Queue (+ DLQ)</h3><div class="row-actions"><input id="sqs-new" placeholder="jobs-queue" /><button class="primary" onclick="createSqsUi()">Create Standard Queue + DLQ</button></div></div>' +
      '<div class="card"><h3>Create SNS Topic</h3><div class="row-actions"><input id="sns-new" placeholder="app-alerts" /><button class="primary" onclick="createSnsUi()">Create Topic</button></div></div>' +
    '</div>' +
    '<div id="ops-out"></div>';
  void topics;
}

async function invokeLambdaUi(name) {
  const payload = prompt('JSON payload for ' + name + ':', '{}');
  if (payload === null) return;
  const res = await api('/api/lambda/functions/' + encodeURIComponent(name) + '/invoke', { method: 'POST', body: JSON.stringify({ payload }) });
  document.getElementById('ops-out').innerHTML = '<div class="card"><h3>Lambda Invoke Output (' + esc(name) + ')</h3><pre class="codebox">' + esc(JSON.stringify(res, null, 2)) + '</pre></div>';
}

async function queryLogsUi(logGroup) {
  const res = await api('/api/logs/events?logGroup=' + encodeURIComponent(logGroup) + '&minutes=60');
  document.getElementById('ops-out').innerHTML = '<div class="card"><h3>Logs: ' + esc(logGroup) + '</h3><pre class="codebox">' +
    esc(res.events.map((e) => new Date(e.timestamp || 0).toISOString().slice(11, 23) + ' ' + (e.message || '').trimEnd()).join('\\n') || '(no events)') + '</pre></div>';
}

async function sendSqsUi(queueUrl) {
  const messageBody = prompt('Message JSON body:', '{"event":"test"}');
  if (messageBody === null) return;
  const res = await api('/api/sqs/send', { method: 'POST', body: JSON.stringify({ queueUrl, messageBody }) });
  toast('Sent SQS message ID: ' + res.messageId, 'success');
}

async function invalidateCfUi(distributionId) {
  const res = await api('/api/cloudfront/invalidate', { method: 'POST', body: JSON.stringify({ distributionId, paths: ['/*'] }) });
  toast('CloudFront invalidation created: ' + res.invalidationId, 'success');
}

async function createSecretUi() {
  try {
    const res = await api('/api/secrets', { method: 'POST', body: JSON.stringify({ name: document.getElementById('sec-name').value, secretString: document.getElementById('sec-val').value }) });
    toast('Created secret: ' + res.arn, 'success');
    await viewServerlessOps(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

async function putSsmUi() {
  try {
    const res = await api('/api/ssm/parameters', { method: 'POST', body: JSON.stringify({ name: document.getElementById('ssm-name').value, type: document.getElementById('ssm-type').value, value: document.getElementById('ssm-val').value }) });
    toast('Saved SSM parameter (v' + res.version + ')', 'success');
    await viewServerlessOps(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

async function createSqsUi() {
  try {
    const res = await api('/api/sqs/queues', { method: 'POST', body: JSON.stringify({ name: document.getElementById('sqs-new').value, fifo: false, createDeadLetterQueue: true }) });
    toast('Created queue: ' + res.queueUrl, 'success');
    await viewServerlessOps(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

async function createSnsUi() {
  try {
    const res = await api('/api/sns/topics', { method: 'POST', body: JSON.stringify({ name: document.getElementById('sns-new').value }) });
    toast('Created SNS topic: ' + res.topicArn, 'success');
    await viewServerlessOps(document.getElementById('main-view'));
  } catch (e) { toast(e.message, 'error'); }
}

function renderStepProgressHtml(job) {
  if (!job) return '';
  const pct = job.totalSteps > 0 ? Math.round((job.completedCount / job.totalSteps) * 100) : 0;
  const barCls = job.status === 'failed' ? 'step-progress-fill failed' : 'step-progress-fill';
  return '<div class="card">' +
    '<h3><span>' + esc(job.title) + '</span><span class="row-actions">' + badge(job.status) + '<strong>' + esc(job.summaryText) + '</strong></span></h3>' +
    (job.error ? '<p style="color:#fca5a5;margin:4px 0;">Error: ' + esc(job.error) + '</p>' : '') +
    '<div class="step-progress-bar"><div class="' + barCls + '" style="width:' + pct + '%;"></div></div>' +
    '<div class="step-list">' +
      job.steps.map((s) =>
        '<div class="step-item">' +
          '<div style="display:flex;justify-content:space-between;gap:6px;"><strong>Step ' + s.index + '/' + s.total + ': ' + esc(s.name) + '</strong>' + badge(s.status) + '</div>' +
          (s.detail ? '<div class="muted">' + esc(s.detail) + (s.durationMs !== undefined ? ' (' + s.durationMs + 'ms)' : '') + '</div>' : (s.durationMs !== undefined ? '<div class="muted">' + s.durationMs + 'ms</div>' : '')) +
          (s.error ? '<div style="color:#fca5a5;font-size:11px;">' + esc(s.error) + '</div>' : '') +
        '</div>'
      ).join('') +
    '</div>' +
  '</div>';
}

function formatLogLineHtml(entry) {
  const lvl = String(entry.level || 'info').toLowerCase();
  const time = String(entry.timestamp || '').slice(11, 23);
  const progress = entry.data && entry.data.progress ? ' [' + esc(entry.data.progress) + ']' : '';
  return '<div class="log-line log-lvl-' + esc(lvl) + '">[' + esc(time) + '] ' + esc(lvl.toUpperCase()) + progress + ' ' + esc(entry.message) + '</div>';
}

function ingestServerLogs(entries, meta) {
  for (const e of entries) {
    if (!state.logs.some((x) => x.seq === e.seq)) {
      state.logs.push(e);
      if (e.seq > state.latestLogSeq) state.latestLogSeq = e.seq;
    }
  }
  if (state.logs.length > 500) {
    state.logs = state.logs.slice(-500);
  }
  if (meta) {
    if (meta.level) state.logMeta.level = meta.level;
    if (meta.consoleLogging !== undefined) state.logMeta.consoleLogging = meta.consoleLogging;
    if (meta.logFilePath) state.logMeta.logFilePath = meta.logFilePath;
  }
  const pill = document.getElementById('log-count-pill');
  if (pill) pill.textContent = String(state.logs.length);
  renderLogDrawerLines();
  if (state.page === 'server-logs') renderFullServerLogsTable();
}

function upsertJobSnapshot(job) {
  if (!job || !job.jobId) return;
  const idx = state.jobs.findIndex((j) => j.jobId === job.jobId);
  if (idx >= 0) state.jobs[idx] = job;
  else state.jobs.unshift(job);
  if (state.jobs.length > 30) state.jobs = state.jobs.slice(0, 30);

  const pill = document.getElementById('active-job-pill');
  const latest = state.jobs[0];
  if (pill && latest) {
    pill.style.display = 'inline-block';
    pill.className = 'badge ' + (latest.status === 'failed' ? 'err' : latest.status === 'completed' ? 'ok' : 'warn-b');
    pill.textContent = latest.title + ': ' + latest.summaryText;
  }
  const drawerBadge = document.getElementById('drawer-job-badge');
  if (drawerBadge && latest) {
    drawerBadge.className = 'badge ' + (latest.status === 'failed' ? 'err' : latest.status === 'completed' ? 'ok' : 'warn-b');
    drawerBadge.textContent = latest.summaryText;
  }
  const drawerJob = document.getElementById('drawer-active-job');
  if (drawerJob && latest) {
    drawerJob.innerHTML = '<div style="padding:6px 16px;border-bottom:1px solid var(--border);font-size:12px;"><strong>' + esc(latest.title) + '</strong> — ' + esc(latest.summaryText) + (latest.currentStepName ? ' (' + esc(latest.currentStepName) + ')' : '') + '</div>';
  }
  if (state.activeJobId === job.jobId && state.activeJobTargetId) {
    const target = document.getElementById(state.activeJobTargetId);
    if (target) target.innerHTML = renderStepProgressHtml(job);
  }
  if (state.page === 'server-logs') renderFullJobsSection();
}

function renderLogDrawerLines() {
  const box = document.getElementById('drawer-log-lines');
  if (!box) return;
  const minLvl = (document.getElementById('drawer-level-filter')?.value) || 'all';
  const q = ((document.getElementById('drawer-search')?.value) || '').trim().toLowerCase();
  const rank = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };
  const minRank = minLvl === 'all' ? 0 : (rank[minLvl] || 0);
  const filtered = state.logs.filter((e) => {
    if ((rank[e.level] || 20) < minRank) return false;
    if (q && !(String(e.message) + ' ' + JSON.stringify(e.data || {})).toLowerCase().includes(q)) return false;
    return true;
  });
  box.innerHTML = filtered.slice(-150).map(formatLogLineHtml).join('') || '<div class="muted">No matching server logs yet.</div>';
  if (document.getElementById('drawer-autoscroll')?.checked) {
    box.scrollTop = box.scrollHeight;
  }
}

function toggleLogDrawer(forceOpen) {
  const el = document.getElementById('live-log-drawer');
  if (!el) return;
  state.logDrawerOpen = typeof forceOpen === 'boolean' ? forceOpen : !state.logDrawerOpen;
  el.classList.toggle('open', state.logDrawerOpen);
  if (state.logDrawerOpen) renderLogDrawerLines();
}

async function refreshLogsNow() {
  try {
    const [logsRes, jobsRes] = await Promise.all([
      api('/api/server-logs?limit=200'),
      api('/api/jobs?limit=20'),
    ]);
    ingestServerLogs(logsRes.entries || [], logsRes);
    for (const j of (jobsRes.jobs || []).reverse()) upsertJobSnapshot(j);
  } catch {}
}

async function clearServerLogsUi() {
  try {
    await api('/api/server-logs', { method: 'DELETE' });
    state.logs = [];
    renderLogDrawerLines();
    if (state.page === 'server-logs') renderFullServerLogsTable();
    toast('Cleared live server log buffer.', 'info');
  } catch (e) { toast(e.message, 'error'); }
}

function connectLiveLogStream() {
  refreshLogsNow();
  if (typeof EventSource === 'undefined') {
    setInterval(refreshLogsNow, 3000);
    return;
  }
  try {
    if (state.logStream) state.logStream.close();
    const es = new EventSource('/api/logs/stream');
    state.logStream = es;
    es.addEventListener('snapshot', (ev) => {
      const data = JSON.parse(ev.data);
      ingestServerLogs(data.entries || [], data);
      for (const j of (data.jobs || []).reverse()) upsertJobSnapshot(j);
    });
    es.addEventListener('log', (ev) => {
      const entry = JSON.parse(ev.data);
      ingestServerLogs([entry]);
    });
    es.addEventListener('job', (ev) => {
      const job = JSON.parse(ev.data);
      upsertJobSnapshot(job);
    });
    es.onerror = () => {
      // Browser auto-reconnects EventSource; also keep lightweight fallback sync
    };
  } catch {
    setInterval(refreshLogsNow, 3000);
  }
}

async function viewServerLogsAndJobs(main) {
  await refreshLogsNow();
  const hist = await api('/api/history?limit=50').catch(() => ({ records: [] }));
  window._lastHistRecords = hist.records || [];

  main.innerHTML =
    '<div class="card"><h3><span>Live Server Logs &amp; Log Configuration</span><span class="muted">File: ' + esc(state.logMeta.logFilePath || 'aws-infra-manager.log') + '</span></h3>' +
      '<div class="form-grid">' +
        '<div class="field"><label>Server Log Level (live anytime)</label><select id="srv-log-lvl"><option value="debug">debug (all details)</option><option value="info">info</option><option value="warn">warn</option><option value="error">error</option></select></div>' +
        '<div class="field"><label>Stream to Server Console (stdout)</label><select id="srv-log-console"><option value="true">Enabled</option><option value="false">Disabled</option></select></div>' +
        '<div class="field"><label>Filter View by Level</label><select id="srv-view-lvl" onchange="renderFullServerLogsTable()"><option value="all">All Levels</option><option value="debug">debug+</option><option value="info">info+</option><option value="warn">warn+</option><option value="error">error only</option></select></div>' +
        '<div class="field"><label>Filter Text</label><input id="srv-view-q" placeholder="Search logs..." oninput="renderFullServerLogsTable()" /></div>' +
      '</div>' +
      '<div class="row-actions">' +
        '<button class="primary" onclick="saveServerLogConfigUi()">Apply Log Config Live</button>' +
        '<button onclick="refreshLogsNow()">Refresh Logs &amp; Jobs</button>' +
        '<button onclick="toggleLogDrawer(true)">Open Persistent Bottom Drawer</button>' +
        '<button onclick="clearServerLogsUi()">Clear Live Buffer</button>' +
      '</div>' +
    '</div>' +
    '<div id="full-jobs-box"></div>' +
    '<div class="card"><h3>Server Log Stream (Redacted)</h3><div id="full-logs-box" class="log-drawer-body" style="max-height:360px;background:#050811;border:1px solid var(--border);border-radius:8px;"></div></div>' +
    tableHtml('Persistent Operation Audit History', ['Time', 'Account', 'Region', 'Type', 'Resource', 'Operation', 'Status', 'Error / Details'],
      window._lastHistRecords.map((r) => [esc(r.timestamp.slice(0, 19).replace('T', ' ')), esc(r.accountId), esc(r.region), esc(r.resourceType), esc(r.resourceId), esc(r.operation), badge(r.status), esc(r.errorDetails || '-')])
    );

  document.getElementById('srv-log-lvl').value = state.logMeta.level || 'info';
  document.getElementById('srv-log-console').value = String(state.logMeta.consoleLogging !== false);
  renderFullJobsSection();
  renderFullServerLogsTable();
}

function renderFullJobsSection() {
  const box = document.getElementById('full-jobs-box');
  if (!box) return;
  box.innerHTML = state.jobs.length
    ? state.jobs.map(renderStepProgressHtml).join('')
    : '<div class="card"><span class="muted">No multi-step jobs run in this server session yet.</span></div>';
}

function renderFullServerLogsTable() {
  const box = document.getElementById('full-logs-box');
  if (!box) return;
  const minLvl = (document.getElementById('srv-view-lvl')?.value) || 'all';
  const q = ((document.getElementById('srv-view-q')?.value) || '').trim().toLowerCase();
  const rank = { debug: 10, info: 20, warn: 30, error: 40, fatal: 50 };
  const minRank = minLvl === 'all' ? 0 : (rank[minLvl] || 0);
  const filtered = state.logs.filter((e) => {
    if ((rank[e.level] || 20) < minRank) return false;
    if (q && !(String(e.message) + ' ' + JSON.stringify(e.data || {})).toLowerCase().includes(q)) return false;
    return true;
  });
  box.innerHTML = filtered.slice(-300).map(formatLogLineHtml).join('') || '<div class="muted">No logs recorded yet.</div>';
  box.scrollTop = box.scrollHeight;
}

async function saveServerLogConfigUi() {
  try {
    const logLevel = document.getElementById('srv-log-lvl').value;
    const consoleLogging = document.getElementById('srv-log-console').value === 'true';
    await api('/api/settings', { method: 'POST', body: JSON.stringify({ logLevel, consoleLogging }) });
    state.logMeta.level = logLevel;
    state.logMeta.consoleLogging = consoleLogging;
    toast('Updated live server logging (' + logLevel + ', console=' + consoleLogging + ')', 'success');
    await refreshLogsNow();
  } catch (e) { toast(e.message, 'error'); }
}

async function viewHistorySettings(main) {
  const [hist, shared, settings, profiles, regRes] = await Promise.all([
    api('/api/history?limit=50'),
    api('/api/shared-resources'),
    api('/api/settings'),
    api('/api/profiles'),
    api('/api/regions').catch(() => ({ regions: ['us-east-1', 'ap-south-1', 'us-west-2', 'eu-west-1', 'ap-southeast-1'] })),
  ]);
  const s = settings.settings;
  const bg = s.blueGreenDefaults || {};
  const rf = s.reactFrontendDefaults || {};
  const org = settings.organization || state.org || {};
  if (settings.organization) state.org = settings.organization;
  main.innerHTML =
    '<div class="grid-2">' +
      '<div class="card"><h3>AWS Profile &amp; Account Switcher</h3>' +
        '<div class="form-grid"><div class="field"><label>Available Local Profiles</label><select id="prof-sel">' + profiles.profiles.map((p) => '<option value="' + esc(p.name) + '"' + (p.name === profiles.currentProfile ? ' selected' : '') + '>' + esc(p.name + (p.isSso ? ' (SSO)' : '')) + '</option>').join('') + '</select></div></div>' +
        '<button class="warn" onclick="switchProfileUi()">Switch Profile (Explicit Account Confirmation)</button>' +
      '</div>' +
      '<div class="card"><h3>Configurable Runtime Settings (' + esc(settings.configDir) + ')</h3>' +
        '<div class="form-grid">' +
          '<div class="field"><label>Default AWS Region</label><select id="cfg-region">' + regRes.regions.map((r) => { const rc = typeof r === 'string' ? r : r.code; return '<option value="' + esc(rc) + '"' + (rc === s.defaultRegion ? ' selected' : '') + '>' + esc(rc) + '</option>'; }).join('') + '</select></div>' +
          '<div class="field"><label>Default Environment</label><select id="cfg-env"><option value="development">development</option><option value="staging">staging</option><option value="production">production</option><option value="sandbox">sandbox</option></select></div>' +
          '<div class="field"><label>Server Log Level</label><select id="cfg-log-lvl"><option value="debug">debug</option><option value="info">info</option><option value="warn">warn</option><option value="error">error</option></select></div>' +
          '<div class="field"><label>Console Stdout Logs</label><select id="cfg-console-log"><option value="true">Enabled</option><option value="false">Disabled</option></select></div>' +
          '<div class="field"><label>Show Cost Estimates</label><select id="cfg-costs"><option value="true">Enabled</option><option value="false">Disabled</option></select></div>' +
          '<div class="field"><label>Confirm Account Before Delete</label><select id="cfg-confirm-del"><option value="true">Required</option><option value="false">Disabled</option></select></div>' +
          '<div class="field"><label>Polling Interval (ms)</label><input id="cfg-poll-ms" type="number" value="' + esc(s.pollingIntervalMs) + '" /></div>' +
          '<div class="field"><label>Company Name (env/UI configurable)</label><input id="cfg-org-name" value="' + esc(org.companyName || 'Acme') + '" /></div>' +
          '<div class="field"><label>Company Slug (resource prefix)</label><input id="cfg-org-slug" value="' + esc(org.companySlug || 'acme') + '" /></div>' +
          '<div class="field"><label>Default GitHub Org</label><input id="cfg-org-gh" value="' + esc(org.githubOrg || 'acme-corp') + '" /></div>' +
          '<div class="field"><label>Base Domain</label><input id="cfg-org-domain" value="' + esc(org.baseDomain || 'example.com') + '" /></div>' +
          '<div class="field"><label>Default Shared ALB Name</label><input id="cfg-bg-alb" value="' + esc(bg.preferredAlbName || org.sharedAlbName || 'shared-app-lb') + '" /></div>' +
          '<div class="field"><label>Default Blue / Green / Container Ports</label><div class="row-actions"><input id="cfg-bg-blue" type="number" value="' + esc(bg.bluePort || 5001) + '" style="width:76px;" /><input id="cfg-bg-green" type="number" value="' + esc(bg.greenPort || 5002) + '" style="width:76px;" /><input id="cfg-bg-cont" type="number" value="' + esc(bg.containerPort || 80) + '" style="width:76px;" /></div></div>' +
          '<div class="field"><label>Default Frontend Cert Mode</label><select id="cfg-rf-cert"><option value="none">No Custom Cert</option><option value="existing-us-east-1">Existing us-east-1 ACM</option><option value="request-us-east-1">Request us-east-1 ACM</option></select></div>' +
        '</div>' +
        '<div class="row-actions"><button class="primary" onclick="saveAllSettingsUi()">Save All Configuration Anytime</button><button data-page="server-logs" onclick="goPage(this.dataset.page)">Open Full Server Logs</button></div>' +
      '</div>' +
    '</div>' +
    tableHtml('Shared Infrastructure Registry', ['Type', 'Resource ID', 'Region', 'Dependents'],
      shared.sharedResources.map((x) => [esc(x.type), esc(x.resourceId), esc(x.region), esc((x.dependents || []).join(', ') || 'none')])
    ) +
    tableHtml('Operation Audit History (Secrets Redacted)', ['Time', 'Account', 'Region', 'Type', 'Resource', 'Operation', 'Status', 'Error'],
      hist.records.map((r) => [esc(r.timestamp.slice(0, 19).replace('T', ' ')), esc(r.accountId), esc(r.region), esc(r.resourceType), esc(r.resourceId), esc(r.operation), badge(r.status), esc(r.errorDetails || '-')])
    );

  document.getElementById('cfg-env').value = s.defaultEnvironment || 'development';
  document.getElementById('cfg-log-lvl').value = s.logLevel || 'info';
  document.getElementById('cfg-console-log').value = String(s.consoleLogging !== false);
  document.getElementById('cfg-costs').value = String(s.showCostEstimates !== false);
  document.getElementById('cfg-confirm-del').value = String(s.confirmAccountBeforeDestructive !== false);
  document.getElementById('cfg-rf-cert').value = rf.certificateMode || 'none';
}

async function saveAllSettingsUi() {
  try {
    await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        defaultRegion: document.getElementById('cfg-region').value,
        defaultEnvironment: document.getElementById('cfg-env').value,
        logLevel: document.getElementById('cfg-log-lvl').value,
        consoleLogging: document.getElementById('cfg-console-log').value === 'true',
        showCostEstimates: document.getElementById('cfg-costs').value === 'true',
        confirmAccountBeforeDestructive: document.getElementById('cfg-confirm-del').value === 'true',
        pollingIntervalMs: Number(document.getElementById('cfg-poll-ms').value),
        organization: {
          companyName: document.getElementById('cfg-org-name').value.trim() || undefined,
          companySlug: document.getElementById('cfg-org-slug').value.trim() || undefined,
          githubOrg: document.getElementById('cfg-org-gh').value.trim() || undefined,
          baseDomain: document.getElementById('cfg-org-domain').value.trim() || undefined,
          sharedAlbName: document.getElementById('cfg-bg-alb').value.trim() || undefined,
        },
        blueGreenDefaults: {
          preferredAlbName: document.getElementById('cfg-bg-alb').value.trim() || (state.org?.sharedAlbName || 'shared-app-lb'),
          bluePort: Number(document.getElementById('cfg-bg-blue').value),
          greenPort: Number(document.getElementById('cfg-bg-green').value),
          containerPort: Number(document.getElementById('cfg-bg-cont').value),
        },
        reactFrontendDefaults: {
          certificateMode: document.getElementById('cfg-rf-cert').value,
        },
      }),
    });
    toast('All runtime settings & logging config saved!', 'success');
    await refreshLogsNow();
  } catch (e) { toast(e.message, 'error'); }
}

async function switchProfileUi() {
  const profileName = document.getElementById('prof-sel').value;
  if (!confirm('Switch AWS profile to "' + profileName + '"? This may change the active AWS account.')) return;
  try {
    await api('/api/session/profile', { method: 'POST', body: JSON.stringify({ profileName, allowAccountSwitch: true }) });
    await loadOverview();
    toast('Switched to profile ' + profileName, 'success');
    await renderPage();
  } catch (e) { toast(e.message, 'error'); }
}

window.addEventListener('DOMContentLoaded', () => {
  renderSidebar();
  connectLiveLogStream();
  document.getElementById('search-box').addEventListener('input', (e) => {
    state.search = e.target.value;
    renderPage();
  });
  document.getElementById('region-select').addEventListener('change', async (e) => {
    await api('/api/region', { method: 'POST', body: JSON.stringify({ region: e.target.value }) });
    await loadOverview();
    await renderPage();
  });
  document.getElementById('refresh-btn').addEventListener('click', async () => {
    await loadOverview();
    await renderPage();
  });
  document.getElementById('modal-cancel').addEventListener('click', closeDestructiveModal);
  document.getElementById('modal-confirm-btn').addEventListener('click', async () => {
    if (!state.pendingConfirm) return;
    const acct = document.getElementById('modal-account').value.trim();
    const typed = document.getElementById('modal-confirm-text').value.trim();
    try {
      await state.pendingConfirm.onConfirm(acct, typed);
      closeDestructiveModal();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  window.addEventListener('popstate', () => {
    goPage(resolvePageFromLocation(), { skipPush: true });
  });
  goPage(resolvePageFromLocation(), {
    skipPush: true,
    initialParams: new URLSearchParams(window.location.search || ''),
  });
});
`;
}
