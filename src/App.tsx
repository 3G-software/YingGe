import { useState, useEffect, useRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { writeImage } from "@tauri-apps/plugin-clipboard-manager";
import { convertFileSrc } from "@tauri-apps/api/core";
import { MainLayout } from "./components/layout/MainLayout";
import { TopBar } from "./components/layout/TopBar";
import { AssetGrid } from "./components/asset/AssetGrid";
import { AssetDetail } from "./components/asset/AssetDetail";
import { AssetImport } from "./components/asset/AssetImport";
import { DropZone } from "./components/asset/DropZone";
import { TagManager } from "./components/tag/TagManager";
import { SettingsPage } from "./components/settings/SettingsPage";
import { ToolsPage } from "./components/processing/ToolsPage";
import { CompressDialog } from "./components/processing/CompressDialog";
import { SpritesheetDialog } from "./components/processing/SpritesheetDialog";
import { ResizeDialog } from "./components/processing/ResizeDialog";
import { RemoveBackgroundDialog } from "./components/processing/RemoveBackgroundDialog";
import { ImageEditorDialog } from "./components/processing/ImageEditorDialog";
import { SaveAsDialog } from "./components/processing/SaveAsDialog";
import { CreateLibraryModal } from "./components/library/CreateLibraryModal";
import { LibraryManagementDialog } from "./components/library/LibraryManagementDialog";
import { ExportLibraryDialog } from "./components/library/ExportLibraryDialog";
import { ImportLibraryDialog } from "./components/library/ImportLibraryDialog";
import { AboutDialog } from "./components/common/AboutDialog";
import { ResetAppDialog } from "./components/common/ResetAppDialog";
import { PluginProvider, usePlugins } from "./contexts/PluginContext";
import { PluginManagerDialog } from "./components/plugin/PluginManagerDialog";
import { useAssets } from "./hooks/useAssets";
import { useLibraries } from "./hooks/useLibrary";
import { useAppStore } from "./stores/appStore";
import { useConfigStore } from "./stores/configStore";
import { useKeywordSearch, useSemanticSearch } from "./hooks/useSearch";
import { getAssetFilePath, copyFilesToClipboard, exportImage } from "./services/tauriBridge";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { logger } from "./utils/logger";
import type { Asset } from "./types/asset";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      retry: 1,
    },
  },
});

function AppContent() {
  const { currentLibrary, setCurrentLibrary, selectedAssetIds } = useAppStore();
  const { executePluginByName } = usePlugins();
  const [route, setRoute] = useState("/");
  const [showImport, setShowImport] = useState(false);
  const [showCreateLibrary, setShowCreateLibrary] = useState(false);
  const [showCompress, setShowCompress] = useState(false);
  const [showSpritesheet, setShowSpritesheet] = useState(false);
  const [showResize, setShowResize] = useState(false);
  const [showRemoveBackground, setShowRemoveBackground] = useState(false);
  const [showImageEditor, setShowImageEditor] = useState(false);
  const [showSaveAs, setShowSaveAs] = useState(false);
  const [showLibraryMgmt, setShowLibraryMgmt] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  const [showResetApp, setShowResetApp] = useState(false);
  const [showExportLibrary, setShowExportLibrary] = useState(false);
  const [showImportLibrary, setShowImportLibrary] = useState(false);
  const [showPluginManager, setShowPluginManager] = useState(false);
  const [selectedAssetId, setSelectedAssetId] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<Asset[] | null>(null);

  // Use refs to store latest values for event listeners (avoid closure issues)
  const selectedAssetIdsRef = useRef<string[]>([]);
  const selectedAssetIdRef = useRef<string | null>(null);
  const listenersSetupRef = useRef(false);

  // Update refs when state changes
  useEffect(() => {
    selectedAssetIdsRef.current = selectedAssetIds;
  }, [selectedAssetIds]);

  useEffect(() => {
    selectedAssetIdRef.current = selectedAssetId;
  }, [selectedAssetId]);

  // Clear selectedAssetId when selectedAssetIds becomes empty
  useEffect(() => {
    if (selectedAssetIds.length === 0 && selectedAssetId) {
      setSelectedAssetId(null);
    }
  }, [selectedAssetIds, selectedAssetId]);

  const { data: libraries } = useLibraries();
  const { data: assetsData } = useAssets();
  const keywordSearch = useKeywordSearch();
  const semanticSearch = useSemanticSearch();
  const loadConfig = useConfigStore((s) => s.loadConfig);

  // Load global config once at startup
  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  // Close asset detail if the asset is deleted
  useEffect(() => {
    if (selectedAssetId && assetsData) {
      const assetExists = assetsData.assets.some(a => a.id === selectedAssetId);
      if (!assetExists) {
        setSelectedAssetId(null);
      }
    }
  }, [assetsData, selectedAssetId]);

  // Auto-show create library modal when no libraries exist
  useEffect(() => {
    if (libraries && libraries.length === 0) {
      setShowCreateLibrary(true);
    }
    // Auto-select first library if none selected
    if (libraries && libraries.length > 0 && !currentLibrary) {
      setCurrentLibrary(libraries[0]);
    }
  }, [libraries, currentLibrary, setCurrentLibrary]);

  useEffect(() => {
    const handleHashChange = () => {
      setRoute(window.location.hash.slice(1) || "/");
    };
    window.addEventListener("hashchange", handleHashChange);
    handleHashChange();
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  // Listen for menu events
  useEffect(() => {
    // Prevent duplicate listener setup in StrictMode
    if (listenersSetupRef.current) {
      console.log('[App] Listeners already setup, skipping');
      return;
    }
    listenersSetupRef.current = true;
    console.log('[App] Setting up listeners');

    // Listen for plugin notifications
    const handlePluginNotification = (event: Event) => {
      const customEvent = event as CustomEvent;
      const { type, message } = customEvent.detail;

      console.log('[App] Plugin notification received:', type, message);

      // For now, use alert. TODO: Implement proper notification system
      if (type === 'error') {
        alert(`❌ ${message}`);
      } else if (type === 'success') {
        alert(`✅ ${message}`);
      } else if (type === 'warning') {
        alert(`⚠️ ${message}`);
      } else {
        alert(`ℹ️ ${message}`);
      }
    };

    window.addEventListener('plugin-notification', handlePluginNotification);

    // Listen for asset updates from plugins
    const handleAssetUpdated = () => {
      queryClient.invalidateQueries({ queryKey: ["assets"], refetchType: "all" });
    };

    window.addEventListener('asset-updated', handleAssetUpdated);

    let unlistenImport: (() => void) | undefined;
    let unlistenSaveAs: (() => void) | undefined;
    let unlistenCompress: (() => void) | undefined;
    let unlistenSpritesheet: (() => void) | undefined;
    let unlistenResize: (() => void) | undefined;
    let unlistenRemoveBackground: (() => void) | undefined;
    let unlistenImageEditor: (() => void) | undefined;
    let unlistenLibraryMgmt: (() => void) | undefined;
    let unlistenAbout: (() => void) | undefined;
    let unlistenPluginDevGuide: (() => void) | undefined;
    let unlistenResetApp: (() => void) | undefined;
    let unlistenExportLibrary: (() => void) | undefined;
    let unlistenImportLibrary: (() => void) | undefined;
    let unlistenPluginManager: (() => void) | undefined;
    let unlistenExportAssets: (() => void) | undefined;
    let unlistenPluginAction: (() => void) | undefined;

    const setupListener = async () => {
      const appWindow = getCurrentWebviewWindow();
      unlistenImport = await appWindow.listen("menu-import", () => {
        logger.debug("[App] menu-import event received");
        setShowImport(true);
      });
      unlistenSaveAs = await appWindow.listen("menu-save-as", () => {
        console.log("[App] menu-save-as event received");
        setShowSaveAs(true);
      });
      unlistenCompress = await appWindow.listen("menu-compress-image", () => {
        logger.debug("[App] menu-compress-image event received");
        setShowCompress(true);
      });
      unlistenSpritesheet = await appWindow.listen("menu-merge-spritesheet", () => {
        logger.debug("[App] menu-merge-spritesheet event received");
        setShowSpritesheet(true);
      });
      unlistenResize = await appWindow.listen("menu-resize-image", () => {
        logger.debug("[App] menu-resize-image event received");
        setShowResize(true);
      });
      unlistenRemoveBackground = await appWindow.listen("menu-remove-background", () => {
        logger.debug("[App] menu-remove-background event received");
        setShowRemoveBackground(true);
      });
      unlistenImageEditor = await appWindow.listen("menu-image-editor", () => {
        logger.debug("[App] menu-image-editor event received");
        setShowImageEditor(true);
      });
      unlistenLibraryMgmt = await appWindow.listen("menu-library-management", () => {
        logger.debug("[App] menu-library-management event received");
        setShowLibraryMgmt(true);
      });
      unlistenAbout = await appWindow.listen("menu-about", () => {
        logger.debug("[App] menu-about event received");
        setShowAbout(true);
      });
      unlistenPluginDevGuide = await appWindow.listen("menu-plugin-dev-guide", () => {
        logger.debug("[App] menu-plugin-dev-guide event received");
        alert("插件开发指导功能即将推出");
      });
      unlistenResetApp = await appWindow.listen("menu-reset-app", () => {
        logger.debug("[App] menu-reset-app event received");
        setShowResetApp(true);
      });
      unlistenExportLibrary = await appWindow.listen("menu-export-library", () => {
        logger.debug("[App] menu-export-library event received");
        setShowExportLibrary(true);
      });
      unlistenImportLibrary = await appWindow.listen("menu-import-library", () => {
        logger.debug("[App] menu-import-library event received");
        setShowImportLibrary(true);
      });
      unlistenPluginManager = await appWindow.listen("menu-plugin-manager", () => {
        logger.debug("[App] menu-plugin-manager event received");
        setShowPluginManager(true);
      });
      unlistenExportAssets = await appWindow.listen("menu-export-assets", () => {
        logger.debug("[App] menu-export-assets event received");
        handleExport();
      });
      unlistenPluginAction = await appWindow.listen<string>("menu-plugin-action", (event) => {
        console.log("[App] menu-plugin-action event received:", event.payload);

        // Use refs to get latest values (avoid closure issues)
        const currentSelectedAssetIds = selectedAssetIdsRef.current;
        const currentSelectedAssetId = selectedAssetIdRef.current;

        console.log("[App] Selected asset IDs (store):", currentSelectedAssetIds);
        console.log("[App] Selected asset ID (local):", currentSelectedAssetId);

        // Prevent duplicate execution - use plugin name only as key
        const executionKey = `plugin-${event.payload}`;
        const now = Date.now();
        const lastExecution = (window as any).__lastPluginExecutionTime?.[executionKey];

        if (lastExecution && (now - lastExecution) < 500) {
          console.log("[App] Duplicate execution detected (within 500ms), skipping");
          return;
        }

        // Store execution time
        if (!(window as any).__lastPluginExecutionTime) {
          (window as any).__lastPluginExecutionTime = {};
        }
        (window as any).__lastPluginExecutionTime[executionKey] = now;

        console.log("[App] Calling executePluginByName with:", event.payload);

        // Pass the selected asset ID - prefer store selection, fallback to local selection
        const assetId = currentSelectedAssetIds.length > 0 ? currentSelectedAssetIds[0] : currentSelectedAssetId || undefined;
        console.log("[App] Using assetId:", assetId);

        executePluginByName(event.payload, assetId).catch(err => {
          console.error("[App] Failed to execute plugin:", err);
        });
      });
    };

    setupListener();

    return () => {
      console.log('[App] Cleaning up listeners');
      unlistenImport?.();
      unlistenSaveAs?.();
      unlistenCompress?.();
      unlistenSpritesheet?.();
      unlistenResize?.();
      unlistenRemoveBackground?.();
      unlistenImageEditor?.();
      unlistenLibraryMgmt?.();
      unlistenAbout?.();
      unlistenPluginDevGuide?.();
      unlistenResetApp?.();
      unlistenExportLibrary?.();
      unlistenImportLibrary?.();
      unlistenPluginManager?.();
      unlistenExportAssets?.();
      unlistenPluginAction?.();
      window.removeEventListener('plugin-notification', handlePluginNotification);
      window.removeEventListener('asset-updated', handleAssetUpdated);
      listenersSetupRef.current = false;
    };
  }, []);

  const handleSearch = (query: string, mode: "keyword" | "semantic") => {
    if (!currentLibrary) return;

    if (mode === "semantic") {
      semanticSearch.mutate(
        { libraryId: currentLibrary.id, query, topK: 50 },
        {
          onSuccess: (results) => {
            setSearchResults(results.map((r) => r.asset));
          },
        }
      );
    } else {
      keywordSearch.mutate(
        {
          libraryId: currentLibrary.id,
          query,
          page: 1,
          pageSize: 100,
        },
        {
          onSuccess: (results) => {
            setSearchResults(results.assets);
          },
        }
      );
    }
  };

  const handleAssetClick = (asset: Asset) => {
    setSelectedAssetId(asset.id);
  };

  const handleCopyImage = async () => {
    if (selectedAssetIds.length !== 1) return;

    try {
      const filePath = await getAssetFilePath(selectedAssetIds[0]);
      // writeImage needs raw RGBA pixels; decode the file via canvas first
      const img = new Image();
      img.crossOrigin = "anonymous";
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = () => reject(new Error("Failed to decode image"));
        // Cache-busting param so we always get the latest file
        img.src = `${convertFileSrc(filePath)}?t=${Date.now()}`;
      });
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const { Image: TauriImage } = await import("@tauri-apps/api/image");
      const tauriImg = await TauriImage.new(new Uint8Array(data), canvas.width, canvas.height);
      await writeImage(tauriImg);
      logger.info("Image copied to clipboard");
    } catch (error) {
      logger.error("Failed to copy image:", error);
    }
  };

  const handleCopyFiles = async () => {
    if (selectedAssetIds.length === 0) return;

    try {
      await copyFilesToClipboard(selectedAssetIds);
      logger.info("Files copied to clipboard:", selectedAssetIds.length);
    } catch (error) {
      logger.error("Failed to copy files to clipboard:", error);
    }
  };

  const handleExport = async () => {
    const ids = useAppStore.getState().selectedAssetIds;
    if (ids.length === 0) return;
    const folder = await openDialog({ directory: true, multiple: false, title: "选择导出文件夹" }) as string | null;
    if (!folder) return;
    const results: string[] = [];
    for (const id of ids) {
      try {
        const path = await exportImage(id, folder);
        results.push(path);
      } catch (error) {
        logger.error("Failed to export asset:", id, error);
      }
    }
    if (results.length > 0) {
      alert(`已导出 ${results.length} 个文件到：${folder}`);
    }
  };

  const renderPage = () => {
    logger.debug("[App] renderPage called, route:", route);
    switch (route) {
      case "/tags":
        return (
          <div className="flex flex-1 overflow-hidden p-6">
            <TagManager />
          </div>
        );
      case "/settings":
        return (
          <div className="flex flex-1 overflow-hidden p-6">
            <SettingsPage />
          </div>
        );
      case "/tools":
        logger.debug("[App] Rendering ToolsPage");
        return (
          <div className="flex flex-1 overflow-hidden p-6">
            <ToolsPage />
          </div>
        );
      default:
        return renderAssetBrowser();
    }
  };

  const renderAssetBrowser = () => {
    const displayAssets = searchResults || assetsData?.assets || [];

    return (
      <div className="flex flex-1 overflow-hidden p-6">
        <DropZone onOpenSettings={() => { window.location.hash = "#/settings"; }}>
          <AssetGrid
            assets={displayAssets}
            onAssetClick={handleAssetClick}
            onRemoveBackground={() => setShowRemoveBackground(true)}
            onImageEditor={() => setShowImageEditor(true)}
            onCompress={() => setShowCompress(true)}
            onResize={() => setShowResize(true)}
            onMergeSpritesheet={() => setShowSpritesheet(true)}
            onSplitImage={() => {
              // Split image functionality - to be implemented
              logger.debug("Split image clicked");
            }}
            onCopyImage={handleCopyImage}
            onCopyFiles={handleCopyFiles}
            onExport={handleExport}
          />
          {assetsData && !searchResults && (
            <div className="px-4 py-2 border-t border-border text-xs text-text-secondary">
              {assetsData.total} assets total
            </div>
          )}
          {searchResults && (
            <div className="px-4 py-2 border-t border-border text-xs text-text-secondary flex items-center justify-between">
              <span>{searchResults.length} results</span>
              <button
                onClick={() => setSearchResults(null)}
                className="text-primary hover:underline"
              >
                Clear search
              </button>
            </div>
          )}
        </DropZone>
        {selectedAssetId && (
          <AssetDetail
            assetId={selectedAssetId}
            onClose={() => setSelectedAssetId(null)}
          />
        )}
      </div>
    );
  };

  return (
    <MainLayout>
      <TopBar onSearch={handleSearch} />
      {!currentLibrary ? (
        <div className="flex-1 flex items-center justify-center text-text-secondary">
          <div className="text-center">
            <h2 className="text-2xl font-semibold mb-2 text-text-primary">
              Welcome to YingGe
            </h2>
            <p className="text-sm mb-4">
              Create or select a library to get started
            </p>
            <button
              onClick={() => setShowCreateLibrary(true)}
              className="px-4 py-2 bg-primary text-white rounded-lg hover:bg-primary-hover transition-colors"
            >
              Create Library
            </button>
          </div>
        </div>
      ) : (
        renderPage()
      )}
      <AssetImport
        open={showImport}
        onClose={() => setShowImport(false)}
        onOpenSettings={() => {
          window.location.hash = "#/settings";
        }}
      />
      <CompressDialog
        open={showCompress}
        assetIds={selectedAssetIds}
        onClose={() => setShowCompress(false)}
      />
      <SpritesheetDialog
        open={showSpritesheet}
        assetIds={selectedAssetIds}
        onClose={() => setShowSpritesheet(false)}
      />
      <ResizeDialog
        open={showResize}
        assetIds={selectedAssetIds}
        onClose={() => setShowResize(false)}
      />
      <RemoveBackgroundDialog
        open={showRemoveBackground}
        assetId={selectedAssetIds.length === 1 ? selectedAssetIds[0] : null}
        onClose={() => setShowRemoveBackground(false)}
      />
      <ImageEditorDialog
        open={showImageEditor}
        assetId={selectedAssetIds.length === 1 ? selectedAssetIds[0] : null}
        onClose={() => setShowImageEditor(false)}
      />
      <SaveAsDialog
        open={showSaveAs}
        onClose={() => setShowSaveAs(false)}
      />
      <CreateLibraryModal
        open={showCreateLibrary}
        onClose={() => setShowCreateLibrary(false)}
      />
      <LibraryManagementDialog
        open={showLibraryMgmt}
        onClose={() => setShowLibraryMgmt(false)}
      />
      <AboutDialog
        open={showAbout}
        onClose={() => setShowAbout(false)}
      />
      <ResetAppDialog
        open={showResetApp}
        onClose={() => setShowResetApp(false)}
      />
      <ExportLibraryDialog
        open={showExportLibrary}
        onClose={() => setShowExportLibrary(false)}
      />
      <ImportLibraryDialog
        open={showImportLibrary}
        onClose={() => setShowImportLibrary(false)}
      />
      <PluginManagerDialog
        open={showPluginManager}
        onClose={() => setShowPluginManager(false)}
      />
    </MainLayout>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <PluginProvider>
        <AppContent />
      </PluginProvider>
    </QueryClientProvider>
  );
}

export default App;
