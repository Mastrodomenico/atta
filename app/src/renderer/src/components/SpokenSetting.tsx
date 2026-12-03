import { LoadingContent } from './LoadingContent'
import { Languages } from './Icons'
import { SpokenPicker, useSpoken } from './SpokenMenu'
import { t } from '../../../shared/i18n'

/**
 * Settings → Language: the language people speak in meetings, the same menu as under a note. codes: only the
 * languages the transcription provider's model can be told about (shared/spoken.ts); the notice says the choice
 * depends on the model picked in Settings → Transcription, above.
 */
export function SpokenSetting({ codes }: { codes?: readonly string[] } = {}) {
  const state = useSpoken()
  return (
    <LoadingContent pending={!state[0]}><div className="settings-row">
      <span className="settings-permission-icon"><Languages size={17} aria-hidden="true" /></span>
      <div className="settings-row-copy">
        <label htmlFor="settings-spoken" className="settings-label">{t('Spoken language')}</label>
        <p id="settings-spoken-description" className="settings-description">{t('Pick the language of your meetings for the most accurate transcript. Auto is for meetings that mix languages.')}</p>
        <p className="settings-description">{t('The languages you can pick depend on the transcription model chosen above.')}</p>
      </div>
      <SpokenPicker state={state} settings codes={codes} />
    </div></LoadingContent>
  )
}
