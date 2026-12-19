import {
  hiddenPullRequestList,
  hiddenPullRequestUrls,
  isPullRequestHidden,
  PULL_REQUEST_FEED_RULES,
  pullRequestFeedRule,
  pullRequestProjectHidesRepository,
  pullRequestRepositoryHidden,
  withHiddenPullRequest,
  withoutHiddenPullRequest,
} from "@t3tools/client-runtime/pull-request-feed";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts/ipc";
import type { PullRequestFeedRule } from "@t3tools/contracts/pullRequest";
import { useAtomValue } from "@effect/atom-react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { readLocalApi } from "~/localApi";
import { useProjects } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { readEnvironmentScope } from "~/state/session";

import {
  applyPendingScopedWrites,
  isConnectedWithConfig,
  pendingScopedWritesAtom,
  planEnvironmentSettingsPatch,
  planProjectOverridePatch,
} from "../settings/scopedSettings";
import { useRunScopedPlan } from "../settings/useScopedSettings";
import { runPullRequestLinkAction } from "./pullRequestLinkContextMenu";
import type { EnvironmentPullRequestEntry } from "@t3tools/client-runtime/pull-request-list-merge";
import type { PullRequestRowMenu } from "./PullRequestRow";

type FeedMenuAction =
  | "copy-link"
  | "open-external"
  | "hide"
  | "unhide"
  | `rule:${PullRequestFeedRule}`;

/** Per-project feed rules and hidden pull requests, read from every environment's settings. */
export function usePullRequestFeed() {
  const { environments: known } = useEnvironments();
  const pendingWrites = useAtomValue(pendingScopedWritesAtom);
  const environments = applyPendingScopedWrites(known, pendingWrites);
  const runPlan = useRunScopedPlan();
  const settingsOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.settings;
  const allSettings = environments.map((environment) => environment.serverConfig?.settings);
  const hidden = hiddenPullRequestUrls(allSettings);
  const hiddenUrls = hiddenPullRequestList(allSettings);

  const ruleFor = (entry: { environmentId: EnvironmentId; projectId: ProjectId }) =>
    pullRequestFeedRule(settingsOf(entry.environmentId), entry.projectId);
  const projects = useProjects();
  /** Older servers drop these settings, and a standard pairing cannot write settings. */
  const canWrite = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.serverConfig
      ?.environment.capabilities.pullRequestFeed === true &&
    readEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const connected = new Set(
    environments.flatMap((environment) =>
      isConnectedWithConfig(environment) ? [environment.environmentId] : [],
    ),
  );
  /** The one rule for which projects hide their repository, shared by queries and rows. */
  const hidesRepository = (project: { environmentId: EnvironmentId; id: ProjectId }) =>
    pullRequestProjectHidesRepository(
      ruleFor({ environmentId: project.environmentId, projectId: project.id }),
      {
        connected: connected.has(project.environmentId),
        writable: canWrite(project.environmentId),
      },
    );
  // A repository one environment hides leaves every environment's copy, including carried rows.
  const repositoryHidden = pullRequestRepositoryHidden(projects, hidesRepository);
  const holders = (url: string) =>
    environments.filter(
      (environment) =>
        canWrite(environment.environmentId) &&
        isPullRequestHidden(hiddenPullRequestUrls([environment.serverConfig?.settings]), url),
    );

  const hide = (entry: Pick<EnvironmentPullRequestEntry, "environmentId" | "url">) =>
    runPlan(
      environments.filter((environment) => environment.environmentId === entry.environmentId),
      (current) =>
        planEnvironmentSettingsPatch(current, (settings) => ({
          hiddenPullRequests: withHiddenPullRequest(settings.hiddenPullRequests, entry.url),
        })),
    );

  // Every environment that holds the link hides it, so unhiding clears them all.
  const unhide = (url: string) =>
    runPlan(holders(url), (current) =>
      planEnvironmentSettingsPatch(current, (settings) => {
        const next = withoutHiddenPullRequest(settings.hiddenPullRequests, url);
        return next.length === settings.hiddenPullRequests.length
          ? null
          : { hiddenPullRequests: next };
      }),
    );

  // Like Settings' project scope, every environment's copy of the repository gets the rule.
  const setProjectRule = (
    project: { environmentId: EnvironmentId; projectId: ProjectId },
    rule: PullRequestFeedRule,
  ) => {
    const repositoryKeyOf = (candidate: (typeof projects)[number] | undefined) =>
      candidate?.repositoryIdentity?.canonicalKey?.toLowerCase();
    const key = repositoryKeyOf(
      projects.find(
        (candidate) =>
          candidate.environmentId === project.environmentId && candidate.id === project.projectId,
      ),
    );
    const members = key
      ? projects.filter(
          (candidate) => repositoryKeyOf(candidate) === key && canWrite(candidate.environmentId),
        )
      : [{ id: project.projectId, environmentId: project.environmentId }];
    runPlan(environments, (current) =>
      planProjectOverridePatch(current, members, { pullRequestFeed: rule }),
    );
  };

  const openRowMenu = async (
    entry: EnvironmentPullRequestEntry,
    openLabel: string,
    position: { readonly x: number; readonly y: number },
    source: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    if (!api) return;
    const isHidden = isPullRequestHidden(hidden, entry.url);
    const rule = ruleFor(entry);
    const writable = canWrite(entry.environmentId);
    const items: ContextMenuItem<FeedMenuAction>[] = [
      { id: "copy-link", label: "Copy link", icon: "copy" },
      { id: "open-external", label: openLabel },
      isHidden
        ? {
            id: "unhide",
            label: "Show in feed",
            separatorBefore: true,
            disabled: holders(entry.url).length === 0,
          }
        : { id: "hide", label: "Hide from feed", separatorBefore: true, disabled: !writable },
      {
        id: "rule:all",
        label: `Feed for ${entry.projectTitle}`,
        disabled: !writable,
        children: PULL_REQUEST_FEED_RULES.map((option) => ({
          id: `rule:${option.value}` as const,
          label: option.label,
          checked: option.value === rule,
        })),
      },
    ];
    let action: FeedMenuAction | null = null;
    try {
      action = await api.contextMenu.show(items, position, source);
    } catch {
      return;
    }
    if (action === "copy-link" || action === "open-external") {
      await runPullRequestLinkAction(action, entry.url);
    } else if (action === "hide") {
      hide(entry);
    } else if (action === "unhide") {
      unhide(entry.url);
    } else {
      const picked = PULL_REQUEST_FEED_RULES.find((option) => action === `rule:${option.value}`);
      if (picked) setProjectRule(entry, picked.value);
    }
  };

  const showRowMenu: PullRequestRowMenu = useStableCallback((entry, openLabel, position, source) => {
    void openRowMenu(entry, openLabel, position, source);
  });

  const canUnhide = (url: string) => holders(url).length > 0;

  return {
    hidden,
    hiddenUrls,
    ruleFor,
    hidesRepository,
    repositoryHidden,
    unhide,
    canUnhide,
    showRowMenu,
  };
}
