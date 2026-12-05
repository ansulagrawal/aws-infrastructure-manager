import {
  type CloudWatchLogsClient,
  DeleteLogGroupCommand,
  DescribeLogGroupsCommand,
  DescribeLogStreamsCommand,
  type FilteredLogEvent,
  FilterLogEventsCommand,
  type LogGroup,
  type LogStream,
  PutRetentionPolicyCommand,
} from '@aws-sdk/client-cloudwatch-logs';
import { classifyAwsError } from '../../utils/errors.js';

export class CloudWatchLogsManager {
  constructor(private readonly logs: CloudWatchLogsClient) {}

  public async listLogGroups(prefix?: string): Promise<LogGroup[]> {
    try {
      const groups: LogGroup[] = [];
      let nextToken: string | undefined;
      do {
        const res = await this.logs.send(
          new DescribeLogGroupsCommand({
            logGroupNamePrefix: prefix || undefined,
            nextToken,
          }),
        );
        groups.push(...(res.logGroups ?? []));
        nextToken = res.nextToken;
      } while (nextToken && groups.length < 200);
      return groups;
    } catch (error) {
      throw classifyAwsError(error, 'List CloudWatch Log Groups');
    }
  }

  public async listLogStreams(logGroupName: string, limit = 15): Promise<LogStream[]> {
    try {
      const res = await this.logs.send(
        new DescribeLogStreamsCommand({
          logGroupName,
          orderBy: 'LastEventTime',
          descending: true,
          limit,
        }),
      );
      return res.logStreams ?? [];
    } catch (error) {
      throw classifyAwsError(error, `List log streams for ${logGroupName}`);
    }
  }

  public async queryLogs(options: {
    logGroupName: string;
    minutesBack?: number;
    filterPattern?: string;
    limit?: number;
  }): Promise<FilteredLogEvent[]> {
    try {
      const startTime = Date.now() - (options.minutesBack ?? 60) * 60 * 1000;
      const res = await this.logs.send(
        new FilterLogEventsCommand({
          logGroupName: options.logGroupName,
          startTime,
          filterPattern: options.filterPattern || undefined,
          limit: options.limit ?? 100,
        }),
      );
      return res.events ?? [];
    } catch (error) {
      throw classifyAwsError(error, `Query logs in ${options.logGroupName}`);
    }
  }

  public async setRetention(logGroupName: string, retentionInDays: number): Promise<void> {
    try {
      await this.logs.send(
        new PutRetentionPolicyCommand({
          logGroupName,
          retentionInDays,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Set retention on ${logGroupName}`);
    }
  }

  public async deleteLogGroup(logGroupName: string): Promise<void> {
    try {
      await this.logs.send(new DeleteLogGroupCommand({ logGroupName }));
    } catch (error) {
      throw classifyAwsError(error, `Delete log group ${logGroupName}`);
    }
  }
}
