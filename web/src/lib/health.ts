/**
 * Every configuration problem /api/state reports, plus the storage durability check when the server did not already
 * say so in its own words (Home's "Worth fixing" card, Settings > Security and system, and the Settings list use it).
 */
export function healthWarnings(state: { warnings: string[]; storage: { durable: boolean } }): string[] {
  const notes = [...state.warnings];
  if (!state.storage.durable && !notes.some((w) => /durable|ephemeral|storage|wiped|redeploy/i.test(w))) {
    notes.push('Data is stored on a temporary disk and will be lost when the app is redeployed.');
  }
  return notes;
}
