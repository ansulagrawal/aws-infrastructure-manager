import * as p from '@clack/prompts';
import ora from 'ora';
import type { AppContext } from '../../cli/app.js';
import { showInfo, showSuccess, showTable, showWarning } from '../../cli/display.js';
import { promptConfirm, promptSelect, promptText } from '../../cli/prompts.js';
import { resolveOrgDefaults } from '../../config/org-defaults.js';
import { formatBytes, formatDate } from '../../utils/format.js';
import { EcrManager } from './ecr-manager.js';

export async function runEcrWizard(ctx: AppContext): Promise<void> {
  const ecrMgr = new EcrManager(ctx.clients.ecr());

  while (true) {
    const action = await promptSelect({
      message: 'Amazon ECR Management:',
      options: [
        { value: 'list', label: 'Discover & List ECR Repositories' },
        { value: 'images', label: 'List Images & Tags in Repository' },
        { value: 'create', label: 'Create ECR Repository' },
        { value: 'docker-helper', label: 'Docker Login & Push Instructions (Optional)' },
        { value: 'delete', label: 'Delete ECR Repository (DESTRUCTIVE)' },
        { value: 'back', label: 'Back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'list') {
      const spinner = ora('Listing ECR repositories...').start();
      const repos = await ecrMgr.listRepositories();
      spinner.stop();
      showTable(
        'ECR Repositories',
        ['Name', 'URI', 'Mutability', 'Scan On Push', 'Encryption'],
        repos.map((r) => [
          r.repositoryName,
          r.repositoryUri,
          r.imageTagMutability,
          r.imageScanningConfiguration?.scanOnPush ? 'Yes' : 'No',
          r.encryptionConfiguration?.encryptionType,
        ]),
      );
      continue;
    }

    if (action === 'images') {
      const repoName = await selectExistingRepo(ecrMgr);
      const imgs = await ecrMgr.listImages(repoName);
      showTable(
        `Images in ${repoName}`,
        ['Tags', 'Digest', 'Size', 'Pushed At'],
        imgs.map((img) => [
          (img.imageTags ?? ['<untagged>']).join(', '),
          img.imageDigest?.slice(0, 19),
          formatBytes(img.imageSizeInBytes ?? 0),
          formatDate(img.imagePushedAt),
        ]),
      );
      continue;
    }

    if (action === 'create') {
      const org = resolveOrgDefaults(ctx.configManager.loadSettings().organization);
      const repositoryName = await promptText({
        message: `Repository name (e.g. ${org.companySlug}-api):`,
      });
      const scanOnPush = await promptConfirm('Enable image vulnerability scanning on push?', true);
      const imageTagMutability = await promptSelect<'MUTABLE' | 'IMMUTABLE'>({
        message: 'Image tag mutability:',
        options: [
          { value: 'IMMUTABLE', label: 'IMMUTABLE (Recommended for production)' },
          { value: 'MUTABLE', label: 'MUTABLE (Allows overwriting :latest)' },
        ],
      });
      const encryptionType = await promptSelect<'AES256' | 'KMS'>({
        message: 'Repository encryption:',
        options: [
          { value: 'AES256', label: 'AES256 (AWS-managed)' },
          { value: 'KMS', label: 'KMS (Customer-managed key)' },
        ],
      });
      const keepLast = Number(
        await promptText({
          message: 'Lifecycle policy: keep how many recent images? (0 to skip):',
          defaultValue: '20',
        }),
      );

      const repo = await ctx.executor.execute({
        operation: 'CreateEcrRepository',
        resourceType: 'ecr',
        resourceId: repositoryName,
        fn: () =>
          ecrMgr.createRepository({
            repositoryName,
            scanOnPush,
            imageTagMutability,
            encryptionType,
            keepLastTaggedCount: keepLast > 0 ? keepLast : undefined,
          }),
      });
      showSuccess(`Created ECR repository: ${repo.repositoryUri}`);
      continue;
    }

    if (action === 'docker-helper') {
      const dockerPresent = await ecrMgr.isDockerInstalled();
      if (!dockerPresent) {
        showWarning(
          'Docker CLI is not installed or not in PATH. Docker is NOT required for managing AWS infrastructure, only if building local container images.',
        );
        continue;
      }
      const repoName = await selectExistingRepo(ecrMgr);
      const repo = await ecrMgr.getRepository(repoName);
      if (!repo?.repositoryUri) continue;
      const auth = await ecrMgr.getRegistryLoginInstructions(repo.repositoryUri);
      p.note(
        [
          `Registry: ${auth.registryHost}`,
          `Username: ${auth.username} (temporary auth token expires ${formatDate(auth.expiresAt)})`,
          '',
          `# Build and push (run locally in your app directory):`,
          `docker build -t ${repo.repositoryUri}:latest .`,
          `docker push ${repo.repositoryUri}:latest`,
        ].join('\n'),
        'Docker Push Guide (Token Not Logged)',
      );
      showInfo('Use `docker login` with your ECR credentials if pushing from a local terminal.');
      continue;
    }

    if (action === 'delete') {
      const repoName = await selectExistingRepo(ecrMgr);
      await ctx.safety.confirmDestructive({
        actionLabel: 'Delete ECR Repository',
        resourceType: 'ecr',
        resourceId: repoName,
        consequences: [
          `Deletes ECR repository ${repoName} and all container images inside it!`,
          'Any ECS services referencing images in this repository will fail to scale/restart.',
        ],
      });
      const force = await promptConfirm('Force delete even if repository contains images?', false);
      await ctx.executor.execute({
        operation: 'DeleteEcrRepository',
        resourceType: 'ecr',
        resourceId: repoName,
        fn: () => ecrMgr.deleteRepository(repoName, force),
      });
      showSuccess(`Deleted ECR repository ${repoName}`);
    }
  }
}

async function selectExistingRepo(ecrMgr: EcrManager): Promise<string> {
  const repos = await ecrMgr.listRepositories();
  if (repos.length === 0) {
    return promptText({ message: 'Enter ECR repository name:' });
  }
  return promptSelect({
    message: 'Select ECR Repository:',
    options: repos.map((r) => ({
      value: r.repositoryName ?? '',
      label: r.repositoryName ?? '',
      hint: r.repositoryUri,
    })),
  });
}
