import { useEffect, useState } from 'react';
import { loadEntitlements, subscribeEntitlements } from '../game/entitlements';
import { MAP_THEME_PACKS, ownsMapThemePack, type MapThemePack } from '../game/mapThemes';
import { meta } from '../game/meta';

export interface MapThemePickerStatus { kind: 'ok' | 'err'; text: string }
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
    return unsubscribe;
  }, []);
  const choose = (pack: MapThemePack) => {
    const owned = ownsMapThemePack(pack);
    if (owned && pack.id === equipped) return; // already in use, as after a double click
    if (!owned && !meta.buyCosmetic(`map-theme-${pack.id}`, pack.cost)) {
      onStatus?.({ kind: 'err', text: `Not enough Salvage for ${pack.name}.` });
      rerender((value) => value + 1);
      return;
    }
    meta.equip('map-theme', pack.id);
    setEquipped(pack.id);
    onStatus?.({ kind: 'ok', text: owned ? `${pack.name} map theme equipped.` : `${pack.name} map theme bought and equipped.` });
  };

  return (
    <div aria-label="Map theme" role="group" data-testid="ui.map-theme-picker.root" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {MAP_THEME_PACKS.map((pack) => {
        const owned = ownsMapThemePack(pack);
        const afford = meta.salvage >= pack.cost;
        const active = equipped === pack.id;
        const label = owned ? `Equip ${pack.name} map theme` : afford ? `Buy ${pack.name} map theme for ${pack.cost} Salvage` : `${pack.name} needs ${pack.cost - meta.salvage} more Salvage`;
        return (
          <button key={pack.id} type="button" aria-label={label} aria-pressed={active} disabled={!owned && !afford}
            onClick={() => choose(pack)} data-testid={`ui.map-theme-picker.theme-${pack.id}`}
            style={{ borderColor: active ? 'var(--accent)' : pack.palette?.pathEdge, opacity: !owned && !afford ? 0.45 : 1 }}>
            <span aria-hidden="true" style={{ display: 'inline-block', width: 12, height: 12, marginRight: 6, borderRadius: 2, background: pack.palette?.pathEdge ?? 'var(--accent)' }} />
            {pack.name}{!owned && ` · ${pack.cost}`}
          </button>
        );
      })}
    </div>
  );
}

export default MapThemePicker;
