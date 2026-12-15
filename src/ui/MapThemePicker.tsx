import { useEffect, useState } from 'react';
import { loadEntitlements, subscribeEntitlements } from '../game/entitlements';
import { MAP_THEME_PACKS, ownsMapThemePack, type MapThemePack } from '../game/mapThemes';
import { meta, onMetaChange } from '../game/meta';

export interface MapThemePickerStatus { kind: 'ok' | 'err'; text: string }

/** Shown when this browser's storage refused a purchase, which is then undone. */
export const COULD_NOT_SAVE = 'This browser could not save that purchase.';
export interface MapThemePickerProps { onStatus?: (status: MapThemePickerStatus) => void }

/** Cosmetic picker for the Operations tab. A theme is bought with the Salvage earned in
 *  this browser (meta.buyCosmetic): no sign-in, no network and no age question, so it
 *  works the same in safe mode and offline. Themes the server granted earlier still show
 *  as owned once loadEntitlements has read them. */
export function MapThemePicker({ onStatus }: MapThemePickerProps) {
  const [equipped, setEquipped] = useState(meta.equippedMapTheme);
  const [, rerender] = useState(0);
  useEffect(() => {
    const unsubscribe = subscribeEntitlements(() => rerender((value) => value + 1));
    void loadEntitlements();
    // another tab bought or equipped a theme
    const stopMeta = onMetaChange(() => { setEquipped(meta.equippedMapTheme); rerender((value) => value + 1); });
    return () => { unsubscribe(); stopMeta(); };
  }, []);
  const choose = (pack: MapThemePack) => {
    const owned = ownsMapThemePack(pack);
    if (owned && pack.id === equipped) return; // already in use, as after a double click
    const bought = owned ? 'owned' : meta.buyCosmetic(`map-theme-${pack.id}`, pack.cost);
    if (bought !== 'owned') {
      onStatus?.({ kind: 'err', text: bought === 'unsaved' ? COULD_NOT_SAVE : `Not enough Salvage for ${pack.name}.` });
      rerender((value) => value + 1);
      return;
    }
    meta.equip('map-theme', pack.id);
    setEquipped(pack.id);
    onStatus?.({ kind: 'ok', text: owned ? `${pack.name} map theme equipped.` : `${pack.name} map theme bought and equipped.` });
  };

  return (
    <div aria-label="Map theme" role="group" className="palette-row" data-testid="ui.map-theme-picker.root">
      {MAP_THEME_PACKS.map((pack) => {
        const owned = ownsMapThemePack(pack);
        const afford = meta.salvage >= pack.cost;
        const short = Math.max(0, pack.cost - meta.salvage);
        const active = equipped === pack.id;
        const label = owned ? `Equip ${pack.name} map theme` : afford ? `Buy ${pack.name} map theme for ${pack.cost} Salvage` : `${pack.name} needs ${short} more Salvage`;
        return (
          <button key={pack.id} type="button" className={`palette-chip ${active ? 'equipped' : ''}`} aria-label={label} aria-pressed={active} disabled={!owned && !afford}
            onClick={() => choose(pack)} data-testid={`ui.map-theme-picker.theme-${pack.id}`}>
            <span className="palette-swatch" aria-hidden="true" style={{ background: pack.palette?.pathEdge ?? 'var(--accent)' }} />
            <span className="palette-name">{pack.name}</span>
            <span className="palette-tag">
              {active ? '✓ EQUIPPED' : owned ? 'EQUIP' : <><i className="ico-diamond" aria-hidden="true" /> {afford ? pack.cost : `need ${short}`}</>}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export default MapThemePicker;
