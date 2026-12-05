import * as p from '@clack/prompts';
import chalk from 'chalk';
import { AwsClientFactory } from '../aws/clients/client-factory.js';
import { BlueprintManager } from '../config/blueprint-manager.js';
import { ConfigManager } from '../config/config-manager.js';
import { AwsSession } from '../core/aws-session.js';
import { SafetyConfirmation } from '../core/confirmation.js';
import { ExecutionEngine } from '../core/execution-engine.js';
import { AppLogger } from '../core/logger.js';
import { runInfrastructureDeploymentMenu } from '../deployments/application-stack/blueprint-deploy-wizard.js';
import { runAlbWizard } from '../resources/alb/alb-wizard.js';
import { runCloudFrontWizard } from '../resources/cloudfront/cloudfront-wizard.js';
import { runCloudWatchLogsWizard } from '../resources/cloudwatch/logs-wizard.js';
import { runEc2Wizard } from '../resources/ec2/ec2-wizard.js';
import { runEcrWizard } from '../resources/ecr/ecr-wizard.js';
import { runEcsWizard } from '../resources/ecs/ecs-wizard.js';
import { runIamWizard } from '../resources/iam/iam-wizard.js';
import { runLambdaWizard } from '../resources/lambda/lambda-wizard.js';
import { runMessagingWizard } from '../resources/messaging/sqs-sns-wizard.js';
import { runNetworkingWizard } from '../resources/networking/networking-wizard.js';
import { runRdsWizard } from '../resources/rds/rds-wizard.js';
import { runDomainAndSslWizard } from '../resources/route53/domain-ssl-wizard.js';
import { runS3Wizard } from '../resources/s3/s3-wizard.js';
import { runSecretsAndSsmWizard } from '../resources/secrets-ssm/secrets-ssm-wizard.js';
import { runSecurityGroupWizard } from '../resources/security-groups/sg-wizard.js';
import { CancelledError } from '../utils/errors.js';
import { formatDate } from '../utils/format.js';
import { runAuthenticationWizard, selectActiveRegionWizard } from './auth-wizard.js';
import { runDeleteInfrastructureWizard } from './delete-wizard.js';
import { runDiscoveryAndImportWizard } from './discovery-wizard.js';
import {
  printBanner,
  showError,
  showInfo,
  showKeyValue,
  showSuccess,
  showTable,
} from './display.js';
import { showMainMenu } from './menu.js';
import { runLiveOverviewWizard } from './overview-wizard.js';
import { promptConfirm, promptSelect, promptText } from './prompts.js';
import { runUpdateInfrastructureWizard } from './update-wizard.js';

export interface AppContext {
  configManager: ConfigManager;
  blueprintManager: BlueprintManager;
  session: AwsSession;
  logger: AppLogger;
  executor: ExecutionEngine;
  safety: SafetyConfirmation;
  clients: AwsClientFactory;
}

export class AwsInfrastructureManagerApp {
  public readonly ctx: AppContext;
  private readonly initialProfile?: string;
  private readonly initialRegion?: string;

  constructor(
    configRootDir?: string,
    startupOptions?: { initialProfile?: string; initialRegion?: string },
  ) {
    const configManager = new ConfigManager(configRootDir);
    configManager.ensureInitialized();
    const settings = configManager.loadSettings();
    const session = new AwsSession();
    this.initialProfile = startupOptions?.initialProfile;
    this.initialRegion = startupOptions?.initialRegion;
    session.regionManager.setRegion(this.initialRegion ?? settings.defaultRegion);
    const logger = new AppLogger(configManager, settings.logLevel);
    const executor = new ExecutionEngine(session, logger);
    const safety = new SafetyConfirmation(session);
    const clients = new AwsClientFactory(session);
    const blueprintManager = new BlueprintManager(configManager);

    this.ctx = {
      configManager,
      blueprintManager,
      session,
      logger,
      executor,
      safety,
      clients,
    };
  }

  public async run(): Promise<void> {
    p.intro(chalk.bold.cyan('AWS Infrastructure Manager CLI'));
    printBanner(null);

    try {
      await this.tryQuickAutoAuthOrWizard();

      while (true) {
        printBanner(this.ctx.session.getState());
        const action = await showMainMenu();

        if (action === 'exit') {
          p.outro(chalk.green('Session closed safely. No credentials persisted.'));
          return;
        }

        try {
          await this.handleMainAction(action);
        } catch (error) {
          if (error instanceof CancelledError) {
            showInfo(error.message);
          } else {
            showError(error);
          }
        }
      }
    } catch (error) {
      if (error instanceof CancelledError) {
        p.outro(chalk.yellow('Cancelled.'));
        return;
      }
      showError(error);
      process.exitCode = 1;
    }
  }

  private async tryQuickAutoAuthOrWizard(): Promise<void> {
    const settings = this.ctx.configManager.loadSettings();
    const targetProfile = this.initialProfile ?? settings.defaultProfile;
    const targetRegion = this.initialRegion ?? settings.defaultRegion;
    const hasEnvOrProfile = Boolean(
      process.env['AWS_PROFILE'] ||
        (process.env['AWS_ACCESS_KEY_ID'] && process.env['AWS_SECRET_ACCESS_KEY']) ||
        targetProfile,
    );

    if (hasEnvOrProfile) {
      try {
        const resolution = targetProfile
          ? await this.ctx.session.credentialsManager.createProfileProvider(
              targetProfile,
              targetRegion,
            )
          : this.ctx.session.credentialsManager.createDefaultProvider(targetRegion);
        const state = await this.ctx.session.activate(resolution, {
          region: this.initialRegion ?? resolution.inferredRegion ?? settings.defaultRegion,
        });
        showSuccess(`Authenticated automatically as ${state.arn} (Account ${state.accountId})`);
        return;
      } catch {
        showInfo(
          'Default credentials did not resolve automatically; launching authentication wizard.',
        );
      }
    }

    await runAuthenticationWizard(this.ctx.session, this.ctx.configManager);
  }

  private async handleMainAction(action: Awaited<ReturnType<typeof showMainMenu>>): Promise<void> {
    switch (action) {
      case 'live-overview':
        await runLiveOverviewWizard(this.ctx);
        break;
      case 'deploy-infrastructure':
        await runInfrastructureDeploymentMenu(this.ctx);
        break;
      case 'manage-individual':
        await this.handleManageIndividualResources();
        break;
      case 'discover-infrastructure':
        await runDiscoveryAndImportWizard(this.ctx);
        break;
      case 'update-infrastructure':
        await runUpdateInfrastructureWizard(this.ctx);
        break;
      case 'delete-infrastructure':
        await runDeleteInfrastructureWizard(this.ctx);
        break;
      case 'manage-networking':
        await runNetworkingWizard(this.ctx);
        break;
      case 'manage-iam':
        await runIamWizard(this.ctx);
        break;
      case 'manage-domains-ssl':
        await runDomainAndSslWizard(this.ctx);
        break;
      case 'operation-history':
        await this.handleOperationHistory();
        break;
      case 'manage-configurations':
        await this.handleManageConfigurations();
        break;
      case 'settings':
        await this.handleSettings();
        break;
      default:
        showInfo(`Module '${action}' is initializing in upcoming phases.`);
        break;
    }
  }

  private async handleManageIndividualResources(): Promise<void> {
    const resource = await promptSelect({
      message: 'Select AWS service to manage:',
      options: [
        { value: 's3', label: 'Amazon S3 (Buckets, Encryption, Policies, Lifecycle)' },
        { value: 'ec2', label: 'Amazon EC2 (Instances, AMIs, EBS, Lifecycle)' },
        { value: 'rds', label: 'Amazon RDS (PostgreSQL, MySQL, Aurora, Secrets)' },
        {
          value: 'ecs',
          label: 'Amazon ECS (Fargate Clusters, Task Defs, Services, Task Debugger)',
        },
        { value: 'ecr', label: 'Amazon ECR (Container Repositories & Images)' },
        { value: 'lambda', label: 'AWS Lambda (Functions, Env, Test Invoke, Logs, URLs)' },
        { value: 'alb', label: 'Application Load Balancers & Target Groups' },
        { value: 'cloudfront', label: 'Amazon CloudFront (CDN & Cache Invalidations)' },
        { value: 'domains-ssl', label: 'Route 53 & ACM SSL Certificates' },
        { value: 'messaging', label: 'Amazon SQS & SNS (Queues, DLQs, Topics, Subscriptions)' },
        { value: 'cloudwatch-logs', label: 'CloudWatch Logs (Search, Live Tail, Retention)' },
        { value: 'secrets-ssm', label: 'Secrets Manager & SSM Parameter Store' },
        { value: 'security-groups', label: 'Security Groups (Presets & Rules)' },
        { value: 'networking', label: 'VPC, Subnets, IGW & NAT Gateways' },
        { value: 'iam', label: 'IAM Roles & Policies' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (resource === 's3') {
      await runS3Wizard(this.ctx);
    } else if (resource === 'ec2') {
      await runEc2Wizard(this.ctx);
    } else if (resource === 'rds') {
      await runRdsWizard(this.ctx);
    } else if (resource === 'ecs') {
      await runEcsWizard(this.ctx);
    } else if (resource === 'ecr') {
      await runEcrWizard(this.ctx);
    } else if (resource === 'lambda') {
      await runLambdaWizard(this.ctx);
    } else if (resource === 'alb') {
      await runAlbWizard(this.ctx);
    } else if (resource === 'cloudfront') {
      await runCloudFrontWizard(this.ctx);
    } else if (resource === 'domains-ssl') {
      await runDomainAndSslWizard(this.ctx);
    } else if (resource === 'messaging') {
      await runMessagingWizard(this.ctx);
    } else if (resource === 'cloudwatch-logs') {
      await runCloudWatchLogsWizard(this.ctx);
    } else if (resource === 'secrets-ssm') {
      await runSecretsAndSsmWizard(this.ctx);
    } else if (resource === 'security-groups') {
      await runSecurityGroupWizard(this.ctx);
    } else if (resource === 'networking') {
      await runNetworkingWizard(this.ctx);
    } else if (resource === 'iam') {
      await runIamWizard(this.ctx);
    }
  }

  private async handleOperationHistory(): Promise<void> {
    const op = await promptSelect({
      message: 'Operation History:',
      options: [
        { value: 'recent', label: 'View recent operations' },
        { value: 'filter-resource', label: 'Filter by resource type' },
        { value: 'filter-date', label: 'Filter by date (YYYY-MM-DD)' },
        { value: 'export', label: 'Export history to YAML' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (op === 'back') return;

    if (op === 'recent') {
      const records = this.ctx.configManager.listOperationHistory({ limit: 25 });
      showTable(
        'Recent Operations (Local Audit Log)',
        ['Time', 'Account', 'Region', 'Type', 'Resource ID', 'Operation', 'Status'],
        records.map((r) => [
          formatDate(r.timestamp),
          r.accountId,
          r.region,
          r.resourceType,
          r.resourceId,
          r.operation,
          r.status,
        ]),
      );
      return;
    }

    if (op === 'filter-resource') {
      const resourceType = await promptText({
        message: 'Resource type filter (e.g. s3, ec2, rds, ecs-service, cloudformation-stack):',
      });
      const records = this.ctx.configManager.listOperationHistory({ resourceType, limit: 50 });
      showTable(
        `Operations for ${resourceType}`,
        ['Time', 'Region', 'Resource ID', 'Operation', 'Status', 'Error'],
        records.map((r) => [
          formatDate(r.timestamp),
          r.region,
          r.resourceId,
          r.operation,
          r.status,
          r.errorDetails,
        ]),
      );
      return;
    }

    if (op === 'filter-date') {
      const datePrefix = await promptText({
        message: 'Date prefix (YYYY-MM-DD):',
        defaultValue: new Date().toISOString().slice(0, 10),
      });
      const records = this.ctx.configManager.listOperationHistory({ datePrefix, limit: 50 });
      showTable(
        `Operations on ${datePrefix}`,
        ['Time', 'Type', 'Resource ID', 'Operation', 'Status', 'Error'],
        records.map((r) => [
          formatDate(r.timestamp),
          r.resourceType,
          r.resourceId,
          r.operation,
          r.status,
          r.errorDetails,
        ]),
      );
      return;
    }

    if (op === 'export') {
      const outPath = await promptText({
        message: 'Export file path (YAML):',
        defaultValue: './aws-infra-history-export.yaml',
      });
      const records = this.ctx.configManager.listOperationHistory();
      this.ctx.configManager.writeYamlSafe(outPath, {
        exportedAt: new Date().toISOString(),
        records,
      });
      showSuccess(`Exported ${records.length} operation records to ${outPath}`);
    }
  }

  private async handleManageConfigurations(): Promise<void> {
    const choice = await promptSelect({
      message: 'Manage Configurations & Blueprints:',
      options: [
        { value: 'list-deployments', label: 'List local deployment manifests' },
        { value: 'list-blueprints', label: 'List saved blueprints' },
        { value: 'list-shared', label: 'View registered shared resources' },
        { value: 'export-bundle', label: 'Export configuration bundle' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (choice === 'back') return;

    if (choice === 'list-deployments') {
      const manifests = this.ctx.configManager.listDeployments();
      showTable(
        'Local Deployment Manifests',
        ['App', 'Env', 'Region', 'Account', 'Orchestration', 'Status', 'Updated'],
        manifests.map((m) => [
          m.applicationName,
          m.environment,
          m.region,
          m.accountId,
          m.orchestrationMode,
          m.status,
          formatDate(m.updatedAt),
        ]),
      );
    } else if (choice === 'list-blueprints') {
      const names = this.ctx.blueprintManager.listBlueprints('applications');
      showTable(
        'Application Blueprints',
        ['Name'],
        names.map((n) => [n]),
      );
    } else if (choice === 'list-shared') {
      const shared = this.ctx.configManager.listSharedResources();
      showTable(
        'Shared Infrastructure Resources',
        ['Type', 'Resource ID', 'Name', 'Region', 'Dependents'],
        shared.map((s) => [
          s.type,
          s.resourceId,
          s.name,
          s.region,
          s.dependents.join(', ') || 'none',
        ]),
      );
    } else if (choice === 'export-bundle') {
      const outPath = await promptText({
        message: 'Destination file path:',
        defaultValue: './aws-infra-config-bundle.yaml',
      });
      this.ctx.configManager.exportConfigurationBundle(outPath);
      showSuccess(`Configuration bundle exported (secrets redacted) to ${outPath}`);
    }
  }

  private async handleSettings(): Promise<void> {
    const settings = this.ctx.configManager.loadSettings();
    const state = this.ctx.session.requireActive();

    showKeyValue('Current Session & Settings', [
      ['Account ID', state.accountId],
      ['Profile', state.profileName ?? 'default-chain'],
      ['Region', state.region],
      ['Default Environment', settings.defaultEnvironment],
      ['Cost Estimates', settings.showCostEstimates],
      ['Prefer CloudFormation', settings.preferCloudFormationForStacks],
      ['Config Directory', this.ctx.configManager.rootDir],
    ]);

    const choice = await promptSelect({
      message: 'Settings action:',
      options: [
        { value: 'region', label: 'Switch active AWS region' },
        { value: 'auth', label: 'Switch AWS profile / re-authenticate' },
        {
          value: 'toggle-cost',
          label: `Toggle cost estimates (currently: ${settings.showCostEstimates})`,
        },
        { value: 'back', label: 'Back' },
      ],
    });

    if (choice === 'region') {
      await selectActiveRegionWizard(this.ctx.session, this.ctx.configManager);
    } else if (choice === 'auth') {
      const confirmSwitch = await promptConfirm(
        'Switching authentication may change the active AWS account. Continue?',
        false,
      );
      if (confirmSwitch) {
        await runAuthenticationWizard(this.ctx.session, this.ctx.configManager, {
          allowAccountSwitch: true,
        });
      }
    } else if (choice === 'toggle-cost') {
      this.ctx.configManager.saveSettings({
        ...settings,
        showCostEstimates: !settings.showCostEstimates,
      });
      showSuccess(`Cost estimates ${!settings.showCostEstimates ? 'enabled' : 'disabled'}.`);
    }
  }
}
