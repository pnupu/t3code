import { usePaneRole } from "../../components/ui/Pane";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { Button } from "../../components/ui/Button";
import {
  applyPullRequestFilterChange,
  parsePullRequestQuery,
  pullRequestMenuFilters,
  typedAuthorsConflict,
} from "@t3tools/client-runtime/pull-request-query";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { LegendList, type LegendListRef } from "@legendapp/list/react-native";
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { use, useMemo, useRef, useState, type ReactNode } from "react";
import { useAtomValue } from "@effect/atom-react";
import { Keyboard, Platform, Pressable, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { useContentTopInset } from "../../components/ui/useBarInset";
import { SymbolView } from "../../components/ui/AppSymbol";
import { EmptyState } from "../../components/ui/EmptyState";
import { NativePrimaryColumnContext } from "../../native/v5-workspace-context";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { useWorkspaceState } from "../../state/workspace";
import { useProjects } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { PullRequestListRow } from "./PullRequestListRow";
import {
  PullRequestListFilters,
  usePullRequestListFilters,
  type PullRequestFilterMenu,
} from "./PullRequestListFilters";
import { SavedViewsMenu } from "../layout/workspace/SavedViewsMenu";
import { pullRequestViewMatches } from "./pullRequestSavedViews";
import { usePullRequestList } from "./usePullRequestList";
import { usePullRequestListControls } from "./usePullRequestListControls";
import { usePullRequestListActions } from "./usePullRequestListActions";
import { usePullRequestFeed } from "./usePullRequestFeed";
import {
  isPullRequestHidden,
  pullRequestListedGroup,
  pullRequestFeedVisibility,
  pullRequestInvolvedMatcher,
  pullRequestRepositoryHidden,
  pullRequestRepositoryRules,
} from "@t3tools/client-runtime/pull-request-feed";
import {
  distinctIgnoringCase,
  filterPullRequestList,
  pullRequestListCoveredRepositories,
  pullRequestListFacets,
  pullRequestListInput,
  pullRequestListRowsAreEqual,
  scopedPullRequestListKey as pullRequestKey,
  type EnvironmentPullRequestListEntry,
  withoutScratchProjectScope,
  pullRequestProjectChoices,
} from "./pullRequestList";
import { useDebouncedValue } from "../../state/queries";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { useSearchScrollRestoration } from "../layout/workspace/useSearchScrollRestoration";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";

function PullRequestListError(props: { readonly message: string }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.message}
      accessibilityState={{ expanded }}
      onPress={() => setExpanded((value) => !value)}
      // A long press selects the text; collapsing under that selection crashes Android's
      // smart-select animation, so it must not also count as a press.
      onLongPress={() => undefined}
      className="min-h-11 flex-row items-center gap-3 px-4 py-2.5 active:opacity-70"
    >
      <SymbolView
        name="exclamationmark.triangle"
        size={18}
        tintColorClassName="accent-icon-muted"
      />
      <Text
        selectable={expanded}
        numberOfLines={expanded ? undefined : 1}
        ellipsizeMode="tail"
        className="min-w-0 flex-1 text-sm text-foreground-muted"
      >
        {props.message}
      </Text>
      <SymbolView
        name={expanded ? "chevron.up" : "chevron.down"}
        size={11}
        tintColorClassName="accent-icon-muted"
      />
    </Pressable>
  );
}

// lean: Involving me reads one page of each of its lists, the same 99 rows web reads, so older
// ones that only mention, assign, or have comments of the viewer stay hidden; Load more still
// brings authored and review-requested ones. Revisit if users need the rest.
const INVOLVED_LIST_LIMIT = 99;

export function PullRequestsScreen(
  props: {
    readonly sidebar?: boolean;
    readonly selectedPullRequestKey?: string | null;
    /**
     * Places the list under a header that opens the full filter menu (the Android toolbar). The
     * filters live here, so the header gets them in the same render as the list.
     */
    readonly renderFrame?: (filters: PullRequestFilterMenu | null, list: ReactNode) => ReactNode;
  } = {},
) {
  const navigation = useNavigation();
  const gt = useGT();
  const primaryColumn = use(NativePrimaryColumnContext);
  const workspace = useWorkspaceTabControls()!;
  const tab = useWorkspaceTabsSelector((state) => state.tabs.pullRequests)!;
  const { environments } = useWorkspaceState();
  // Without providers, so a provider status check does not re-render the list.
  const configs = useAtomValue(environmentPresentations.serverConfigsAtom);
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  // UIKit insets the list by its column's safe area, which this context can report as 0.
  const columnSafeBottom = useNativeColumnLayoutMetrics()?.safeArea.bottom;
  const bottomSafeArea =
    Platform.OS === "ios" ? (columnSafeBottom ?? insets.bottom) : insets.bottom;
  const listRef = useRef<LegendListRef>(null);
  const [initialScrollOffset] = useState(() => workspace.getScrollOffset("pullRequests"));
  useSearchScrollRestoration(tab.searchMode, () => {
    void listRef.current?.scrollToOffset({
      offset: tab.scrollOffset - contentTopInset,
      animated: false,
    });
  });
  const maintainVisiblePosition = {
    data: tab.searchMode === "resting",
    shouldRestorePosition: () => workspace.getScrollOffset("pullRequests") > 0,
  };
  const debouncedQuery = useDebouncedValue(tab.query.trim(), 180);
  const query = tab.searchMode === "resting" ? "" : debouncedQuery;
  const typedQuery = tab.searchMode === "resting" ? "" : tab.query;
  const listControls = usePullRequestListControls();
  const selectedEnvironmentId = listControls.environmentId;
  const environmentId = environments.some((item) => item.environmentId === selectedEnvironmentId)
    ? selectedEnvironmentId
    : null;
  const selectDetail = useSelectWorkspaceDetail();
  const selectPullRequest = (item: EnvironmentPullRequestListEntry) => {
    Keyboard.dismiss();
    const params = {
      environmentId: String(item.environmentId),
      projectId: String(item.projectId),
      repository: item.repository,
      number: item.number,
      host: item.host,
      initialSummary: item,
    };
    selectDetail({ name: "PullRequest", params });
  };
  const allProjects = useProjects();
  const savedControls = listControls.controlsFor(environmentId);
  const controls = useMemo(
    () => withoutScratchProjectScope(savedControls, allProjects),
    [allProjects, savedControls],
  );
  const targets = useMemo(
    () =>
      environments
        .filter(
          (environment) =>
            configs.get(environment.environmentId) !== undefined &&
            (environmentId === null || environment.environmentId === environmentId) &&
            (!controls.projectEnvironmentId ||
              environment.environmentId === controls.projectEnvironmentId),
        )
        .sort((left, right) => left.environmentId.localeCompare(right.environmentId))
        .map((environment) => ({
          environmentId: environment.environmentId,
          input: pullRequestListInput(controls, query),
        })),
    [environments, environmentId, configs, controls, query],
  );
  const result = usePullRequestList(targets);
  const feed = usePullRequestFeed();
  // As on web: only the projects on the `involved` rule read that listing, after the main list
  // answers, and not while searching, when the rule shows every pull request.
  const involvedProjectKey =
    controls.projectId || controls.involvement !== "all" || query.trim().length > 0
      ? ""
      : allProjects
          .flatMap((project) =>
            feed.ruleFor({ environmentId: project.environmentId, projectId: project.id }) ===
            "involved"
              ? [`${project.environmentId} ${project.id}`]
              : [],
          )
          .join("\n");
  const mainAnswered = result.entries.length > 0;
  const involvedTargets = useMemo(() => {
    if (!mainAnswered || involvedProjectKey === "") return [];
    const ruled = involvedProjectKey.split("\n");
    return targets.flatMap((target) => {
      const projectIds = ruled.flatMap((key) => {
        const [environmentId, projectId] = key.split(" ");
        return environmentId === target.environmentId && projectId
          ? [ProjectId.make(projectId)]
          : [];
      });
      return projectIds.length === 0
        ? []
        : [
            {
              ...target,
              input: {
                ...target.input,
                involvement: "involved" as const,
                projectIds,
                limit: INVOLVED_LIST_LIMIT,
              },
            },
          ];
    });
  }, [mainAnswered, involvedProjectKey, targets]);
  const involvedList = usePullRequestList(involvedTargets);
  // As on web's partitions, the authored and review lists join the candidates: `involves:` leaves
  // out a pull request only waiting on the viewer's review, and a host without `listsInvolved`
  // answers `involved` with nothing. Each reads one page, as the involved list does.
  const partitionTargets = useMemo(
    () =>
      (["authored", "reviewing"] as const).map((involvement) =>
        involvedTargets.map((target) => ({ ...target, input: { ...target.input, involvement } })),
      ),
    [involvedTargets],
  );
  const authoredList = usePullRequestList(partitionTargets[0]!);
  const reviewingList = usePullRequestList(partitionTargets[1]!);
  // As on web: a project's listing is ready once its environment answered and the project was
  // read without error; until then its rows show as under the All rule.
  const involved = pullRequestInvolvedMatcher(
    involvedTargets.length === 0
      ? null
      : {
          entries: involvedList.entries,
          ready: (entry: {
            readonly url: string;
            readonly environmentId: string;
            readonly projectId: string;
          }) =>
            involvedList.data.answered.has(entry.environmentId) &&
            involvedTargets.some(
              (target) =>
                target.environmentId === entry.environmentId &&
                target.input.projectIds.some((id) => id === entry.projectId),
            ) &&
            !involvedList.data.errors.some(
              (error) =>
                error.environmentId === entry.environmentId &&
                (!("projectId" in error) || error.projectId === entry.projectId),
            ),
        },
  );
  const connectedTargets = targets.filter((target) =>
    environments.some(
      (environment) =>
        environment.environmentId === target.environmentId &&
        environment.connectionState === "connected",
    ),
  );
  // The header names the projects that refused the search, so an empty list is not "No results".
  const searchFailed =
    query !== "" &&
    connectedTargets.length > 0 &&
    result.error === null &&
    result.data.errors.length > 0;
  const { actions, select, busyKey } = usePullRequestListActions(
    connectedTargets.map((target) => target.environmentId),
    // The same row can come from several lists; a copy left unpatched would show its old state.
    (entry, patch) => {
      for (const list of [result, involvedList, authoredList, reviewingList]) {
        list.updateEntry(entry, patch);
      }
    },
  );
  const paneRole = usePaneRole();
  const sidebar = props.sidebar === true || (primaryColumn !== null && paneRole === "sidebar");
  const selectedKey = props.selectedPullRequestKey ?? primaryColumn?.selectedPullRequestKey;
  const connectedKey = connectedTargets.map((target) => target.environmentId).join("\n");
  const connectedEnvironmentIds = useMemo(
    () => new Set(connectedKey ? connectedKey.split("\n") : []),
    [connectedKey],
  );
  const coveredRepositories = useMemo(
    () =>
      pullRequestListCoveredRepositories(
        result.answeredHeads,
        allProjects,
        connectedEnvironmentIds,
      ),
    [result.answeredHeads, allProjects, connectedEnvironmentIds],
  );
  const entries = useMemo(
    () =>
      filterPullRequestList(
        // Involved rows the main list has not reached yet join it, as on web.
        involvedTargets.length === 0
          ? result.entries
          : [
              ...result.entries,
              ...involvedList.entries,
              ...authoredList.entries,
              ...reviewingList.entries,
            ],
        controls,
        result.data?.viewers ?? {},
        query,
        result.data.localSearchHosts,
        connectedEnvironmentIds,
        coveredRepositories,
      ),
    [
      result.entries,
      involvedTargets,
      involvedList.entries,
      authoredList.entries,
      reviewingList.entries,
      controls,
      query,
      result.data,
      connectedEnvironmentIds,
      coveredRepositories,
    ],
  );
  const [showHidden, setShowHidden] = useState(false);
  const viewers = result.data?.viewers ?? {};
  const repositoryHidden = pullRequestRepositoryHidden(allProjects, feed.hidesRepository);
  // A pull request shows when any copy in the list's scope allows it, as on web.
  const rulesFor = pullRequestRepositoryRules(
    allProjects,
    (project) => feed.ruleFor({ environmentId: project.environmentId, projectId: project.id }),
    (project) =>
      feed.ruleCounts(project.environmentId) &&
      targets.some((target) => target.environmentId === project.environmentId),
    feed.ruleFor,
  );
  const listedGroups = useMemo(
    () => ({
      authored: new Set(authoredList.entries.map((entry) => entry.url)),
      reviewing: new Set(reviewingList.entries.map((entry) => entry.url)),
    }),
    [authoredList.entries, reviewingList.entries],
  );
  const visibilities = entries.map((entry) =>
    pullRequestFeedVisibility(
      entry,
      pullRequestListedGroup(entry, viewers[`${entry.environmentId} ${entry.host}`], listedGroups),
      {
        scopedToProject: Boolean(controls.projectId),
        involvement: controls.involvement,
        rulesFor,
        hidden: feed.hidden,
        repositoryHidden,
        involved,
      },
    ),
  );
  const hiddenCount = visibilities.filter((visibility) => visibility === "hidden").length;
  // With nothing hidden anywhere, the next hide must not stay shown with no toggle to undo it.
  if (showHidden && feed.hidden.size === 0) setShowHidden(false);
  const feedEntries = entries.filter(
    (_, index) =>
      visibilities[index] === "shown" || (visibilities[index] === "hidden" && showHidden),
  );
  const facets = pullRequestListFacets(result.entries);
  const [knownFacets, setKnownFacets] = useState({ environmentId, source: facets, ...facets });
  if (knownFacets.environmentId !== environmentId || knownFacets.source !== facets) {
    setKnownFacets((previous) => ({
      source: facets,
      environmentId,
      authors: distinctIgnoringCase([
        ...(previous.environmentId === environmentId ? previous.authors : []),
        ...facets.authors,
      ]).sort(),
      labels: distinctIgnoringCase([
        ...(previous.environmentId === environmentId ? previous.labels : []),
        ...facets.labels,
      ]).sort(),
      labelColors: {
        ...facets.labelColors,
        ...(previous.environmentId === environmentId ? previous.labelColors : {}),
      },
    }));
  }
  const labelColors =
    knownFacets.environmentId === environmentId ? knownFacets.labelColors : facets.labelColors;
  const projects = pullRequestProjectChoices(allProjects, {
    environmentId,
    controls,
    environmentLabels: new Map(
      environments.map((item) => [item.environmentId, item.environmentLabel]),
    ),
    servesPullRequests: (id) => configs.get(id)?.environment.capabilities.pullRequests === true,
  });
  const filters = usePullRequestListFilters({
    environments: environments.map((item) => ({
      id: item.environmentId,
      label: item.environmentLabel,
    })),
    environmentId,
    onEnvironmentChange: listControls.setEnvironmentId,
    value: {
      ...controls,
      filters: pullRequestMenuFilters(parsePullRequestQuery(typedQuery).filters, controls.filters),
    },
    hidesAuthor: typedAuthorsConflict(parsePullRequestQuery(typedQuery).filters),
    onChange: (next, reset) => {
      const update = applyPullRequestFilterChange(
        typedQuery,
        controls.filters,
        next.filters,
        reset,
      );
      listControls.setControls(environmentId, { ...next, filters: update.filters });
      if (update.query !== typedQuery)
        workspace.dispatch({ type: "query", tab: "pullRequests", query: update.query });
      void listRef.current?.scrollToOffset({
        offset: -contentTopInset,
        animated: false,
      });
    },
    authors: knownFacets.environmentId === environmentId ? knownFacets.authors : facets.authors,
    labels: knownFacets.environmentId === environmentId ? knownFacets.labels : facets.labels,
    labelColors,
    projects,
    onSearch: (kind) =>
      navigation.navigate("PullRequestFilterSearch", {
        kind,
        environmentId,
        environmentIds: targets.map((target) => String(target.environmentId)),
        suggestions: knownFacets.environmentId === environmentId ? knownFacets[kind] : facets[kind],
        labelColors,
      }),
  });
  const renderPullRequest = ({ item }: { readonly item: EnvironmentPullRequestListEntry }) => (
    <PullRequestListRow
      item={item}
      onSelect={selectPullRequest}
      getActions={(entry) => [
        ...actions(entry),
        ...(isPullRequestHidden(feed.hidden, entry.url)
          ? feed.canUnhide(entry.url)
            ? [{ id: "unhide", title: "Show in feed", image: "eye" }]
            : feed.unhideBlockedBy(entry.url) === null
              ? []
              : [
                  {
                    id: "unhide",
                    title: "Show in feed",
                    subtitle: `Hidden by ${feed.unhideBlockedBy(entry.url)}`,
                    image: "eye",
                    attributes: { disabled: true },
                  },
                ]
          : feed.canHide(entry.environmentId)
            ? [{ id: "hide", title: "Hide from feed", image: "eye.slash" }]
            : []),
      ]}
      onAction={(entry, action) => {
        if (action === "hide") feed.hide(entry);
        else if (action === "unhide") feed.unhide(entry.url);
        else select(entry, action);
      }}
      busy={busyKey === pullRequestKey(item)}
      selected={selectedKey === pullRequestKey(item)}
      sidebar={sidebar}
    />
  );
  const list = (
    <View className={sidebar ? "flex-1 bg-drawer" : "flex-1 bg-screen"}>
      <LegendList
        ref={listRef}
        data={feedEntries}
        extraData={`${selectedKey}:${busyKey}`}
        keyExtractor={pullRequestKey}
        itemsAreEqual={pullRequestListRowsAreEqual}
        estimatedItemSize={88}
        drawDistance={1_000}
        maintainVisibleContentPosition={result.continued ? maintainVisiblePosition : false}
        onEndReached={() => void result.loadMore()}
        onEndReachedThreshold={0.5}
        onViewableItemsChanged={result.onViewableItemsChanged}
        refreshControl={
          <RefreshControl
            refreshing={result.refreshing}
            onRefresh={() => {
              result.onRefresh();
              involvedList.onRefresh();
              authoredList.onRefresh();
              reviewingList.onRefresh();
            }}
            // The list already accounts for the navigation header in its content inset.
            progressViewOffset={Platform.OS === "ios" ? 60 : undefined}
          />
        }
        alwaysBounceVertical
        // Android flashes a list's scrollbar whenever it becomes visible, which was every return
        // to this tab. The thread list shows none either.
        showsVerticalScrollIndicator={Platform.OS !== "android"}
        recycleItems
        renderScrollComponent={Platform.OS === "ios" ? NativeScrollView : undefined}
        contentInsetAdjustmentBehavior="never"
        contentInset={Platform.OS === "ios" ? { top: contentTopInset } : undefined}
        // A plain offset: LegendList adds the list header to an index-based restore, which
        // landed every return one header lower.
        initialScrollOffset={
          initialScrollOffset > 0 ? initialScrollOffset - contentTopInset : undefined
        }
        contentContainerStyle={{
          paddingBottom: Math.max(bottomSafeArea, workspace.bottomClearance),
        }}
        onScroll={(event) => {
          workspace.recordScrollOffset(
            "pullRequests",
            Math.max(0, event.nativeEvent.contentOffset.y + contentTopInset),
          );
        }}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        renderItem={renderPullRequest}
        // Lifted above the rows so an iOS filter menu's dismissal morph is not covered.
        ListHeaderComponentStyle={{ zIndex: 1 }}
        ListHeaderComponent={
          <>
            <PullRequestListFilters
              sidebar={sidebar}
              savedViewsMenu={
                <SavedViewsMenu
                  read={(preferences) => preferences.pullRequestSavedViews}
                  write={(pullRequestSavedViews) => ({ pullRequestSavedViews })}
                  list="pullRequest"
                  suggestedName={
                    controls.involvement === "reviewing" ? gt`PRs Requesting My Review` : ""
                  }
                  matches={pullRequestViewMatches}
                  scope={{
                    environmentId,
                    controls,
                    query: tab.searchMode === "resting" ? "" : tab.query,
                  }}
                  onApply={async (view) => {
                    await listControls.applyView(view);
                    workspace.dispatch(
                      view.query.trim()
                        ? { type: "search", tab: "pullRequests" }
                        : { type: "cancel", tab: "pullRequests", scrollToTop: true },
                    );
                    workspace.dispatch({
                      type: "query",
                      tab: "pullRequests",
                      query: view.query.trim(),
                    });
                    void listRef.current?.scrollToOffset({
                      offset: Platform.OS === "ios" ? -insets.top : 0,
                      animated: false,
                    });
                  }}
                />
              }
              filters={filters}
            />
            {hiddenCount > 0 ? (
              <View className="items-center py-1">
                <Button
                  tone="text"
                  size="compact"
                  label={
                    showHidden
                      ? gt`Hide ${{ count: hiddenCount }} hidden`
                      : gt`Show ${{ count: hiddenCount }} hidden`
                  }
                  onPress={() => setShowHidden((value) => !value)}
                />
              </View>
            ) : null}
            {result.data?.errors.length ? (
              <View key={JSON.stringify(targets)}>
                {result.data.errors.map((error) => (
                  <PullRequestListError
                    key={`${error.environmentId} ${error.projectTitle} ${error.message}`}
                    message={`${error.projectTitle || environments.find((environment) => environment.environmentId === error.environmentId)?.environmentLabel || gt({ context: "fallback name for a server" })`Environment`}: ${error.message}`}
                  />
                ))}
              </View>
            ) : null}
          </>
        }
        ListFooterComponent={
          result.loadingMore ? (
            <View className="items-center py-5">
              <AppActivityIndicator
                colorClassName="accent-icon"
                accessibilityLabel={gt`Loading more pull requests`}
              />
            </View>
          ) : result.loadMoreError ? (
            <View className="items-center gap-2 px-8 py-4">
              <Text className="text-xs text-foreground-muted">{result.loadMoreError}</Text>
              <Button
                label={gt`Try again`}
                accessibilityLabel={gt`Retry loading more pull requests`}
                onPress={() => void result.loadMore(true)}
              />
            </View>
          ) : result.hasMore ? (
            // A filtered page can be too short to scroll, which leaves nothing to reach the end of.
            <View className="items-center py-4">
              <Button
                label={gt`Load more`}
                accessibilityLabel={gt`Load more pull requests`}
                onPress={() => void result.loadMore()}
              />
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          result.isPending && connectedTargets.length > 0 ? (
            <View className="items-center py-12">
              <AppActivityIndicator colorClassName="accent-icon" />
            </View>
          ) : searchFailed ? null : (
            <View className="px-8 py-12">
              <EmptyState
                title={
                  result.error
                    ? gt`Couldn't load pull requests`
                    : targets.length && connectedTargets.length === 0
                      ? gt`Environment offline`
                      : targets.length
                        ? query
                          ? gt`No results`
                          : gt`No matching pull requests`
                        : gt`Connect an environment`
                }
                detail={
                  result.error ??
                  (targets.length && connectedTargets.length === 0
                    ? gt`Reconnect to load pull requests that aren't saved on this device.`
                    : targets.length
                      ? gt`Pull requests from the selected environments' projects appear here.`
                      : gt`Add an environment in Settings to browse its pull requests.`)
                }
                variant="plain"
              />
            </View>
          )
        }
      />
    </View>
  );
  return props.renderFrame ? props.renderFrame(filters.headerMenu, list) : list;
}
