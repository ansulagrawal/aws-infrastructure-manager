import { describe, expect, it, vi } from 'vitest';
import { Ec2Manager } from '../../src/resources/ec2/ec2-manager.js';

describe('Phase 4 EC2 Management', () => {
  it('validates AMI and instance type architecture compatibility', () => {
    const ec2Mgr = new Ec2Manager({} as never);
    expect(() =>
      ec2Mgr.validateAmiAndInstanceCompatibility('arm64', {
        InstanceType: 't3.micro',
        ProcessorInfo: { SupportedArchitectures: ['x86_64'] },
      }),
    ).toThrow(/incompatible/);

    expect(() =>
      ec2Mgr.validateAmiAndInstanceCompatibility('arm64', {
        InstanceType: 't4g.micro',
        ProcessorInfo: { SupportedArchitectures: ['arm64'] },
      }),
    ).not.toThrow();
  });

  it('changes instance type in-place by stopping, modifying, and restarting without terminating', async () => {
    let currentState = 'running';
    const commands: string[] = [];

    const mockEc2 = {
      send: vi.fn(async (cmd: { constructor: { name: string } }) => {
        const name = cmd.constructor.name;
        commands.push(name);
        if (name === 'DescribeInstancesCommand') {
          return {
            Reservations: [
              {
                Instances: [
                  {
                    InstanceId: 'i-0abc123',
                    InstanceType: 't3.micro',
                    State: { Name: currentState },
                    BlockDeviceMappings: [],
                  },
                ],
              },
            ],
          };
        }
        if (name === 'StopInstancesCommand') {
          currentState = 'stopped';
          return {};
        }
        if (name === 'StartInstancesCommand') {
          currentState = 'running';
          return {};
        }
        return {};
      }),
    };

    const ec2Mgr = new Ec2Manager(mockEc2 as never);
    const res = await ec2Mgr.changeInstanceTypeInPlace({
      instanceId: 'i-0abc123',
      newInstanceType: 't3.small',
      restartAfterChange: true,
    });

    expect(res.wasRunning).toBe(true);
    expect(commands).toContain('StopInstancesCommand');
    expect(commands).toContain('ModifyInstanceAttributeCommand');
    expect(commands).toContain('StartInstancesCommand');
    expect(commands).not.toContain('TerminateInstancesCommand');
  });
});
