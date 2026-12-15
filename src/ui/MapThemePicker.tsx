import { useEffect, useState } from 'react';
import { loadEntitlements, purchaseEntitlement, subscribeEntitlements } from '../game/entitlements';
import { MAP_THEME_PACKS, ownsMapThemePack, type MapThemePack } from '../game/mapThemes';
import { meta } from '../game/meta';
import { asksAgeLater, canSubmitScore } from '../game/consent';
import { askAgeToPost } from '../game/ageQuestion';

export interface MapThemePickerProps { onChange?: (theme: MapThemePack) => void }

/** Cosmetic picker intended for the sector/map selection surface. A purchase is a server
 *  grant on an anonymous account, so in portal builds an unanswered player is asked the
 *  age question first, and only 13 or older goes on to buy. */
export function MapThemePicker({ onChange }: MapThemePickerProps) {
  const [equipped, setEquipped] = useState(meta.equippedMapTheme);
  const [purchasing, setPurchasing] = useState<string | null>(null);
  const [, rerender] = useState(0);
  useEffect(() => {
    const unsubscribe = subscribeEntitlements(() => rerender((value) => value + 1));
    void loadEntitlements();
    return unsubscribe;
  }, []);
  const choose = async (pack: MapThemePack) => {
    const cosmeticId = `map-theme-${pack.id}`;
    const owned = ownsMapThemePack(pack);
    if (!owned) {
      setPurchasing(pack.id);
      try {
        if (await askAgeToPost() !== 'post') return;
        const granted = await purchaseEntitlement(cosmeticId);
        meta.recordServerEntitlement(cosmeticId, granted.salvageBalance);
      } catch (error) {
        console.warn('Map theme purchase failed', error);
        return;
      } finally {
        setPurchasing(null);
      }
    }
    meta.equip('map-theme', pack.id);
    setEquipped(pack.id);
    onChange?.(pack);
  };

  return (
    <div aria-label="Map theme" role="group" data-testid="ui.map-theme-picker.root" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
      {MAP_THEME_PACKS.map((pack) => {
        const owned = ownsMapThemePack(pack);
        // purchases are server grants on an anonymous account, which safe mode never creates
        const mayBuy = canSubmitScore() || asksAgeLater();
        const afford = meta.salvage >= pack.cost && mayBuy;
        const active = equipped === pack.id;
        const label = owned ? `Equip ${pack.name} map theme` : afford ? `Buy ${pack.name} map theme for ${pack.cost} Salvage` : !mayBuy ? `${pack.name} map theme is not available in safe mode` : `${pack.name} needs ${pack.cost - meta.salvage} more Salvage`;
        return (
          <button key={pack.id} type="button" aria-label={label} aria-pressed={active} disabled={purchasing !== null || (!owned && !afford)}
            onClick={() => void choose(pack)} data-testid={`ui.map-theme-picker.theme-${pack.id}`}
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
