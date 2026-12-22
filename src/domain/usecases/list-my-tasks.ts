import type { TeamId } from "../ids";
import type {
  TaskTracker,
  TrackerSettings,
  TrackerSettingsRepo,
  TrackerTaskPage,
  TrackerWorkspace,
} from "../ports";

export interface TeamWorkspaceDeps {
  taskTracker: TaskTracker;
  trackerSettingsRepo: TrackerSettingsRepo;
}

export type TeamWorkspaceResult =
  | { kind: "ok"; workspaceId: string; settings: TrackerSettings | null }
  | { kind: "choose-workspace"; workspaces: TrackerWorkspace[] }
  | { kind: "workspace-unavailable" }
  | { kind: "no-workspace" };

// The team's stored workspace, or the only one the caller can see. With several
// and none stored, an admin has to choose.
export async function resolveTeamWorkspace(
  input: { teamId: TeamId; telegramUserId: number },
  deps: TeamWorkspaceDeps,
): Promise<TeamWorkspaceResult> {
  const settings = await deps.trackerSettingsRepo.get(input.teamId);
  const workspaces = await deps.taskTracker.listWorkspaces(input.telegramUserId);
  if (settings) {
    return workspaces.some((w) => w.id === settings.workspaceId)
      ? { kind: "ok", workspaceId: settings.workspaceId, settings }
      : { kind: "workspace-unavailable" };
  }
  const [only, ...others] = workspaces;
  if (!only) return { kind: "no-workspace" };
  if (others.length > 0) return { kind: "choose-workspace", workspaces };
  return { kind: "ok", workspaceId: only.id, settings: null };
}

export type MyTasksResult =
  | ({ kind: "tasks" } & TrackerTaskPage)
  | Exclude<TeamWorkspaceResult, { kind: "ok" }>;

// Open tasks assigned to the caller, read with the caller's own account.
export async function listMyTasks(
  input: { teamId: TeamId; telegramUserId: number },
  deps: TeamWorkspaceDeps,
): Promise<MyTasksResult> {
  const workspace = await resolveTeamWorkspace(input, deps);
  if (workspace.kind !== "ok") return workspace;
  const user = await deps.taskTracker.currentUser(input.telegramUserId);
  const page = await deps.taskTracker.listOpenTasks(input.telegramUserId, {
    workspaceId: workspace.workspaceId,
    assigneeId: user.id,
  });
  return { kind: "tasks", ...page };
}
