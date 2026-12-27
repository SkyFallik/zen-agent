function icon(body: string, size = 16): string {
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

const panel = '<rect x="2.5" y="4" width="19" height="16" rx="3"/>';

export const ICONS = {
  plus: icon('<path d="M12 5v14M5 12h14"/>', 18),
  close: icon('<path d="m6 6 12 12M6 18 18 6"/>'),
  chevron: icon('<path d="m6 9 6 6 6-6"/>', 12),
  check: icon('<path d="m4 12 5 5L20 6"/>'),
  chat: icon('<path d="M4 20v-3a4 4 0 0 1-1.5-3V8a4.5 4.5 0 0 1 4.5-4.5h10A4.5 4.5 0 0 1 21.5 8v6a4 4 0 0 1-4 4H9z"/><path d="M7.5 9h9m-9 4h5"/>'),
  steps: icon('<path d="M9 6h11M9 12h8M9 18h5M4 6h.5M4 12h.5M4 18h.5"/>'),
  compare: icon('<rect x="3" y="4" width="7" height="16" rx="2"/><rect x="14" y="4" width="7" height="16" rx="2"/>'),
  link: icon('<path d="m9 15 6-6m-5-2 2-2a5 5 0 0 1 7 7l-2 2m-3 3-2 2a5 5 0 0 1-7-7l2-2"/>'),
  arrow: icon('<path d="M6 18 18 6M7 6h11v11"/>', 14),
  copy: icon('<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 5V4a1 1 0 0 0-1-1H5a2 2 0 0 0-2 2v10a1 1 0 0 0 1 1h1"/>', 14),
  lock: icon('<rect x="4" y="10" width="16" height="11" rx="3"/><path d="M7 10V7a5 5 0 1 1 10 0v3m-5 5v2"/>'),
  layers: icon('<path d="m2 8 10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5"/>', 15),
  thought: icon('<path d="M8 16c0-3-3-3-3-7a7 7 0 1 1 14 0c0 4-3 4-3 7zM9 20h6m-4 2h2"/>', 15),
  split: icon(panel + '<path d="M14 4v16"/>'),
  slide: icon(panel + '<path d="M15 4v16M11 12H6l3-3m-3 3 3 3"/>'),
  float: icon(panel + '<rect x="12" y="8" width="6" height="8" rx="1"/>'),
  send: icon('<path stroke-width="2.3" d="M12 20V4m-7 7 7-7 7 7"/>', 17),
  stop: icon('<rect fill="currentColor" stroke="none" x="5" y="5" width="14" height="14" rx="3"/>'),
  trash: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>`,
  eye: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`,
  user: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/></svg>`,
  refresh: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>`,
  globe: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>`,
};
