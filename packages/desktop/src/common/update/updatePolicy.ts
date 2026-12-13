declare const __STUDIO_UPDATES_APPROVED__: boolean;

export function studioUpdatesEnabled(version: string): boolean {
  return (
    version !== '0.1.0-beta.1' && typeof __STUDIO_UPDATES_APPROVED__ !== 'undefined' && __STUDIO_UPDATES_APPROVED__
  );
}
