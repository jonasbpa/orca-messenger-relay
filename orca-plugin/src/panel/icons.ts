// The panel's icons as data: outlines on a 24-unit grid (drawn by `Icon` in the text colour, so
// they follow Orca's light and dark themes) and the channel marks, filled badges with a
// colour per channel (drawn by `Mark`).

export type Shape = { d?: string; circle?: [number, number, number]; fill?: boolean }

export const ICONS: Record<string, Shape[]> = {
  home: [{ d: 'M3 10.5 12 3l9 7.5' }, { d: 'M5.5 9v11h13V9' }, { d: 'M10 20v-6h4v6' }],
  // A plug.
  custom: [{ d: 'M8.5 3v5M15.5 3v5' }, { d: 'M5.5 8h13v3.5a6.5 6.5 0 0 1-13 0z' }, { d: 'M12 18v3.5' }],
  // A server: one relay on the Relay tab.
  service: [{ d: 'M4 4h16v6H4zM4 14h16v6H4z' }, { d: 'M8 7h.01M8 17h.01' }],
  // The relay (the plugin's own icon): Lucide "waypoints" (ISC License, see THIRD_PARTY_NOTICES.md).
  relay: [
    { d: 'm10.586 5.414-5.172 5.172' },
    { d: 'm18.586 13.414-5.172 5.172' },
    { d: 'M6 12h12' },
    { circle: [12, 20, 2] },
    { circle: [12, 4, 2] },
    { circle: [20, 12, 2] },
    { circle: [4, 12, 2] }
  ],
  // Lucide "settings" (a gear; ISC License, see THIRD_PARTY_NOTICES.md).
  settings: [
    {
      d: 'M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915'
    },
    { circle: [12, 12, 3] }
  ],
  refresh: [{ d: 'M20 11a8 8 0 0 0-14.6-4.5L4 8' }, { d: 'M4 3.5V8h4.5' }, { d: 'M4 13a8 8 0 0 0 14.6 4.5L20 16' }, { d: 'M20 20.5V16h-4.5' }],
  play: [{ d: 'M7 4.5v15l12-7.5z' }],
  stop: [{ d: 'M6 6h12v12H6z' }],
  check: [{ d: 'm4.5 12.5 5 5 10-11' }],
  x: [{ d: 'M6 6l12 12M18 6 6 18' }],
  alert: [{ d: 'M12 3 2 20h20z' }, { d: 'M12 9.5v4.5M12 17h.01' }],
  info: [{ circle: [12, 12, 9] }, { d: 'M12 11v5.5M12 7.5h.01' }],
  copy: [{ d: 'M8 8h12v12H8z' }, { d: 'M16 8V4H4v12h4' }],
  plus: [{ d: 'M12 5v14M5 12h14' }],
  trash: [{ d: 'M4 6.5h16M9 6.5V4h6v2.5M6 6.5l1 13.5h10l1-13.5' }, { d: 'M10 10.5v6M14 10.5v6' }],
  external: [{ d: 'M14 4h6v6M20 4l-9 9' }, { d: 'M18 14v6H4V6h6' }],
  link: [{ d: 'M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1' }, { d: 'M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1' }],
  unlink: [{ d: 'M15 9.5 18.5 6a3 3 0 0 0-4.2-4.2L11 5' }, { d: 'M9 14.5 5.5 18a3 3 0 0 0 4.2 4.2L13 19' }, { d: 'M3 3l18 18' }],
  person: [{ circle: [12, 8, 4] }, { d: 'M4.5 20.5a7.5 7.5 0 0 1 15 0' }],
  group: [{ circle: [9, 8, 3.5] }, { d: 'M2.5 20a6.5 6.5 0 0 1 13 0' }, { d: 'M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14a6.5 6.5 0 0 1 3.5 6' }],
  clock: [{ circle: [12, 12, 9] }, { d: 'M12 7v5l3.5 2' }],
  download: [{ d: 'M12 3.5v12M6.5 10l5.5 5.5 5.5-5.5' }, { d: 'M4 20h16' }],
  key: [{ circle: [7.5, 15.5, 4] }, { d: 'M10.5 12.5 20 3M16 7l3 3M14 9l2 2' }],
  webhook: [{ circle: [6, 17, 2.5] }, { circle: [18, 17, 2.5] }, { circle: [12, 6, 2.5] }, { d: 'M10.8 8.2 7.3 14.8M8.5 17h7M13.2 8.2l3.5 6.6' }],
  shield: [{ d: 'M12 3 4.5 6v5.5c0 4.6 3.2 8.2 7.5 9.5 4.3-1.3 7.5-4.9 7.5-9.5V6z' }, { d: 'm8.8 12 2.2 2.2 4.4-4.4' }],
  chevron: [{ d: 'm9 5 7 7-7 7' }],
  qr: [{ d: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4z' }, { d: 'M14 14h2.5v2.5H14zM17.5 17.5H20V20h-2.5zM14 20h.01M20 14h.01' }],
  bot: [{ d: 'M5 8h14v11H5z' }, { d: 'M12 4v4M9 13h.01M15 13h.01M2.5 12.5v3M21.5 12.5v3' }],
  power: [{ d: 'M12 3v8' }, { d: 'M6.3 6.8a8 8 0 1 0 11.4 0' }],
  paste: [{ d: 'M9 4h6v3H9z' }, { d: 'M15 5.5h3.5V21h-13V5.5H9' }, { d: 'M9 13h6M9 16.5h4' }],
  sparkle: [{ d: 'M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6' }],
  eye: [{ d: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z' }, { circle: [12, 12, 3] }],
  'eye-off': [{ d: 'M9.9 5.2A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-2.6 3.4M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6' }, { d: 'M3 3l18 18M9.9 9.9a3 3 0 0 0 4.2 4.2' }],
  send: [{ d: 'M21 3 10.5 13.5' }, { d: 'M21 3l-6.5 18-4-7.5L3 9.5z' }],
  list: [{ d: 'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01' }],
  bell: [{ d: 'M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9' }, { d: 'M10.3 21a1.94 1.94 0 0 0 3.4 0' }],
  terminal: [{ d: 'M3 4.5h18v15H3z' }, { d: 'm7 9 3 3-3 3M12.5 15H17' }]
}

export type IconName = keyof typeof ICONS

/**
 * The channel marks: a round badge with a white glyph. Drawn for this panel: they recall each
 * channel but are not the WhatsApp or Telegram logos or brand colours, so the plugin does not
 * look like theirs. The channel's name is always in text next to them.
 */
export const MARKS: Record<string, { color: string; glyph: string; filled: boolean }> = {
  // A send arrow, centred by its filled area (its corners are then equally far from the edge).
  telegram: { color: '#2F7FD1', glyph: 'M17.28 6.72 4.68 11.62l5.5 2.2 2.2 5.5z', filled: true },
  // A speech bubble with two message lines (cut out of it).
  whatsapp: {
    color: '#1F9D57',
    glyph:
      'M8.2 6.3h7.6a3 3 0 0 1 3 3v4.4a3 3 0 0 1-3 3h-3.3l-3.6 3v-3h-.7a3 3 0 0 1-3-3V9.3a3 3 0 0 1 3-3zM8.3 9.2v1.5h7.4V9.2zM8.3 12.3v1.5h4.6v-1.5z',
    filled: true
  },
  custom: { color: '#7C5CDB', glyph: 'M9.8 6v3.2M14.2 6v3.2M7.8 9.2h8.4v2.3a4.2 4.2 0 0 1-8.4 0zM12 15.7V18.5', filled: false }
}
