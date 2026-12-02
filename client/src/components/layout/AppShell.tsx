import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Command } from "cmdk";
import {
  Activity,
  Command as CommandIcon,
  Copy,
  Database,
  EllipsisVertical,
  FolderOpen,
  Keyboard,
  PanelLeft,
  PanelLeftClose,
  Plus,
  RotateCw,
  Settings,
  Users,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";

import { Button } from "@/components/ui/Button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Kbd } from "@/components/ui/Kbd";
import { ShortcutSheet } from "@/components/ui/ShortcutSheet";
import { StatusDot } from "@/components/ui/StatusDot";
import { Tooltip } from "@/components/ui/Tooltip";
import { databaseApi } from "@/features/databases/api/databaseApi";
import { formatShortcut, getShortcut, shortcutOsForPlatform } from "@/lib/shortcuts";
import { platform } from "@/platform";
import { useRestartServer, useServerInfo, useSettings } from "@/platform/hooks";
import { installThemeApplication, registerCustomThemes } from "@/theme/runtime";
import { themeSchema } from "@/theme/schema";
import { builtInThemeIds } from "@/theme/themes";

const RAIL_EXPANDED_KEY = "dbmcp.railExpanded";

const navigation = [
  { to: "/connections", label: "Connections", icon: Database, shortcut: "gotoConnections" },
  { to: "/ai-clients", label: "AI Clients", icon: Users, shortcut: "gotoAiClients" },
  { to: "/activity", label: "Activity", icon: Activity, shortcut: "gotoActivity" },
  { to: "/settings", label: "Settings", icon: Settings, shortcut: "gotoSettings" },
] as const;
const primaryNavigation = navigation.slice(0, 3);

/** Fixed desktop window chrome, navigation rail, status controls, and command palette. */
export function AppShell() {
  const [railExpanded, setRailExpanded] = useState(
    () => localStorage.getItem(RAIL_EXPANDED_KEY) === "true",
  );
  const [isNarrowWindow, setIsNarrowWindow] = useState(
    () => window.matchMedia("(max-width: 1099px)").matches,
  );
  const [narrowRailExpanded, setNarrowRailExpanded] = useState<boolean | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [platformName, setPlatformName] = useState<string>();
  const { data: serverInfo } = useServerInfo();
  const { data: settings } = useSettings();
  const { data: databases } = useQuery({ queryKey: ["databases"], queryFn: databaseApi.list });
  const { data: customThemes = [], isSuccess: customThemesLoaded } = useQuery({
    queryKey: ["platform", "custom-themes"],
    queryFn: async () =>
      (await platform.listCustomThemes()).flatMap((json) => {
        try {
          const parsed: unknown = JSON.parse(json);
          const result = themeSchema.safeParse(parsed);
          return result.success ? [result.data] : [];
        } catch {
          return [];
        }
      }),
  });
  const restartServer = useRestartServer();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const location = useLocation();
  const isMac = platformName === "macos";
  const railIsExpanded = isNarrowWindow ? (narrowRailExpanded ?? false) : railExpanded;
  const os = shortcutOsForPlatform(
    platformName === "macos" || platformName === "windows" || platformName === "linux"
      ? platformName
      : undefined,
  );
  const onConnections = location.pathname.startsWith("/connections");
  const route = location.pathname.match(/^\/connections\/([^/]+)(\/edit)?$/);
  const showConnectionActions =
    location.pathname === "/connections" || Boolean(route?.[1] && !route[2] && route[1] !== "new");
  const routeConnection =
    route?.[1] && route[1] !== "new"
      ? databases?.find((database) => database.id === route[1])
      : undefined;
  const sectionName = location.pathname.startsWith("/connections")
    ? "Connections"
    : location.pathname.startsWith("/ai-clients")
      ? "AI Clients"
      : location.pathname.startsWith("/activity")
        ? "Activity"
        : "Settings";
  const detailCrumb =
    location.pathname === "/connections/new"
      ? "New connection"
      : route?.[2] && routeConnection
        ? `${routeConnection.name} / Edit`
        : routeConnection?.name;
  const toggleRail = useCallback(() => {
    if (isNarrowWindow) {
      setNarrowRailExpanded((value) => !(value ?? false));
      return;
    }
    setRailExpanded((value) => !value);
  }, [isNarrowWindow]);

  useEffect(() => {
    void platform.getAppInfo().then((info) => setPlatformName(info.platform));
  }, []);
  useEffect(() => {
    let active = true;
    void platform
      .checkForAppUpdate()
      .then((update) => {
        if (!active || !update) return undefined;
        queryClient.setQueryData(["platform", "app-update"], update);
        toast.info(`DB MCP ${update.version} is available`, {
          description: "Release notes and download are in Settings → About.",
          action: {
            label: "View update",
            onClick: () => navigate("/settings"),
          },
          duration: 10000,
        });
        return undefined;
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [navigate, queryClient]);
  useEffect(() => {
    localStorage.setItem(RAIL_EXPANDED_KEY, String(railExpanded));
  }, [railExpanded]);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(max-width: 1099px)");
    const onWindowWidthChange = (event: MediaQueryListEvent) => {
      setIsNarrowWindow(event.matches);
      setNarrowRailExpanded(null);
    };
    const onWindowResize = () => {
      if (mediaQuery.matches) setNarrowRailExpanded(null);
    };
    mediaQuery.addEventListener("change", onWindowWidthChange);
    window.addEventListener("resize", onWindowResize);
    return () => {
      mediaQuery.removeEventListener("change", onWindowWidthChange);
      window.removeEventListener("resize", onWindowResize);
    };
  }, []);

  useEffect(() => {
    registerCustomThemes(customThemes);
    if (!settings || (!builtInThemeIds.has(settings.themeId) && !customThemesLoaded))
      return undefined;
    return installThemeApplication({ ...settings, mode: settings.theme, customThemes });
  }, [settings, customThemes, customThemesLoaded]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPaletteOpen(false);
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (!mod || event.altKey) return;
      if (event.key === "\\") {
        event.preventDefault();
        toggleRail();
        return;
      }
      if (event.key === ",") {
        event.preventDefault();
        navigate("/settings");
        return;
      }
      if (
        /^\d$/.test(event.key) &&
        Number(event.key) > 0 &&
        Number(event.key) <= navigation.length
      ) {
        event.preventDefault();
        navigate(navigation[Number(event.key) - 1].to);
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        setShortcutsOpen(false);
        setPaletteOpen(true);
        return;
      }
      if (key === "/") {
        event.preventDefault();
        setPaletteOpen(false);
        setShortcutsOpen(true);
        return;
      }
      if (key === "n") {
        event.preventDefault();
        navigate("/connections/new");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate, toggleRail]);

  useEffect(() => {
    const preventChromeContextMenu = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (
        target.closest(
          "input, textarea, select, [contenteditable='true'], pre, code, [data-selectable='true']",
        )
      )
        return;
      event.preventDefault();
    };
    window.addEventListener("contextmenu", preventChromeContextMenu);
    return () => window.removeEventListener("contextmenu", preventChromeContextMenu);
  }, []);

  const status =
    serverInfo?.state === "healthy"
      ? "healthy"
      : serverInfo?.state === "unhealthy" || serverInfo?.state === "restarting"
        ? "warning"
        : "error";
  const port = serverInfo?.port ?? settings?.port ?? 4080;
  const serverState =
    serverInfo?.mode === "background"
      ? "Background"
      : serverInfo?.state === "healthy"
        ? "Running"
        : (serverInfo?.state ?? "Connecting");
  const serverTitle = `Server ${serverState} at 127.0.0.1:${port}`;
  const paletteShortcut = formatShortcut(getShortcut("commandPalette").keys, os);
  const toggleRailShortcut = formatShortcut(getShortcut("toggleNavigation").keys, os);
  const shortcutsShortcut = formatShortcut(getShortcut("shortcutSheet").keys, os);
  const copyMcpUrl = async () => {
    if (!serverInfo?.mcpUrl) return;
    try {
      await navigator.clipboard.writeText(serverInfo.mcpUrl);
      toast.success("MCP URL copied", { description: serverInfo.mcpUrl });
    } catch {
      toast.error("Could not copy MCP URL");
    }
  };
  const settingsLink = (
    <NavLink
      to={navigation[3].to}
      aria-label={navigation[3].label}
      className={({ isActive }) =>
        `group relative flex items-center rounded-md text-ui transition-colors focus-visible:outline-2 focus-visible:outline-ring ${railIsExpanded ? "min-h-9 gap-2.5 px-2" : "mx-auto size-10 justify-center"} ${isActive ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground" : "text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground"}`
      }
    >
      {({ isActive }) => (
        <>
          {isActive && (
            <span
              className="absolute inset-y-1 left-0 w-0.5 rounded-r bg-primary"
              aria-hidden="true"
            />
          )}
          <Settings className="size-4 shrink-0" aria-hidden="true" />
          {railIsExpanded && (
            <>
              <span className="min-w-0 flex-1 truncate">Settings</span>
              <Kbd className="ml-auto opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                {formatShortcut(getShortcut("gotoSettings").keys, os)}
              </Kbd>
            </>
          )}
        </>
      )}
    </NavLink>
  );

  return (
    <div className="app-window flex-col bg-background text-foreground">
      <header
        data-tauri-drag-region
        className="flex h-11 shrink-0 items-center gap-2 border-b border-sidebar-border bg-sidebar px-3"
      >
        {isMac && <div data-tauri-drag-region className="w-[76px] shrink-0" aria-hidden="true" />}
        <Tooltip content={`${railIsExpanded ? "Hide" : "Show"} sidebar · ${toggleRailShortcut}`}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={railIsExpanded ? "Hide sidebar" : "Show sidebar"}
            onClick={toggleRail}
            className="text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
          >
            {railIsExpanded ? <PanelLeftClose /> : <PanelLeft />}
          </Button>
        </Tooltip>
        <div className="flex min-w-0 items-center gap-2 text-ui-sm">
          {detailCrumb ? (
            <>
              <NavLink
                to="/connections"
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                {sectionName}
              </NavLink>
              <span className="text-text-subtle" aria-hidden="true">
                /
              </span>
              <span className="truncate font-medium text-foreground">{detailCrumb}</span>
            </>
          ) : (
            <span className="truncate font-medium text-foreground">{sectionName}</span>
          )}
        </div>
        <div data-tauri-drag-region className="min-w-0 flex-1 self-stretch" aria-hidden="true" />
        {showConnectionActions && (
          <>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Refresh connections"
              title="Refresh connections"
              onClick={() => void queryClient.invalidateQueries({ queryKey: ["databases"] })}
            >
              <RotateCw />
            </Button>
          </>
        )}
        <button
          type="button"
          className="flex size-7 shrink-0 items-center justify-center gap-2 rounded-md border border-border bg-background px-2 text-ui-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:w-auto"
          onClick={() => setPaletteOpen(true)}
          aria-label="Open command palette"
        >
          <CommandIcon className="size-3.5" />
          <span className="hidden lg:inline">Search or jump to…</span>
          <Kbd className="hidden lg:inline-flex">{paletteShortcut}</Kbd>
        </button>
      </header>
      <div className="flex min-h-0 min-w-0 flex-1">
        <aside
          className={`app-sidebar flex shrink-0 flex-col overflow-hidden border-r border-sidebar-border bg-sidebar transition-[width] duration-150 ease-out ${railIsExpanded ? "w-[220px]" : "w-14"}`}
          aria-label="Main navigation"
        >
          <div
            className={`flex h-12 shrink-0 items-center pt-1 ${railIsExpanded ? "gap-2.5 px-3" : "justify-center px-2"}`}
          >
            <BrandMark title={railIsExpanded ? undefined : "DB MCP"} decorative={railIsExpanded} />
            {railIsExpanded && <p className="truncate text-ui font-semibold">DB MCP</p>}
          </div>
          <nav
            aria-label="Primary"
            className="flex flex-1 flex-col gap-1 overflow-x-hidden overflow-y-auto p-2 pt-2"
          >
            {primaryNavigation.map(({ to, label, icon: Icon, shortcut }) => {
              const link = (
                <NavLink
                  to={to}
                  aria-label={label}
                  className={({ isActive }) =>
                    `group relative flex items-center rounded-md text-ui transition-colors focus-visible:outline-2 focus-visible:outline-ring ${railIsExpanded ? "min-h-9 gap-2.5 px-2" : "mx-auto size-10 justify-center"} ${isActive ? "bg-sidebar-accent font-medium text-sidebar-accent-foreground" : "text-muted-foreground hover:bg-sidebar-accent/70 hover:text-foreground"}`
                  }
                >
                  {({ isActive }) => (
                    <>
                      {isActive && (
                        <span
                          className="absolute inset-y-1 left-0 w-0.5 rounded-r bg-primary"
                          aria-hidden="true"
                        />
                      )}
                      <Icon className="size-4 shrink-0" aria-hidden="true" />
                      {railIsExpanded && (
                        <>
                          <span className="min-w-0 flex-1 truncate">{label}</span>
                          <Kbd className="ml-auto opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                            {formatShortcut(getShortcut(shortcut).keys, os)}
                          </Kbd>
                        </>
                      )}
                    </>
                  )}
                </NavLink>
              );
              return railIsExpanded ? (
                <Fragment key={to}>{link}</Fragment>
              ) : (
                <Tooltip
                  key={to}
                  content={`${label} · ${formatShortcut(getShortcut(shortcut).keys, os)}`}
                  side="right"
                >
                  {link}
                </Tooltip>
              );
            })}
          </nav>
          <div className="border-t border-sidebar-border p-2">
            {railIsExpanded ? (
              settingsLink
            ) : (
              <Tooltip
                content={`Settings · ${formatShortcut(getShortcut("gotoSettings").keys, os)}`}
                side="right"
              >
                {settingsLink}
              </Tooltip>
            )}
            <div className="mt-1 flex items-center gap-1">
              <DropdownMenu>
                <Tooltip
                  content={
                    railIsExpanded ? serverTitle : `Server ${serverState} · 127.0.0.1:${port}`
                  }
                  side="right"
                >
                  <DropdownMenuTrigger
                    render={
                      <button
                        type="button"
                        title={serverTitle}
                        aria-label={`${serverTitle}. Server options`}
                        className={`rounded-md text-muted-foreground transition-colors hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring ${railIsExpanded ? "flex min-h-9 min-w-0 flex-1 items-center gap-2 px-2 text-ui-xs" : "mx-auto flex size-10 items-center justify-center"}`}
                      >
                        <StatusDot state={status} />
                        {railIsExpanded && (
                          <span className="flex min-w-0 flex-1 flex-col items-start leading-tight">
                            <span className="truncate text-ui-sm text-foreground">
                              {serverState}
                            </span>
                            <span className="truncate font-mono text-ui-xs text-muted-foreground">
                              127.0.0.1:{port}
                            </span>
                          </span>
                        )}
                        {railIsExpanded && <EllipsisVertical className="size-3.5 shrink-0" />}
                      </button>
                    }
                  />
                </Tooltip>
                <DropdownMenuContent side="right" align="end" className="w-auto min-w-56">
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>{`Local server · ${serverState}`}</DropdownMenuLabel>
                    <DropdownMenuItem onClick={() => restartServer.mutate()}>
                      <RotateCw className="size-3.5" />
                      Restart server
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void copyMcpUrl()}>
                      <Copy className="size-3.5" />
                      Copy MCP URL
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void platform.openLogsDir()}>
                      <FolderOpen className="size-3.5" />
                      Open logs folder
                    </DropdownMenuItem>
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => setShortcutsOpen(true)}>
                    <Keyboard className="size-3.5" />
                    Keyboard shortcuts<Kbd className="ml-auto">{shortcutsShortcut}</Kbd>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              {railIsExpanded && (
                <Tooltip content="Copy MCP URL" side="right">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="Copy MCP URL"
                    onClick={() => void copyMcpUrl()}
                    className="shrink-0 text-muted-foreground hover:bg-sidebar-accent hover:text-foreground"
                  >
                    <Copy />
                  </Button>
                </Tooltip>
              )}
            </div>
          </div>
        </aside>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {(serverInfo?.state === "unhealthy" || serverInfo?.state === "restarting") && (
            <div
              role="status"
              className="flex h-8 shrink-0 items-center gap-2 border-b border-warning/30 bg-warning-subtle px-4 text-ui-sm"
            >
              <StatusDot state="warning" />
              {serverInfo.state === "restarting"
                ? "Local server is restarting…"
                : "Local server is responding slowly."}
            </div>
          )}
          <main
            className={`app-content min-w-0 flex-1 ${onConnections ? "workbench-pane" : ""}`}
            data-layout={onConnections ? "workbench" : "standard"}
          >
            <Outlet />
          </main>
        </div>
      </div>
      {paletteOpen && (
        // Backdrop: a click outside the palette closes it; keyboard users close it with Escape
        // (handled by the window keydown listener above).
        <div
          role="presentation"
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-[12vh]"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setPaletteOpen(false);
          }}
        >
          <Command
            label="Command palette"
            className="w-full max-w-[560px] overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-xl"
            loop
          >
            <div className="flex items-center border-b border-border px-3">
              <Command.Input
                // oxlint-disable-next-line jsx-a11y/no-autofocus -- the user just opened the command palette; typing goes straight to search
                autoFocus
                placeholder="Search pages and actions…"
                className="h-10 flex-1 bg-transparent text-ui outline-none placeholder:text-muted-foreground"
              />
              <Kbd>ESC</Kbd>
            </div>
            <Command.List className="max-h-[min(60vh,440px)] overflow-y-auto p-1.5 text-ui">
              <Command.Empty className="px-3 py-8 text-center text-ui-sm text-muted-foreground">
                No matching commands.
              </Command.Empty>
              <Command.Group
                heading="Navigate"
                className="px-1 py-1 text-ui-xs font-semibold uppercase tracking-wide text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-2"
              >
                {navigation.map(({ to, label, icon: Icon, shortcut }) => (
                  <Command.Item
                    key={to}
                    onSelect={() => {
                      navigate(to);
                      setPaletteOpen(false);
                    }}
                    className="flex h-8 cursor-default items-center gap-2 rounded-md px-2 aria-selected:bg-accent-subtle aria-selected:text-foreground"
                  >
                    <Icon className="size-3.5" />
                    {label}
                    <Kbd className="ml-auto">{formatShortcut(getShortcut(shortcut).keys, os)}</Kbd>
                  </Command.Item>
                ))}
              </Command.Group>
              <Command.Group
                heading="Actions"
                className="px-1 py-1 text-ui-xs font-semibold uppercase tracking-wide text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-2"
              >
                <Command.Item
                  onSelect={() => {
                    navigate("/connections/new");
                    setPaletteOpen(false);
                  }}
                  className="flex h-8 cursor-default items-center gap-2 rounded-md px-2 aria-selected:bg-accent-subtle"
                >
                  <Plus className="size-3.5" />
                  New connection
                  <Kbd className="ml-auto">
                    {formatShortcut(getShortcut("newConnection").keys, os)}
                  </Kbd>
                </Command.Item>
                <Command.Item
                  onSelect={() => {
                    setPaletteOpen(false);
                    setShortcutsOpen(true);
                  }}
                  className="flex h-8 cursor-default items-center gap-2 rounded-md px-2 aria-selected:bg-accent-subtle"
                >
                  <Keyboard className="size-3.5" />
                  Keyboard shortcuts<Kbd className="ml-auto">{shortcutsShortcut}</Kbd>
                </Command.Item>
                <Command.Item
                  onSelect={() => {
                    navigate("/settings");
                    setPaletteOpen(false);
                  }}
                  className="flex h-8 cursor-default items-center gap-2 rounded-md px-2 aria-selected:bg-accent-subtle"
                >
                  <Settings className="size-3.5" />
                  Settings
                  <Kbd className="ml-auto">{formatShortcut(getShortcut("settings").keys, os)}</Kbd>
                </Command.Item>
                <Command.Item
                  onSelect={() => {
                    void copyMcpUrl();
                    setPaletteOpen(false);
                  }}
                  className="flex h-8 cursor-default items-center gap-2 rounded-md px-2 aria-selected:bg-accent-subtle"
                >
                  <Copy className="size-3.5" />
                  Copy MCP URL
                </Command.Item>
                <Command.Item
                  onSelect={() => {
                    restartServer.mutate();
                    setPaletteOpen(false);
                  }}
                  className="flex h-8 cursor-default items-center gap-2 rounded-md px-2 aria-selected:bg-accent-subtle"
                >
                  <RotateCw className="size-3.5" />
                  Restart server
                </Command.Item>
              </Command.Group>
            </Command.List>
          </Command>
        </div>
      )}
      <ShortcutSheet open={shortcutsOpen} onOpenChange={setShortcutsOpen} os={os} />
    </div>
  );
}

function BrandMark({ title, decorative = false }: { title?: string; decorative?: boolean }) {
  return (
    <span
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : "DB MCP"}
      aria-hidden={decorative || undefined}
      title={title}
      className="block size-7 shrink-0 bg-current text-primary"
      style={{
        maskImage: "url(/brand-mark.svg)",
        WebkitMaskImage: "url(/brand-mark.svg)",
        maskRepeat: "no-repeat",
        WebkitMaskRepeat: "no-repeat",
        maskPosition: "center",
        WebkitMaskPosition: "center",
        maskSize: "contain",
        WebkitMaskSize: "contain",
      }}
    />
  );
}
