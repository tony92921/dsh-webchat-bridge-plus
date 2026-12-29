/**
 * Client half of `dsh-webchat-bridge-plus`: the plugin body the DSH web shell loads
 * lazily from `lib/client.js`.
 *
 * What it contributes through public slots:
 *  - a keyed entry in the `main` slot (`dsh-webchat-bridge-plus`) holding the chat panel;
 *  - one resident mode switch aligned across the Chat and Conversation panels;
 *  - its own locale namespace and a single plugin-owned stylesheet.
 *
 * Everything registered here is owned by this fiber: `slots.register` and
 * `slots.inject` install their disposers through the caller's context, and the
 * controller, desktop additions and stylesheet are released by `ctx.effect`, so
 * disabling the plugin removes the panel, the button, the style tag and the
 * subscriptions with no residue.
 *
 * `inject` names the Cordis services the body needs; the client module graph
 * additionally loads the layout, sidebar and locale bundles first through
 * `dsh.client.inject` in `package.json`.
 *
 * @module dsh-webchat-bridge-plus/client
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: `ctx.locale` (the augmentation lives on the locale client half).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: `ctx.slots` and the slot component prop types.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: `ctx.layout` and the `main` keyed slot.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: the `sidebar.footer.action` slot declaration and its owner props.
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { createDshNavigationPort } from '../adapters/dsh-navigation'
import { createDesktopWebCarrier } from '../adapters/desktop-web-carrier'
import { createPendingWorkImporter } from '../adapters/pending-work-importer'
import { createNativeWorkImporter } from '../adapters/native-work-importer'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-api-gateway/client'
// Type-only: the plugin manager's `plugins.bundle.config` slot contract.
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { HISTORY_NAMESPACE, HISTORY_REMOTE, type HistoryRemote } from '../shared/history-rpc'
import { openArchiveRepository } from '../storage/indexeddb-repository'
import { createDshSidebarPreferenceStore } from '../storage/sidebar-preference'
import { createCaptureReasoningStore } from '../storage/capture-reasoning'
import { createTransferPreferenceStore } from '../storage/transfer-preferences'
import { migrateLegacyNames } from '../storage/legacy-rename'
import { ChatBridgePanel, type ChatBridgePanelFace } from './components/ChatBridgePanel'
import { PluginSettings } from './components/PluginSettings'
import { downloadTextFile } from './download'
import { DICTIONARIES, NS } from './locales'
import { ChatBridgeController, defaultRequestId } from './state/controller'
import { installStyles } from './styles/install'
import { installDesktopLayout } from './desktop-layout'
import { PANEL_ID } from './panel-id'

export { PANEL_ID }

/** npm package name used as the key of the bundle-level configuration slot. */
const PACKAGE_NAME = 'dsh-webchat-bridge-plus'

/** Cordis services required before this plugin may activate. */
export const inject = ['slots', 'locale', 'layout', 'sessions', 'workspaces', 'conversation', 'uiWorkspace', 'remote']

/**
 * Client plugin body.
 * @param ctx - the browser plugin context.
 */
export async function apply(ctx: ClientContext): Promise<void> {
  // Adopt anything the previous package name left behind before the panel reads
  // storage: a reader who upgrades must find their archives and remembered
  // capture policy, not an empty install. Failures are reported and ignored —
  // an incomplete migration must not keep the panel from opening.
  await migrateLegacyNames()
  await ctx.remote.$mount(HISTORY_REMOTE)
  ctx.effect(() => ctx.locale.register(NS, DICTIONARIES), 'dsh-webchat-bridge-plus: dictionaries')
  ctx.effect(() => installStyles(), 'dsh-webchat-bridge-plus: stylesheet')

  const carrier = createDesktopWebCarrier()
  const sidebarPreference = createDshSidebarPreferenceStore()
  const captureReasoning = createCaptureReasoningStore()
  const translate = ctx.locale.bind(NS)
  // Diagnostics go through the host's own logger so a failure in the sandboxed
  // page leaves a line somewhere findable afterwards. `ctx.logger(name)` returns
  // a named logger; the lookup is optional because the panel must keep working
  // in a composition that provides no logger service.
  const logger = ctx.get('logger')?.('dsh-webchat-bridge-plus')
  const log = (level: 'warn' | 'error', message: string): void => {
    try { logger?.[level](message) } catch { /* logging must never break reading */ }
  }
  const controller = new ChatBridgeController({
    // Storage failure is surfaced, never downgraded to a memory repository: a
    // user must not be told an archive is saved when it is not.
    openRepository: () => openArchiveRepository(),
    navigation: createDshNavigationPort(ctx.layout, PANEL_ID),
    webCarrier: carrier,
    transferPreferences: createTransferPreferenceStore(),
    captureReasoning,
    createWorkImporter: repository => {
      // Host and Client both use the Cordis key `sessions`; this standalone
      // project compiles both faces together, so make this Client boundary explicit.
      const sessions = ctx.get('sessions') as unknown as ISessions | undefined
      const workspaces = ctx.get('workspaces')
      const conversation = ctx.get('conversation')
      const navigation = ctx.get('uiWorkspace')
      // This namespace is mounted by this very plugin, so requiring it in
      // `inject` would prevent apply() from ever reaching $mount(). Cordis
      // exposes get() for this dynamic lookup; a property read requires inject.
      // Cordis 4.3 (DSH 0.4) addresses associated services with `:`; hosts before
      // that only know the dotted key. Try the current spelling first and keep the
      // dotted one as a fallback until the compatibility window closes.
      const history = (ctx.get(`remote:${HISTORY_NAMESPACE}`) ?? ctx.get(`remote.${HISTORY_NAMESPACE}`)) as HistoryRemote | undefined
      return sessions === undefined || workspaces === undefined || conversation === undefined || navigation === undefined
        ? createPendingWorkImporter(repository)
        : createNativeWorkImporter(repository, { sessions, workspaces, conversation, navigation,
          ...(history === undefined ? {} : { history }),
          beginNavigation: () => ctx.layout.beginNavigation(), text: key => translate(key) })
    },
    download: downloadTextFile,
    now: () => new Date(),
    newRequestId: defaultRequestId,
    log,
  })
  ctx.effect(() => () => { controller.dispose() }, 'dsh-webchat-bridge-plus: controller')
  ctx.effect(() => installDesktopLayout(ctx, controller, carrier, sidebarPreference), 'dsh-webchat-bridge-plus: desktop chrome')

  // `slots.inject` waits for the parent's declaration, so activation order
  // between this plugin and the layout/sidebar shells does not matter.
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    inject: (): ChatBridgePanelFace => ({ controller, carrier }),
  }, ChatBridgePanel))
  // Bundle-owned settings shown in the plugin detail page's Settings tab.
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: PACKAGE_NAME,
    locale: NS,
    inject: () => ({ carrier, sidebarPreference, captureReasoning }),
  }, PluginSettings))
}
