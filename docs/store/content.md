# Content answers for review · 2026-12-14

Draft answers for the owner. Neither the public [CrazyGames guide](https://docs.crazygames.com/requirements/gameplay/) nor the [Poki application](https://developers.poki.com/guide/share) exposed a scored questionnaire. Use the closest matching wording in the actual form. These are self-descriptions, not official ratings.

| Question | CrazyGames | Poki | Why |
| --- | --- | --- | --- |
| Intended audience | General 13+ site, request PEGI 12 review | General audience, request all-ages review | Single-player strategy about defending a route. No claim of a certified age band. |
| Violence or fear | Mild fantasy combat, frequent | Mild stylized combat, frequent | Light beams, flashes, abstract spacecraft and explosions. No realistic injuries or gore seen. Some dark sci-fi imagery. |
| Blood, graphic harm or cruelty | No observed | No observed | Ships break into colored effects. No visible human victims in play. |
| Sex, nudity, hateful themes, strong language | No observed | No observed | Game copy and captures reviewed concern strategy and science fiction. Review voice tracks and artwork before certifying all content. |
| Gambling, substances or paid random rewards | No observed | No observed | Credits buy defenses. Earned salvage unlocks cosmetics. No cash stake or prize. |
| Real-money purchases | No gameplay purchase identified | No gameplay purchase identified | The palette and map theme shop spends salvage earned in play, on the device. No real-money checkout in the player flow. |
| Advertising | Yes, SDK only when enabled by host | Yes, SDK commercial breaks | No rewarded option active. The game skips breaks for under-13 players; a player who has not answered the age question yet gets breaks as requested through the portal SDK. Basic Launch disables monetization. |
| Multiplayer or player chat | No live multiplayer or chat | No live multiplayer or chat | Players compete asynchronously. No direct messages, AI helper or feedback inbox on portals. |
| Public user content | Yes, limited | Yes, request review | A player can post scores and replay actions under a callsign the game generates from a fixed list of plain words (for example COBALT WARDEN 27). Players can roll another but cannot type one, and the server replaces any name outside the list. No image uploads or chat. |
| Data and network services | Yes, disclose Firebase | Yes, needs CSP approval | Anonymous auth, score and replay storage, leaderboard reads, challenge configuration and SDK events. The game asks for birth month and year the first time a player would post, not at start; the answer stays on the device and decides whether posting is allowed. No external player login. |
| AI-assisted production | Yes | Yes, provide process history if asked | [Art and sound provenance](../asset_provenance.md) includes AI workflows. The new store media comes from live rendering and layout work. No new model-generated frames. |
| Flicker or rapid motion | Yes | Yes | Bright projectiles, screen shake and overlapping effects. Reduced motion is available. No formal photosensitivity assessment. |

Check [Poki's content rules](https://developers.poki.com/guide/content-player-safety) and [network rules](https://developers.poki.com/guide/external-resources-policy) before acknowledging them. If asked whether the game collects any data, answer yes even though analytics are disabled: players 13 and older who post a score get an anonymous account ID and a generated public callsign, and every player's IP address reaches Firebase. The portal builds keep no device identifier. Use the [data statement](data.md) for data forms. Do not claim child-directed status, legal compliance, a guaranteed rating or blanket commercial rights on the strength of this table.
