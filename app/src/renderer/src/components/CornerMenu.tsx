import { Tooltip } from '@base-ui/react/tooltip'
import { SidebarSettings as Settings } from './Icons'
import { ActionTooltipPopup } from './ActionTooltipPopup'
import { t } from '../../../shared/i18n'

/** The bottom-left corner of the sidebar: a settings button that opens the Settings screen directly. */
export function CornerMenu({ visible, section, go }: { visible: boolean; section: string; recording?: boolean; go(route: string): void; shortcuts?: () => void }) {
  return <div className="workspace-corner">
    <Tooltip.Root>
      <button type="button" data-testid="corner-menu-button" className="workspace-icon ghost-btn corner-trigger no-drag"
        aria-label={t('Settings')} aria-current={section === '/settings' ? 'page' : undefined}
        hidden={!visible}
        onClick={() => { if (section !== '/settings') go('/settings') }}>
        <Settings size={18} aria-hidden="true" />
      </button>
      <ActionTooltipPopup label={t('Settings')} align="start" />
    </Tooltip.Root>
  </div>
}
