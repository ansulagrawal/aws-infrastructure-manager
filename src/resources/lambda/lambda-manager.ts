import {
  CreateFunctionUrlConfigCommand,
  DeleteFunctionCommand,
  type FunctionConfiguration,
  GetFunctionConfigurationCommand,
  GetFunctionUrlConfigCommand,
  InvokeCommand,
  type LambdaClient,
  ListFunctionsCommand,
  UpdateFunctionConfigurationCommand,
} from '@aws-sdk/client-lambda';
import { classifyAwsError } from '../../utils/errors.js';

export class LambdaManager {
  constructor(private readonly lambda: LambdaClient) {}

  public async listFunctions(): Promise<FunctionConfiguration[]> {
    try {
      const fns: FunctionConfiguration[] = [];
      let marker: string | undefined;
      do {
        const res = await this.lambda.send(new ListFunctionsCommand({ Marker: marker }));
        fns.push(...(res.Functions ?? []));
        marker = res.NextMarker;
      } while (marker);
      return fns;
    } catch (error) {
      throw classifyAwsError(error, 'List Lambda functions');
    }
  }

  public async inspectFunction(functionName: string): Promise<{
    config: FunctionConfiguration;
    functionUrl?: string;
  }> {
    try {
      const config = await this.lambda.send(
        new GetFunctionConfigurationCommand({ FunctionName: functionName }),
      );
      let functionUrl: string | undefined;
      try {
        const urlRes = await this.lambda.send(
          new GetFunctionUrlConfigCommand({ FunctionName: functionName }),
        );
        functionUrl = urlRes.FunctionUrl;
      } catch {
        functionUrl = undefined;
      }
      return { config, functionUrl };
    } catch (error) {
      throw classifyAwsError(error, `Inspect Lambda function ${functionName}`);
    }
  }

  public async updateConfiguration(options: {
    functionName: string;
    memorySize?: number;
    timeoutSeconds?: number;
    environmentVariables?: Record<string, string>;
    mergeEnvironment?: boolean;
  }): Promise<FunctionConfiguration> {
    try {
      let nextEnv = options.environmentVariables;
      if (options.environmentVariables && (options.mergeEnvironment ?? true)) {
        const current = await this.lambda.send(
          new GetFunctionConfigurationCommand({ FunctionName: options.functionName }),
        );
        nextEnv = {
          ...(current.Environment?.Variables ?? {}),
          ...options.environmentVariables,
        };
      }

      return await this.lambda.send(
        new UpdateFunctionConfigurationCommand({
          FunctionName: options.functionName,
          MemorySize: options.memorySize,
          Timeout: options.timeoutSeconds,
          Environment: nextEnv ? { Variables: nextEnv } : undefined,
        }),
      );
    } catch (error) {
      throw classifyAwsError(error, `Update Lambda function ${options.functionName}`);
    }
  }

  public async invokeTest(
    functionName: string,
    payloadJson: string,
  ): Promise<{
    statusCode: number;
    functionError?: string;
    payload: string;
    logTail?: string;
  }> {
    try {
      const res = await this.lambda.send(
        new InvokeCommand({
          FunctionName: functionName,
          InvocationType: 'RequestResponse',
          LogType: 'Tail',
          Payload: Buffer.from(payloadJson || '{}', 'utf8'),
        }),
      );
      const payload = res.Payload ? Buffer.from(res.Payload).toString('utf8') : '';
      const logTail = res.LogResult
        ? Buffer.from(res.LogResult, 'base64').toString('utf8')
        : undefined;
      return {
        statusCode: res.StatusCode ?? 200,
        functionError: res.FunctionError,
        payload,
        logTail,
      };
    } catch (error) {
      throw classifyAwsError(error, `Invoke Lambda function ${functionName}`);
    }
  }

  public async createFunctionUrl(
    functionName: string,
    authType: 'AWS_IAM' | 'NONE' = 'AWS_IAM',
  ): Promise<string> {
    try {
      const res = await this.lambda.send(
        new CreateFunctionUrlConfigCommand({
          FunctionName: functionName,
          AuthType: authType,
        }),
      );
      return res.FunctionUrl ?? '';
    } catch (error) {
      throw classifyAwsError(error, `Create Function URL for ${functionName}`);
    }
  }

  public async deleteFunction(functionName: string): Promise<void> {
    try {
      await this.lambda.send(new DeleteFunctionCommand({ FunctionName: functionName }));
    } catch (error) {
      throw classifyAwsError(error, `Delete Lambda function ${functionName}`);
    }
  }
}
