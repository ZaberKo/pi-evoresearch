import {
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

/** Display preferences of the viewing Pi, independent of the background roles. */
export function panelPreferences(
  settings: ReturnType<ExtensionAPI["getSettings"]> = {},
) {
  // Use Pi's own defaults and normalization without reading or writing files.
  const manager = SettingsManager.inMemory(settings);
  return {
    hideThinking: manager.getHideThinkingBlock(),
    outputPad: manager.getOutputPad(),
    codeBlockIndent: manager.getCodeBlockIndent(),
    tools: {
      showImages: manager.getShowImages(),
      imageWidthCells: manager.getImageWidthCells(),
      outputPad: manager.getOutputPad(),
    },
    editor: {
      paddingX: manager.getEditorPaddingX(),
      autocompleteMaxVisible: manager.getAutocompleteMaxVisible(),
    },
  };
}

export type PanelPreferences = ReturnType<typeof panelPreferences>;
