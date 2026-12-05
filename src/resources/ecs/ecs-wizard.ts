import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showKeyValue, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { connectRdsToEcsWizard } from '../../deployments/database-stack/database-stack-wizard.js';
import { SecurityGroupManager } from '../../networking/security-group-manager.js';
import { SubnetManager } from '../../networking/subnet-manager.js';
import { VpcManager } from '../../networking/vpc-manager.js';
import { IamDiscovery } from '../../permissions/iam-discovery.js';
import { ECS_TASK_EXECUTION_MANAGED_POLICY } from '../../permissions/permission-presets.js';
import { CloudWatchLogsManager } from '../cloudwatch/logs-manager.js';
import { IamManager } from '../iam/iam-manager.js';
import { selectExistingVpc } from '../networking/networking-wizard.js';
import { selectExistingSg } from '../security-groups/sg-wizard.js';
import { TargetGroupManager } from '../target-groups/target-group-manager.js';
import { EcsManager, FARGATE_CPU_MEMORY_MATRIX, validateFargateCpuMemory } from './ecs-manager.js';

export async function runEcsWizard(ctx: AppContext): Promise<void> {
  const ecsMgr = new EcsManager(
    ctx.clients.ecs(),
    ctx.clients.cloudWatchLogs(),
    ctx.clients.autoScaling(),
  );

  while (true) {
    const action = await promptSelect({
      message: 'Amazon ECS (Fargate) Management:',
      options: [
        { value: 'list-clusters', label: 'Discover ECS Clusters & Services' },
        {
          value: 'debug-tasks',
          label: 'Inspect Running & Stopped Tasks (Exit Reasons / Logs / Stop)',
        },
        { value: 'create-cluster', label: 'Create ECS Cluster' },
        { value: 'create-service', label: 'Register Task Definition & Create Fargate Service' },
        {
          value: 'update-service',
          label: 'Update ECS Service (Image / CPU-Mem / Desired Count / Rollback)',
        },
        { value: 'connect-rds', label: 'Connect RDS Database (SG + Secrets Manager)' },
        { value: 'autoscaling', label: 'Configure Service Auto Scaling (CPU / Memory)' },
        { value: 'delete-service', label: 'Delete ECS Service (DESTRUCTIVE)' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list-clusters') {
      const spinner = ora('Discovering ECS clusters...').start();
      const clusters = await ecsMgr.listClusters();
      spinner.stop();
      showTable(
        'ECS Clusters',
        ['Name', 'Status', 'Active Services', 'Running Tasks'],
        clusters.map((c) => [c.clusterName, c.status, c.activeServicesCount, c.runningTasksCount]),
      );
      if (clusters.length > 0 && (await promptConfirm('Inspect services in a cluster?', true))) {
        const clusterName = await promptSelect({
          message: 'Select cluster:',
          options: clusters.map((c) => ({
            value: c.clusterName ?? '',
            label: c.clusterName ?? '',
          })),
        });
        const services = await ecsMgr.listServices(clusterName);
        showTable(
          `Services in ${clusterName}`,
          ['Name', 'Status', 'Launch Type', 'Desired', 'Running', 'Task Def'],
          services.map((s) => [
            s.serviceName,
            s.status,
            s.launchType,
            s.desiredCount,
            s.runningCount,
            s.taskDefinition?.split('/').pop(),
          ]),
        );
      }
      continue;
    }

    if (action === 'debug-tasks') {
      await debugEcsTasksFlow(ctx, ecsMgr);
      continue;
    }

    if (action === 'create-cluster') {
      const name = await promptText({
        message: 'ECS Cluster name:',
        defaultValue: 'production-cluster',
      });
      const insights = await promptConfirm('Enable CloudWatch Container Insights?', true);
      const cluster = await ctx.executor.execute({
        operation: 'CreateEcsCluster',
        resourceType: 'ecs-cluster',
        resourceId: name,
        fn: () => ecsMgr.createCluster(name, insights),
      });
      showSuccess(`ECS cluster created: ${cluster.clusterArn}`);
      continue;
    }

    if (action === 'create-service') {
      await createEcsServiceFlow(ctx, ecsMgr);
      continue;
    }

    if (action === 'update-service') {
      await updateEcsServiceFlow(ctx, ecsMgr);
      continue;
    }

    if (action === 'connect-rds') {
      await connectRdsToEcsWizard(ctx);
      continue;
    }

    if (action === 'autoscaling') {
      const clusterName = await selectClusterName(ecsMgr);
      const services = await ecsMgr.listServices(clusterName);
      if (services.length === 0) {
        showInfo('No services in this cluster.');
        continue;
      }
      const serviceName = await promptSelect({
        message: 'Select ECS Service:',
        options: services.map((s) => ({ value: s.serviceName ?? '', label: s.serviceName ?? '' })),
      });
      const minCapacity = Number(
        await promptText({ message: 'Minimum task count:', defaultValue: '1' }),
      );
      const maxCapacity = Number(
        await promptText({ message: 'Maximum task count:', defaultValue: '4' }),
      );
      const cpuTarget = Number(
        await promptText({ message: 'Target CPU utilization %:', defaultValue: '70' }),
      );

      await ctx.executor.execute({
        operation: 'ConfigureEcsAutoScaling',
        resourceType: 'ecs-service',
        resourceId: serviceName,
        fn: () =>
          ecsMgr.configureAutoScaling({
            clusterName,
            serviceName,
            minCapacity,
            maxCapacity,
            cpuTargetPercent: cpuTarget,
          }),
      });
      showSuccess(
        `Auto scaling configured (${minCapacity}-${maxCapacity} tasks @ ${cpuTarget}% CPU).`,
      );
      continue;
    }

    if (action === 'delete-service') {
      const clusterName = await selectClusterName(ecsMgr);
      const services = await ecsMgr.listServices(clusterName);
      if (services.length === 0) continue;
      const serviceName = await promptSelect({
        message: 'Select ECS Service to delete:',
        options: services.map((s) => ({ value: s.serviceName ?? '', label: s.serviceName ?? '' })),
      });

      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete ECS Service',
        resourceType: 'ecs-service',
        resourceId: `${clusterName}/${serviceName}`,
        consequences: [
          `Scales desiredCount to 0 and deletes ECS service ${serviceName}.`,
          'Running containers will be stopped and deregistered from Target Groups.',
        ],
      });

      await ctx.executor.execute({
        operation: 'DeleteEcsService',
        resourceType: 'ecs-service',
        resourceId: serviceName,
        fn: () => ecsMgr.deleteService(clusterName, serviceName),
      });
      showSuccess(`ECS service ${serviceName} deleted.`);
    }
  }
}

async function selectClusterName(ecsMgr: EcsManager): Promise<string> {
  const clusters = await ecsMgr.listClusters();
  if (clusters.length === 0) {
    return promptText({ message: 'Enter ECS cluster name:' });
  }
  return promptSelect({
    message: 'Select ECS Cluster:',
    options: clusters.map((c) => ({ value: c.clusterName ?? '', label: c.clusterName ?? '' })),
  });
}

async function createEcsServiceFlow(ctx: AppContext, ecsMgr: EcsManager): Promise<void> {
  const region = ctx.session.requireActive().region;
  const vpcMgr = new VpcManager(ctx.clients.ec2());
  const subnetMgr = new SubnetManager(ctx.clients.ec2());
  const sgMgr = new SecurityGroupManager(ctx.clients.ec2());
  const tgMgr = new TargetGroupManager(ctx.clients.elbv2());
  const iamDisc = new IamDiscovery(ctx.clients.iam());
  const iamMgr = new IamManager(ctx.clients.iam());

  const clusterName = await selectClusterName(ecsMgr);
  const serviceName = await promptText({
    message: 'Service / App name:',
    defaultValue: 'app-service',
  });
  const containerName = await promptText({
    message: 'Primary container name:',
    defaultValue: serviceName,
  });
  const imageUri = await promptText({
    message: 'Container image URI (ECR URI:tag or external image):',
    placeholder: '123456789012.dkr.ecr.us-east-1.amazonaws.com/app:latest',
  });
  const containerPort = Number(
    await promptText({ message: 'Container port:', defaultValue: '3000' }),
  );

  const cpu = Number(
    await promptSelect({
      message: 'Fargate vCPU units:',
      options: Object.keys(FARGATE_CPU_MEMORY_MATRIX).map((c) => ({
        value: c,
        label: `${c} (${Number(c) / 1024} vCPU)`,
      })),
      initialValue: '512',
    }),
  );
  const memChoices = FARGATE_CPU_MEMORY_MATRIX[cpu] ?? [1024];
  const memoryMb = Number(
    await promptSelect({
      message: 'Fargate Memory (MB):',
      options: memChoices.map((m) => ({ value: String(m), label: `${m} MB` })),
      initialValue: String(memChoices[0]),
    }),
  );
  validateFargateCpuMemory(cpu, memoryMb);

  const desiredCount = Number(
    await promptText({ message: 'Desired task count:', defaultValue: '2' }),
  );
  const arch = await promptSelect<'X86_64' | 'ARM64'>({
    message: 'CPU architecture:',
    options: [
      { value: 'X86_64', label: 'X86_64' },
      { value: 'ARM64', label: 'ARM64 (AWS Graviton)' },
    ],
  });

  // Execution Role
  const roles = await iamDisc.listRoles();
  const existingExec = roles.find((r) => r.RoleName === 'ecsTaskExecutionRole');
  let executionRoleArn: string;
  if (existingExec?.Arn) {
    executionRoleArn = existingExec.Arn;
    showInfo(`Reusing existing ECS execution role: ${executionRoleArn}`);
  } else {
    const roleName = `${serviceName}-ecs-exec-role`;
    const created = await ctx.executor.execute({
      operation: 'CreateEcsExecutionRole',
      resourceType: 'iam-role',
      resourceId: roleName,
      fn: () =>
        iamMgr.createServiceRole({
          roleName,
          servicePrincipal: 'ecs-tasks.amazonaws.com',
          managedPolicyArns: [ECS_TASK_EXECUTION_MANAGED_POLICY],
        }),
    });
    executionRoleArn = created.roleArn;
  }

  const vpcId = await selectExistingVpc(vpcMgr);
  const subnets = await subnetMgr.listSubnets(vpcId);
  const privSubnets = subnets.filter((s) => s.tier === 'private');
  const chosenSubnets = (privSubnets.length >= 2 ? privSubnets : subnets).slice(0, 2);
  const assignPublicIp = chosenSubnets.every((s) => s.tier === 'public') ? 'ENABLED' : 'DISABLED';

  const sgId = await selectExistingSg(sgMgr, vpcId);

  const attachTg = await promptConfirm(
    'Attach to an ALB Target Group (must be targetType=ip)?',
    false,
  );
  let targetGroupArn: string | undefined;
  if (attachTg) {
    const tgs = await tgMgr.listTargetGroups();
    const ipTgs = tgs.filter((t) => t.TargetType === 'ip');
    if (ipTgs.length > 0) {
      targetGroupArn = await promptSelect({
        message: 'Select IP Target Group:',
        options: ipTgs.map((t) => ({
          value: t.TargetGroupArn ?? '',
          label: t.TargetGroupName ?? '',
        })),
      });
    } else {
      showWarning('No IP target groups found for Fargate.');
    }
  }

  const taskDef = await ctx.executor.execute({
    operation: 'RegisterEcsTaskDefinition',
    resourceType: 'ecs-task-definition',
    resourceId: serviceName,
    fn: () =>
      ecsMgr.registerTaskDefinition({
        family: serviceName,
        cpu,
        memoryMb,
        architecture: arch,
        executionRoleArn,
        logGroupName: `/ecs/${serviceName}`,
        logRegion: region,
        logRetentionDays: 30,
        containers: [
          {
            name: containerName,
            image: imageUri,
            portMappings: [{ containerPort }],
          },
        ],
      }),
  });

  const svc = await ctx.executor.execute({
    operation: 'CreateEcsFargateService',
    resourceType: 'ecs-service',
    resourceId: serviceName,
    fn: () =>
      ecsMgr.createFargateService({
        clusterName,
        serviceName,
        taskDefinitionArn: taskDef.taskDefinitionArn!,
        desiredCount,
        subnetIds: chosenSubnets.map((s) => s.subnetId),
        securityGroupIds: [sgId],
        assignPublicIp,
        targetGroupArn,
        primaryContainerName: containerName,
        primaryContainerPort: containerPort,
        enableCircuitBreaker: true,
      }),
  });

  showKeyValue('ECS Fargate Service Deployed', [
    ['Service ARN', svc.serviceArn],
    ['Task Definition', svc.taskDefinition],
    ['Desired / Running', `${svc.desiredCount} / ${svc.runningCount}`],
    ['Circuit Breaker', 'Enabled with automatic rollback'],
  ]);
}

async function updateEcsServiceFlow(ctx: AppContext, ecsMgr: EcsManager): Promise<void> {
  const clusterName = await selectClusterName(ecsMgr);
  const services = await ecsMgr.listServices(clusterName);
  if (services.length === 0) {
    showInfo('No services found in cluster.');
    return;
  }
  const serviceName = await promptSelect({
    message: 'Select ECS Service:',
    options: services.map((s) => ({
      value: s.serviceName ?? '',
      label: `${s.serviceName} (desired=${s.desiredCount}, running=${s.runningCount})`,
    })),
  });
  const currentSvc = services.find((s) => s.serviceName === serviceName)!;

  const updateType = await promptSelect({
    message: 'Update operation:',
    options: [
      { value: 'scale', label: 'Change Desired Task Count' },
      {
        value: 'new-image',
        label: 'Deploy New Container Image Tag (Registers New Task Def Revision)',
      },
      { value: 'rollback', label: 'Rollback to Previous Task Definition Revision' },
      { value: 'force', label: 'Force New Deployment (Rolling Restart)' },
    ],
  });

  if (updateType === 'scale') {
    const desiredCount = Number(
      await promptText({
        message: 'New desired task count:',
        defaultValue: String(currentSvc.desiredCount ?? 1),
      }),
    );
    await ctx.executor.execute({
      operation: 'ScaleEcsService',
      resourceType: 'ecs-service',
      resourceId: serviceName,
      fn: () => ecsMgr.updateService({ clusterName, serviceName, desiredCount }),
    });
    showSuccess(`Scaled ${serviceName} to ${desiredCount} tasks.`);
  } else if (updateType === 'new-image') {
    const currTd = currentSvc.taskDefinition
      ? await ecsMgr.describeTaskDefinition(currentSvc.taskDefinition)
      : null;
    if (!currTd || !currTd.containerDefinitions?.[0]) {
      showWarning('Could not inspect current task definition.');
      return;
    }
    const primary = currTd.containerDefinitions[0];
    const newImage = await promptText({
      message: `New container image URI (current: ${primary.image}):`,
      defaultValue: primary.image,
    });

    const newTd = await ctx.executor.execute({
      operation: 'RegisterUpdatedTaskDefinition',
      resourceType: 'ecs-task-definition',
      resourceId: currTd.family ?? serviceName,
      fn: () =>
        ecsMgr.registerTaskDefinition({
          family: currTd.family ?? serviceName,
          cpu: Number(currTd.cpu ?? 512),
          memoryMb: Number(currTd.memory ?? 1024),
          architecture: (currTd.runtimePlatform?.cpuArchitecture as 'X86_64' | 'ARM64') ?? 'X86_64',
          executionRoleArn: currTd.executionRoleArn!,
          taskRoleArn: currTd.taskRoleArn,
          logGroupName:
            primary.logConfiguration?.options?.['awslogs-group'] ?? `/ecs/${serviceName}`,
          logRegion:
            primary.logConfiguration?.options?.['awslogs-region'] ??
            ctx.session.requireActive().region,
          containers: currTd.containerDefinitions!.map((c, idx) => ({
            name: c.name!,
            image: idx === 0 ? newImage : c.image!,
            portMappings: (c.portMappings ?? []).map((pm) => ({
              containerPort: pm.containerPort ?? 3000,
              protocol: (pm.protocol as 'tcp' | 'udp') ?? 'tcp',
            })),
            essential: c.essential,
            environment: Object.fromEntries(
              (c.environment ?? []).map((e) => [e.name!, e.value ?? '']),
            ),
            secrets: Object.fromEntries((c.secrets ?? []).map((s) => [s.name!, s.valueFrom ?? ''])),
          })),
        }),
    });

    await ctx.executor.execute({
      operation: 'DeployEcsServiceRollingUpdate',
      resourceType: 'ecs-service',
      resourceId: serviceName,
      fn: () =>
        ecsMgr.updateService({
          clusterName,
          serviceName,
          taskDefinitionArn: newTd.taskDefinitionArn,
        }),
    });
    showSuccess(`Rolled out ${newTd.taskDefinitionArn} to ${serviceName}`);
  } else if (updateType === 'rollback') {
    const family = currentSvc.taskDefinition?.split('/').pop()?.split(':')[0];
    const revisions = await ecsMgr.listTaskDefinitions(family);
    if (revisions.length < 2) {
      showWarning('No previous task definition revision found.');
      return;
    }
    const targetTd = await promptSelect({
      message: 'Select task definition revision to rollback to:',
      options: revisions.map((r) => ({ value: r, label: r })),
    });
    await ctx.executor.execute({
      operation: 'RollbackEcsService',
      resourceType: 'ecs-service',
      resourceId: serviceName,
      fn: () => ecsMgr.updateService({ clusterName, serviceName, taskDefinitionArn: targetTd }),
    });
    showSuccess(`Rolled back ${serviceName} to ${targetTd}`);
  } else {
    await ctx.executor.execute({
      operation: 'ForceNewEcsDeployment',
      resourceType: 'ecs-service',
      resourceId: serviceName,
      fn: () => ecsMgr.updateService({ clusterName, serviceName, forceNewDeployment: true }),
    });
    showSuccess(`Rolling restart completed for ${serviceName}`);
  }
}

async function debugEcsTasksFlow(ctx: AppContext, ecsMgr: EcsManager): Promise<void> {
  const clusterName = await selectClusterName(ecsMgr);
  const services = await ecsMgr.listServices(clusterName);
  if (services.length === 0) {
    showInfo('No services in this cluster.');
    return;
  }
  const serviceName = await promptSelect({
    message: 'Select ECS Service to inspect tasks:',
    options: services.map((s) => ({ value: s.serviceName ?? '', label: s.serviceName ?? '' })),
  });

  const [running, stopped] = await Promise.all([
    ecsMgr.listServiceTasks(clusterName, serviceName, 'RUNNING'),
    ecsMgr.listServiceTasks(clusterName, serviceName, 'STOPPED'),
  ]);

  showTable(
    `Running Tasks (${serviceName})`,
    ['Task ID', 'Last Status', 'Health', 'Private IP', 'Started'],
    running.map((t) => [
      t.taskArn?.split('/').pop(),
      t.lastStatus,
      t.healthStatus,
      t.containers?.[0]?.networkInterfaces?.[0]?.privateIpv4Address ?? '-',
      t.startedAt?.toISOString().slice(0, 19) ?? '-',
    ]),
  );

  if (stopped.length > 0) {
    showTable(
      `Recently Stopped Tasks (${serviceName})`,
      ['Task ID', 'Stop Code', 'Stopped Reason', 'Exit Code'],
      stopped.map((t) => [
        t.taskArn?.split('/').pop(),
        t.stopCode ?? '-',
        t.stoppedReason ?? '-',
        t.containers?.[0]?.exitCode ?? '-',
      ]),
    );
  }

  const next = await promptSelect({
    message: 'Task action:',
    options: [
      { value: 'logs', label: `Query CloudWatch logs (/ecs/${serviceName})` },
      ...(running.length > 0
        ? [{ value: 'stop', label: 'Stop a running task (triggers ECS replacement)' }]
        : []),
      { value: 'back', label: 'Back' },
    ],
  });

  if (next === 'logs') {
    const logsMgr = new CloudWatchLogsManager(ctx.clients.cloudWatchLogs());
    const svc = services.find((s) => s.serviceName === serviceName);
    const td = svc?.taskDefinition ? await ecsMgr.describeTaskDefinition(svc.taskDefinition) : null;
    const logGroup =
      td?.containerDefinitions?.[0]?.logConfiguration?.options?.['awslogs-group'] ??
      `/ecs/${serviceName}`;
    const events = await logsMgr.queryLogs({ logGroupName: logGroup, minutesBack: 30, limit: 50 });
    for (const ev of events) {
      console.log(
        `${ev.timestamp ? new Date(ev.timestamp).toISOString().slice(11, 23) : ''} ${ev.message?.trimEnd()}`,
      );
    }
  } else if (next === 'stop' && running.length > 0) {
    const taskArn = await promptSelect({
      message: 'Select task to stop:',
      options: running.map((t) => ({
        value: t.taskArn ?? '',
        label: t.taskArn?.split('/').pop() ?? '',
      })),
    });
    if (await promptConfirm(`Stop task ${taskArn.split('/').pop()}?`, false)) {
      await ctx.executor.execute({
        operation: 'StopEcsTask',
        resourceType: 'ecs-service',
        resourceId: taskArn,
        fn: () => ecsMgr.stopTask(clusterName, taskArn),
      });
      showSuccess('Task stop requested.');
    }
  }
}
