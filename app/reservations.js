// reservations.js: what the floor plan needs to know about today's bookings. Pure functions, shared by
// the app, the server and the tests.
//
// Bookings are a mirror of the website's list, never events: the event log is append-only, and a
// guest's name or allergy note must be erasable (docs/reservations.md).

export const SOON_MS = 90 * 60e3; // from this long before a booking its table shows as reserved
const LATE_MS = 45 * 60e3;        // a party that has not come after this no longer holds the table on the floor plan

// The service day in Belgian time. Until 05:00 it is still the evening before, as on the website.
export function serviceDay(now) {
  return new Date(now - 5 * 3600e3).toLocaleDateString('sv-SE', { timeZone: 'Europe/Brussels' });
}
// Yesterday's guests are never shown or kept, also when the link has been down for a day.
export function current(mirror, now) {
  return mirror && mirror.day === serviceDay(now) && Array.isArray(mirror.reservations) ? mirror.reservations : [];
}
export const atTable = (list, tableId) => list.filter((r) => r.tables.includes(String(tableId)) && (r.status === 'ok' || r.status === 'in'));
// The next party expected at a table (still to come, or a little late).
export function nextAt(list, tableId, now) {
  return atTable(list, tableId).filter((r) => r.status === 'ok' && now < Date.parse(r.at) + LATE_MS).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0] || null;
}
export const isSoon = (r, now) => !!r && Date.parse(r.at) - now <= SOON_MS;
export function counts(list) {
  const due = list.filter((r) => r.status === 'ok');
  return { due: due.length, guests: due.reduce((s, r) => s + r.guests, 0), waiting: list.filter((r) => r.status === 'wait').length };
}
