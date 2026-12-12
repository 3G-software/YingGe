/**
 * YingGe Crop Image Plugin
 *
 * This plugin adds image cropping functionality to YingGe.
 */

// Define the crop-image action handler
exports['crop-image'] = async function(assetId) {
  const { ui } = context;

  console.log('[CropPlugin] Crop action triggered for asset:', assetId);

  try {
    if (!assetId) {
      ui.showNotification({
        type: 'error',
        message: 'No asset selected'
      });
      return;
    }

    // Open the built-in crop dialog for this asset
    ui.openCropDialog(String(assetId));

  } catch (error) {
    console.error('[CropPlugin] Failed to open crop dialog:', error);
    ui.showNotification({
      type: 'error',
      message: `${i18n.t('cropFailed')}: ${error instanceof Error ? error.message : String(error)}`
    });
  }
};

console.log('[CropPlugin] Plugin loaded successfully');
