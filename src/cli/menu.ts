import { promptSelect } from './prompts.js';

export type MainMenuAction =
  | 'live-overview'
  | 'deploy-infrastructure'
  | 'manage-individual'
  | 'discover-infrastructure'
  | 'update-infrastructure'
  | 'delete-infrastructure'
  | 'manage-networking'
  | 'manage-iam'
  | 'manage-domains-ssl'
  | 'manage-configurations'
  | 'operation-history'
  | 'settings'
  | 'exit';

export async function showMainMenu(): Promise<MainMenuAction> {
  return promptSelect<MainMenuAction>({
    message: 'What would you like to do?',
    options: [
      {
        value: 'live-overview',
        label: 'View Running Infrastructure Dashboard',
        hint: 'Live EC2, ECS Fargate, RDS, ALB/Target Health, Stacks & optional localhost Web UI',
      },
      {
        value: 'deploy-infrastructure',
        label: 'Infrastructure Deployment',
        hint: 'Complete containerized app, EC2 app, database stack, or blueprint',
      },
      {
        value: 'manage-individual',
        label: 'Manage Individual Resources',
        hint: 'S3, EC2, RDS, ECS, ECR, ALB, Target Groups, Security Groups, Route53, ACM, IAM',
      },
      {
        value: 'discover-infrastructure',
        label: 'Discover Existing Infrastructure',
        hint: 'Inspect, map relationships, and import existing AWS resources',
      },
      {
        value: 'update-infrastructure',
        label: 'Update Infrastructure',
        hint: 'Diff current vs desired, generate change plan / change set, execute safely',
      },
      {
        value: 'delete-infrastructure',
        label: 'Delete Infrastructure',
        hint: 'Dependency-safe resource & stack deletion with retention options',
      },
      {
        value: 'manage-networking',
        label: 'Manage Networking',
        hint: 'VPC, Subnets, IGW, NAT Gateway, Route Tables, Security Groups',
      },
      {
        value: 'manage-iam',
        label: 'Manage IAM & Permissions',
        hint: 'Discover roles/users/groups, generate & merge least-privilege policies',
      },
      {
        value: 'manage-domains-ssl',
        label: 'Manage Domains & SSL',
        hint: 'Route 53 hosted zones, DNS records, ACM SSL certificates',
      },
      {
        value: 'manage-configurations',
        label: 'Manage Configurations',
        hint: 'Blueprints, deployment manifests, shared resources, import/export',
      },
      {
        value: 'operation-history',
        label: 'Operation History',
        hint: 'Audit local operations, filter by resource/date, export history',
      },
      {
        value: 'settings',
        label: 'Settings',
        hint: 'Switch region, re-authenticate profile/account, defaults',
      },
      {
        value: 'exit',
        label: 'Exit',
      },
    ],
  });
}
