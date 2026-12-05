import type { ManagedResourceRef } from '../config/schemas/index.js';
import { DependencyError } from '../utils/errors.js';

export type DependencyAction = 'create' | 'reuse' | 'update' | 'delete' | 'retain';

export interface DependencyNode {
  id: string;
  type: ManagedResourceRef['type'];
  label: string;
  action: DependencyAction;
  ownership: ManagedResourceRef['ownership'];
  dependsOn: string[];
  shared?: boolean;
  metadata?: Record<string, unknown>;
}

export class DependencyGraph {
  private readonly nodes = new Map<string, DependencyNode>();

  public addNode(node: DependencyNode): void {
    this.nodes.set(node.id, {
      ...node,
      dependsOn: Array.from(new Set(node.dependsOn)),
    });
  }

  public getNode(id: string): DependencyNode | undefined {
    return this.nodes.get(id);
  }

  public getAllNodes(): DependencyNode[] {
    return Array.from(this.nodes.values());
  }

  public validateDependencies(): {
    missing: Array<{ nodeId: string; missingDep: string }>;
    valid: boolean;
  } {
    const missing: Array<{ nodeId: string; missingDep: string }> = [];
    for (const node of this.nodes.values()) {
      for (const dep of node.dependsOn) {
        if (!this.nodes.has(dep)) {
          missing.push({ nodeId: node.id, missingDep: dep });
        }
      }
    }
    return { missing, valid: missing.length === 0 };
  }

  public getCreationOrder(): DependencyNode[] {
    const validation = this.validateDependencies();
    if (!validation.valid) {
      const details = validation.missing
        .map((m) => `${m.nodeId} -> missing ${m.missingDep}`)
        .join(', ');
      throw new DependencyError(
        `Missing resource dependencies detected: ${details}`,
        'Create or select the missing prerequisite resources before deployment.',
      );
    }

    const visited = new Set<string>();
    const visiting = new Set<string>();
    const ordered: DependencyNode[] = [];

    const visit = (id: string) => {
      if (visited.has(id)) return;
      if (visiting.has(id)) {
        throw new DependencyError(`Circular dependency detected involving resource '${id}'.`);
      }
      visiting.add(id);
      const node = this.nodes.get(id)!;
      for (const depId of node.dependsOn) {
        visit(depId);
      }
      visiting.delete(id);
      visited.add(id);
      ordered.push(node);
    };

    for (const id of this.nodes.keys()) {
      visit(id);
    }
    return ordered;
  }

  public getDeletionOrder(): DependencyNode[] {
    return this.getCreationOrder().reverse();
  }

  public findDependentsOf(resourceId: string): DependencyNode[] {
    return this.getAllNodes().filter((n) => n.dependsOn.includes(resourceId));
  }

  public renderAsciiPlan(): string {
    const ordered = this.getCreationOrder();
    return ordered
      .map((node, index) => {
        const badge =
          node.action === 'create'
            ? '[CREATE]'
            : node.action === 'reuse'
              ? '[REUSE] '
              : node.action === 'update'
                ? '[UPDATE]'
                : node.action === 'retain'
                  ? '[RETAIN]'
                  : '[DELETE]';
        const deps =
          node.dependsOn.length > 0 ? ` <- depends on: ${node.dependsOn.join(', ')}` : '';
        return `${String(index + 1).padStart(2, ' ')}. ${badge} ${node.type}: ${node.label} (${node.id})${deps}`;
      })
      .join('\n');
  }
}
