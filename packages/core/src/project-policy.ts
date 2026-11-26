export interface ProjectPolicy {
  version: 1;
  deniedTools: string[];
  modelConnections: string[] | null;
  externalTools: boolean;
  workspaceWritesOnly: boolean;
  runTokenLimit: number | null;
}

export const DEFAULT_PROJECT_POLICY: ProjectPolicy = {
  version: 1, deniedTools: [], modelConnections: null,
  externalTools: true, workspaceWritesOnly: false, runTokenLimit: null,
};
