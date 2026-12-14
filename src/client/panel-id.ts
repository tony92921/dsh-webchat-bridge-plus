/**
 * The `main` slot key this plugin owns.
 *
 * Lives in its own module because both the plugin entry and the desktop-layout
 * additions need it, and the entry already imports the latter: keeping the
 * constant here is what avoids a cycle between them.
 *
 * @module dsh-webchat-bridge-plus/client/panel-id
 */

import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'

/**
 * Main-panel id, deliberately not the reserved `conversation` key.
 *
 * Renamed with the package. A stored layout that remembers the old id simply
 * falls back to the default panel on first start after the rename, which is the
 * documented cost of the rename rather than a defect.
 */
export const PANEL_ID = 'dsh-webchat-bridge-plus' as MainPanelId
